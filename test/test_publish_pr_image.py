"""Exercise the PR image publisher's shell boundaries without AWS/GitHub credentials."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

WORKFLOW = yaml.load(Path('.github/workflows/publish-pr-image.yml').read_text(), Loader=yaml.BaseLoader)
JOB = WORKFLOW['jobs']['publish']
STEPS = JOB['steps']
SHA = '9c1e2a7' + 'a' * 33
DIGEST = 'sha256:' + 'b' * 64
SIGNER = 'photon-hq/buildspace/.github/workflows/publish-pr-image.yml'


def step(step_id):
    return next(s for s in STEPS if s.get('id') == step_id)


class PrPublisherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.env = dict(os.environ, PATH=f'{self.root}:{os.environ["PATH"]}',
                        RUNNER_TEMP=str(self.root), GITHUB_OUTPUT=str(self.root / 'output'),
                        GITHUB_REPOSITORY='example/source', REGISTRY='registry.example.com',
                        IMAGE='worker', PR_NUMBER='47', HEAD_SHA=SHA,
                        IMAGE_TAG='dev-pr47-9c1e2a7', TEST_AWS='existing', TEST_SIGNER=SIGNER)
        self.stub('aws', '''#!/bin/sh
case "$TEST_AWS" in
  existing) printf '%s\\n' '{"imageDetails":[{"imageDigest":"DIGEST"}]}' ;;
  *) echo "$TEST_AWS" >&2; exit 254 ;;
esac
'''.replace('DIGEST', DIGEST))
        self.stub('gh', '''#!/usr/bin/env python3
import os,sys
a=sys.argv[1:]
assert a[:2] == ['attestation','verify']
assert a[2] == 'oci://registry.example.com/worker@DIGEST'
assert '--source-digest' not in a
for flag,expected in [('--repo','example/source'),('--source-ref','refs/pull/47/merge')]:
    assert a[a.index(flag)+1] == expected
sys.exit(0 if a[a.index('--signer-workflow')+1] == os.environ['TEST_SIGNER'] else 1)
'''.replace('DIGEST', DIGEST))

    def stub(self, name, body):
        path = self.root / name
        path.write_text(body)
        path.chmod(0o755)

    def run_step(self, step_id, cwd=None, **env):
        return subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', step(step_id)['run']],
                              cwd=cwd, env={**self.env, **env}, capture_output=True, text=True)

    def output(self):
        path = self.root / 'output'
        return path.read_text() if path.exists() else ''

    def reset_output(self):
        (self.root / 'output').unlink(missing_ok=True)

    def test_runs_only_for_same_repository_pull_requests_by_people(self):
        self.assertEqual(' '.join(JOB['if'].split()),
                         "github.event_name == 'pull_request' "
                         "&& github.event.pull_request.head.repo.full_name == github.repository "
                         "&& github.event.pull_request.user.type != 'Bot'")

    def test_a_new_push_cancels_the_previous_build_of_the_pr(self):
        self.assertEqual(JOB['concurrency']['group'],
                         'publish-pr-${{ github.repository }}-${{ inputs.image }}-${{ github.event.pull_request.number }}')
        self.assertEqual(JOB['concurrency']['cancel-in-progress'], 'true')

    def test_tag_names_the_pr_and_its_head_commit(self):
        result = self.run_step('identity')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output(), 'tag=dev-pr47-9c1e2a7\n')
        for env in [{'PR_NUMBER': ''}, {'PR_NUMBER': '0'}, {'PR_NUMBER': '4 7'}, {'HEAD_SHA': 'main'},
                    {'HEAD_SHA': SHA.upper()}]:
            self.reset_output()
            self.assertNotEqual(self.run_step('identity', **env).returncode, 0, env)
            self.assertEqual(self.output(), '')

    def test_image_must_be_a_plain_repository_name(self):
        for image in ['worker', 'team/worker-api', 'a.b_c__d--e']:
            self.reset_output()
            self.assertEqual(self.run_step('identity', IMAGE=image).returncode, 0, image)
        for image in ['w', 'Worker', 'worker,push=false', 'worker\nname=evil', 'worker/', '-worker',
                      'worker ImageNotFoundException', 'worker(ImageNotFoundException)', 'a' * 257]:
            self.reset_output()
            self.assertNotEqual(self.run_step('identity', IMAGE=image).returncode, 0, image)
            self.assertEqual(self.output(), '')

    def test_existing_tag_is_reused_only_with_its_attestation(self):
        result = self.run_step('reuse')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output(), f'tag=dev-pr47-9c1e2a7\ndigest={DIGEST}\n')
        self.reset_output()
        self.assertNotEqual(self.run_step('reuse', TEST_SIGNER='untrusted').returncode, 0)
        self.assertEqual(self.output(), '')

    def test_missing_tag_builds_and_other_registry_errors_fail(self):
        for code in ['ImageNotFoundException', 'RepositoryNotFoundException']:
            missing = self.run_step('reuse', TEST_AWS=f'An error occurred ({code}) when calling the DescribeImages operation')
            self.assertEqual(missing.returncode, 0, missing.stderr)
            self.assertEqual(self.output(), '')
        for error in ['An error occurred (AccessDeniedException)',
                      "An error occurred (ValidationException): repositoryName 'ImageNotFoundException' is invalid",
                      "An error occurred (ValidationException): repositoryName 'RepositoryNotFoundException' is invalid"]:
            self.assertNotEqual(self.run_step('reuse', TEST_AWS=error).returncode, 0, error)
            self.assertEqual(self.output(), '')

    def test_reuse_skips_the_build_and_retry_covers_a_failed_or_hung_attempt(self):
        for step_id in ['build', 'attest', 'tag']:
            self.assertEqual(step(step_id)['if'], "steps.reuse.outputs.digest == ''")
        buildx = next(s for s in STEPS if s.get('uses', '').startswith('docker/setup-buildx-action@'))
        self.assertEqual(buildx['if'], "steps.reuse.outputs.digest == ''")
        self.assertEqual(step('attest')['continue-on-error'], 'true')
        self.assertIn('timeout-minutes', step('attest'))
        retry = next(s for s in STEPS if s.get('name', '').startswith('Retry attestation'))
        self.assertEqual(retry['if'], "${{ !cancelled() && steps.build.outcome == 'success' && "
                                      "(steps.attest.outcome == 'failure' || steps.attest.outcome == 'cancelled') }}")
        self.assertNotIn('continue-on-error', retry)

    def test_outputs_name_only_a_tagged_attested_image(self):
        self.assertEqual(JOB['outputs'], {
            'tag': '${{ steps.reuse.outputs.tag || steps.tag.outputs.tag }}',
            'digest': '${{ steps.reuse.outputs.digest || steps.tag.outputs.digest }}',
        })

    def test_head_commit_is_checked_out_and_stamped_last(self):
        checkout = next(s for s in STEPS if s.get('uses', '').startswith('actions/checkout@'))
        self.assertEqual(checkout['with']['ref'], '${{ github.event.pull_request.head.sha }}')
        build = step('build')['with']
        args = [a.strip() for a in build['build-args'].splitlines() if a.strip()]
        self.assertEqual(args, ['${{ inputs.build-args }}', 'GIT_SHA=${{ github.event.pull_request.head.sha }}'])
        labels = build['labels'].splitlines()
        self.assertIn('org.opencontainers.image.revision=${{ github.event.pull_request.head.sha }}', labels)
        self.assertIn('org.opencontainers.image.created=${{ steps.source.outputs.created }}', labels)

    def test_build_reads_the_main_cache_and_writes_none(self):
        build = step('build')['with']
        self.assertEqual(build['cache-from'], 'type=gha,scope=${{ inputs.image }}')
        self.assertNotIn('cache-to', build)

    def test_created_label_is_the_head_commit_time_in_utc(self):
        repo = self.root / 'repo'
        repo.mkdir()
        git = dict(self.env, GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@example.com',
                   GIT_COMMITTER_NAME='t', GIT_COMMITTER_EMAIL='t@example.com',
                   GIT_AUTHOR_DATE='2020-05-06T07:08:09+00:00',
                   GIT_COMMITTER_DATE='2026-01-02T03:04:05+08:00',
                   GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull)
        subprocess.run(['git', 'init', '-q', str(repo)], env=git, check=True)
        subprocess.run(['git', '-C', str(repo), 'commit', '-q', '--allow-empty', '-m', 'c'], env=git, check=True)
        sha = subprocess.run(['git', '-C', str(repo), 'rev-parse', 'HEAD'], env=git, check=True,
                             capture_output=True, text=True).stdout.strip()
        result = self.run_step('source', cwd=repo, HEAD_SHA=sha, TZ='Asia/Shanghai')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output(), 'created=2026-01-01T19:04:05Z\n')
        self.assertNotEqual(self.run_step('source', cwd=repo, HEAD_SHA='c' * 40).returncode, 0)

    def test_tag_is_added_last_and_only_to_the_attested_digest(self):
        build = step('build')['with']
        self.assertNotIn('tags', build)
        self.assertNotIn('push', build)
        self.assertIn('push-by-digest=true', build['outputs'])
        self.assertEqual(STEPS[-1]['id'], 'tag')
        manifest = '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json","layers":[]}'
        digest = 'sha256:' + hashlib.sha256(manifest.encode()).hexdigest()
        stored = self.root / 'stored.json'
        stored.write_text(json.dumps({'images': [{'imageManifest': manifest,
                                                   'imageManifestMediaType': 'application/vnd.oci.image.manifest.v1+json'}]}))
        log = self.root / 'aws.log'
        self.stub('aws', '''#!/bin/sh
echo "$@" >> "$TEST_AWS_LOG"
case "$2" in
  batch-get-image) cat "$TEST_STORED" ;;
  put-image) [ -z "$TEST_PUT_ERROR" ] || { echo "$TEST_PUT_ERROR" >&2; exit 254; } ;;
esac
''')
        env = dict(TEST_STORED=str(stored), TEST_AWS_LOG=str(log), TEST_PUT_ERROR='', DIGEST=digest)

        ok = self.run_step('tag', **env)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        calls = log.read_text()
        self.assertIn(f'imageDigest={digest}', calls)
        self.assertIn(f'ecr put-image --repository-name worker --image-tag dev-pr47-9c1e2a7 --image-digest {digest}', calls)
        self.assertEqual(self.output(), f'tag=dev-pr47-9c1e2a7\ndigest={digest}\n')

        self.reset_output()
        again = self.run_step('tag', **{**env, 'TEST_PUT_ERROR': 'An error occurred (ImageAlreadyExistsException) when calling the PutImage operation'})
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.output(), f'tag=dev-pr47-9c1e2a7\ndigest={digest}\n')

        self.reset_output()
        taken = self.run_step('tag', **{**env, 'TEST_PUT_ERROR': 'An error occurred (ImageTagAlreadyExistsException) when calling the PutImage operation'})
        self.assertNotEqual(taken.returncode, 0)
        self.assertIn('ImageTagAlreadyExistsException', taken.stderr)
        self.assertEqual(self.output(), '')

        log.write_text('')
        other = self.run_step('tag', **{**env, 'DIGEST': 'sha256:' + 'c' * 64})
        self.assertNotEqual(other.returncode, 0)
        self.assertIn('does not hash to the attested', other.stderr)
        self.assertNotIn('put-image', log.read_text())
        self.assertEqual(self.output(), '')

    def test_defaults_target_arm64_and_optional_inputs(self):
        inputs = WORKFLOW['on']['workflow_call']['inputs']
        self.assertEqual(inputs['platform']['default'], 'linux/arm64')
        self.assertEqual(inputs['runner']['default'], 'blacksmith-4vcpu-ubuntu-2404-arm')
        self.assertEqual(inputs['aws-role']['required'], 'true')
        self.assertNotIn('default', inputs['aws-role'])
        self.assertEqual(inputs['environment']['default'], '')
        self.assertEqual(JOB['environment'], '${{ inputs.environment }}')
        self.assertEqual(inputs['no-cache-filters']['default'], '')
        self.assertEqual(step('build')['with']['no-cache-filters'], '${{ inputs.no-cache-filters }}')

    def test_shared_inputs_secrets_and_steps_match_publish_image(self):
        release_wf = yaml.load(Path('.github/workflows/publish-image.yml').read_text(), Loader=yaml.BaseLoader)
        release_inputs = release_wf['on']['workflow_call']['inputs']
        pr_inputs = WORKFLOW['on']['workflow_call']['inputs']
        for name in ['context', 'aws-role', 'aws-region', 'no-cache-filters', 'submodules',
                     'submodule-repositories', 'prepare', 'app-token-repositories', 'app-token-secret']:
            self.assertEqual(pr_inputs[name], release_inputs[name], f'input {name} drifted')
        self.assertEqual(WORKFLOW['on']['workflow_call']['secrets'], release_wf['on']['workflow_call']['secrets'])

        release_steps = release_wf['jobs']['publish']['steps']
        for step_id in ['checkout-token', 'prepare', 'app-token']:
            release_step = next(s for s in release_steps if s.get('id') == step_id)
            self.assertEqual(step(step_id), release_step, f'step {step_id} drifted')
        release_identity = next(s for s in release_steps if s.get('id') == 'identity')
        self.assertEqual(step('identity')['env'], release_identity['env'])
        marker = "app_repos=''"
        self.assertIn(marker, step('identity')['run'])
        self.assertIn(marker, release_identity['run'])
        pr_block = step('identity')['run'].split(marker, 1)[1].split('echo "tag=', 1)[0].strip()
        release_block = release_identity['run'].split(marker, 1)[1].split('echo "app-token-repositories=', 1)[0].strip()
        self.assertTrue(pr_block.startswith(release_block.rstrip('fi').strip()))

    def test_app_token_is_read_only_scoped_and_minted_only_for_a_build(self):
        mint = step('app-token')
        self.assertEqual(mint['if'], "steps.reuse.outputs.digest == '' && steps.identity.outputs.app-token-repositories != ''")
        self.assertEqual(mint['with']['permission-contents'], 'read')
        self.assertEqual(mint['with']['repositories'], '${{ steps.identity.outputs.app-token-repositories }}')
        self.assertEqual([k for k in mint['with'] if k.startswith('permission-')], ['permission-contents'])
        build = step('build')
        self.assertLess(STEPS.index(mint), STEPS.index(build))
        self.assertIn('${{ secrets.build-secrets }}', build['with']['secrets'])
        self.assertIn("format('{0}={1}', inputs.app-token-secret, steps.app-token.outputs.token)", build['with']['secrets'])
        self.assertEqual(WORKFLOW['on']['workflow_call']['inputs']['app-token-repositories']['default'], '')

        self.reset_output()
        ok = self.run_step('identity', APP_TOKEN_REPOSITORIES=' repo-a , \n repo-b.git \n')
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(self.output(), 'tag=dev-pr47-9c1e2a7\napp-token-repositories=repo-a,repo-b.git\n')

        for bad in [' ', ' , \n , ', 'org/repo', 'repo a', '..']:
            self.reset_output()
            self.assertNotEqual(self.run_step('identity', APP_TOKEN_REPOSITORIES=bad).returncode, 0, bad)
            self.assertEqual(self.output(), '')

    def test_checkout_token_is_read_only_and_covers_the_caller_and_its_submodules(self):
        mint = step('checkout-token')
        checkout = next(s for s in STEPS if s.get('uses', '').startswith('actions/checkout'))
        self.assertEqual(STEPS.index(mint) + 1, STEPS.index(checkout))
        self.assertEqual(mint['if'], "inputs.submodule-repositories != ''")
        self.assertEqual(mint['with']['owner'], '${{ github.repository_owner }}')
        self.assertEqual(mint['with']['repositories'].split(),
                         ['${{', 'github.event.repository.name', '}}', '${{', 'inputs.submodule-repositories', '}}'])
        self.assertEqual([(k, v) for k, v in mint['with'].items() if k.startswith('permission-')],
                         [('permission-contents', 'read')])
        self.assertEqual(checkout['with']['token'], '${{ steps.checkout-token.outputs.token || github.token }}')
        self.assertEqual(checkout['with']['submodules'], '${{ inputs.submodules }}')
        self.assertEqual(checkout['with']['persist-credentials'], 'false')
        self.assertEqual(WORKFLOW['on']['workflow_call']['inputs']['submodule-repositories']['default'], '')
        for s in STEPS:
            if s is not checkout:
                self.assertNotIn('steps.checkout-token', str(s))

    def test_prepare_runs_fail_fast_without_the_job_token_and_before_credentials(self):
        prepare = step('prepare')
        self.assertEqual(prepare['if'], "inputs.prepare != ''")
        for name in ['GH_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']:
            self.assertEqual(prepare['env'][name], '')
        aws = next(i for i, s in enumerate(STEPS) if 'configure-aws-credentials' in s.get('uses', ''))
        checkout = next(i for i, s in enumerate(STEPS) if s.get('uses', '').startswith('actions/checkout'))
        self.assertLess(checkout, STEPS.index(prepare))
        self.assertLess(STEPS.index(prepare), aws)
        marker = self.root / 'prepared'
        ok = self.run_step('prepare', PREPARE=f'true\ntouch {marker}')
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertTrue(marker.exists())
        later = self.root / 'later'
        self.assertNotEqual(self.run_step('prepare', PREPARE=f'false\ntouch {later}').returncode, 0)
        self.assertFalse(later.exists())


if __name__ == '__main__':
    unittest.main()
