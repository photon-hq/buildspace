"""Check the package stage/promote workflows' trust boundaries and pack step."""
import json
from itertools import product
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import unittest

import yaml

STAGE = yaml.load(Path('.github/workflows/package-stage.yml').read_text(), Loader=yaml.BaseLoader)
PROMOTE = yaml.load(Path('.github/workflows/package-promote.yml').read_text(), Loader=yaml.BaseLoader)
CALLER_SCRIPTS = re.compile(r'inputs\.(pack|verify|install|level-check)\b|cargo ')
# Later jobs only ask whether the caller set a level check, and never run it:
# a caller without one gets no level from the build, whatever the build says.
LEVEL_GATE = "${{ inputs.level-check != '' && needs.build.outputs.required-level || '' }}"
# GitHub states who dispatched the run and who started this attempt; no input
# can claim either, and a re-run by or of someone else's run is not trusted.
TRUSTED_DISPATCH = "github.event_name == 'workflow_dispatch' && inputs.trusted-actor != '' && github.actor == inputs.trusted-actor && github.triggering_actor == inputs.trusted-actor"
# A push to main is a reviewed merge where main requires pull requests; the
# caller opts in. Dispatches, schedules and other branches are not.
MERGED_PUSH = "inputs.merge-approves && github.event_name == 'push' && github.ref == 'refs/heads/main'"
# Likewise, later jobs take the build's word that it kept the latest release
# only when the caller turned skip-unchanged on.
UNCHANGED_GATE = "${{ inputs.skip-unchanged && needs.build.outputs.unchanged || '' }}"


def step(job, name):
    return next(s for s in job['steps'] if s.get('name') == name)


def without_level_gate(value):
    if isinstance(value, dict):
        return {key: without_level_gate(item) for key, item in value.items()}
    if isinstance(value, list):
        return [without_level_gate(item) for item in value]
    return '' if value == LEVEL_GATE else value


class WorkflowTests(unittest.TestCase):
    def test_only_the_stage_build_can_opt_in_to_blacksmith(self):
        option = STAGE['on']['workflow_call']['inputs']['use-blacksmith']
        self.assertEqual(option['type'], 'boolean')
        self.assertEqual(option['default'], 'false')
        self.assertEqual(
            STAGE['jobs']['build']['runs-on'],
            "${{ inputs.use-blacksmith && 'blacksmith-4vcpu-ubuntu-2404' || 'ubuntu-24.04' }}",
        )
        for name, job in STAGE['jobs'].items():
            if name != 'build':
                self.assertEqual(job['runs-on'], 'ubuntu-24.04', name)

    def test_actions_are_pinned_and_inputs_never_reach_a_shell_directly(self):
        for workflow in (STAGE, PROMOTE):
            for job in workflow['jobs'].values():
                for s in job['steps']:
                    if 'uses' in s:
                        self.assertRegex(s['uses'], r'@[a-f0-9]{40}$')
                    self.assertNotIn('${{', s.get('run', ''))

    def test_caller_code_runs_only_in_the_read_only_build_job(self):
        build = STAGE['jobs']['build']
        self.assertEqual(build['permissions'], {'contents': 'read', 'packages': 'read', 'actions': 'read'})
        self.assertEqual(build['if'], "github.ref == 'refs/heads/main' || inputs.dry-run")
        for name, job in STAGE['jobs'].items():
            if name != 'build':
                self.assertIsNone(CALLER_SCRIPTS.search(yaml.dump(without_level_gate(job))), name)
        self.assertEqual(json.dumps(STAGE).count(LEVEL_GATE), 2)

    def test_the_install_token_reaches_only_the_install_script(self):
        self.assertEqual(STAGE['on']['workflow_call']['secrets']['INSTALL_TOKEN']['required'], 'false')
        holders = [
            (name, s.get('name'))
            for name, job in STAGE['jobs'].items()
            for s in job['steps']
            if 'secrets.INSTALL_TOKEN' in yaml.dump(s)
        ]
        self.assertEqual(holders, [('build', 'Install')])
        self.assertNotIn('secrets.INSTALL_TOKEN', yaml.dump({k: v for k, v in STAGE['jobs']['build'].items() if k != 'steps'}))
        self.assertNotIn('INSTALL_TOKEN', yaml.dump(PROMOTE))

    def test_promotion_carries_its_candidates_under_the_callers_artifact_name(self):
        self.assertEqual(PROMOTE['on']['workflow_call']['inputs']['artifact-name']['default'], 'package-promotion')
        named = [
            (name, s['uses'].split('@')[0].split('/')[-1])
            for name, job in PROMOTE['jobs'].items()
            for s in job['steps']
            if s.get('with', {}).get('name') == '${{ inputs.artifact-name }}'
        ]
        self.assertEqual(named, [('resolve', 'upload-artifact'), ('publish', 'download-artifact')])

    def test_the_publish_job_receives_the_build_under_the_callers_artifact_name(self):
        self.assertEqual(STAGE['on']['workflow_call']['inputs']['artifact-name']['default'], 'package-release')
        named = [
            (name, s['uses'].split('@')[0].split('/')[-1])
            for name, job in STAGE['jobs'].items()
            for s in job['steps']
            if s.get('with', {}).get('name') == '${{ inputs.artifact-name }}'
        ]
        self.assertEqual(named, [('build', 'upload-artifact'), ('publish', 'download-artifact')])

    def test_staging_publication_requires_main_and_attests_before_publishing(self):
        publish = STAGE['jobs']['publish']
        self.assertEqual(publish['needs'], ['version', 'build', 'verify-ci'])
        self.assertEqual(publish['if'], "github.ref == 'refs/heads/main' && !inputs.dry-run")
        names = [s.get('name') for s in publish['steps']]
        self.assertLess(names.index('Attest every packed file'), names.index('Publish the staging build and attach its candidates'))
        self.assertLess(names.index('Attest every packaged crate'), names.index('Publish the staging build and attach its candidates'))
        self.assertEqual(step(publish, 'Attest every packaged crate')['if'], "inputs.crates != ''")
        self.assertEqual(publish['concurrency']['cancel-in-progress'], 'false')

    def test_the_version_is_computed_read_only_and_reaches_the_packs_and_the_publication(self):
        version = STAGE['jobs']['version']
        self.assertEqual(version['permissions'], {'contents': 'read', 'pull-requests': 'read'})
        self.assertEqual(version['if'], STAGE['jobs']['build']['if'])
        self.assertEqual(STAGE['jobs']['build']['needs'], 'version')
        checkout = next(s for s in version['steps'] if s.get('uses', '').startswith('actions/checkout@'))
        self.assertEqual(checkout['with'], {'ref': '${{ github.sha }}', 'fetch-depth': '0', 'persist-credentials': 'false'})
        compute = step(version, 'Compute the release version')
        self.assertEqual(compute['env'], {'PRODUCTION_TAG_PREFIX': '${{ inputs.production-tag-prefix }}', 'PATHS': '${{ inputs.paths }}'})
        self.assertEqual(version['outputs'], {
            'version': '${{ steps.version.outputs.version }}',
            'bump': '${{ steps.version.outputs.bump }}',
            'source-commit': '${{ steps.version.outputs.source-commit }}',
        })
        self.assertEqual(STAGE['on']['workflow_call']['inputs']['paths']['default'], '')
        build = STAGE['jobs']['build']
        level = step(build, 'Check the release level')
        self.assertEqual(level['env']['BUMP'], '${{ needs.version.outputs.bump }}')
        pack = step(build, 'Pack the production candidate')
        self.assertEqual(pack['env']['RELEASE_VERSION'], '${{ steps.level.outputs.version }}')
        collect = step(build, 'Collect')
        self.assertEqual(collect['env']['BUMP'], '${{ steps.unchanged.outputs.bump || steps.level.outputs.bump }}')
        self.assertIn('--bump "$BUMP"', collect['run'])
        # The publish job takes the bump from the read-only job and applies the build's level itself.
        publish = step(STAGE['jobs']['publish'], 'Publish the staging build and attach its candidates')
        self.assertEqual(publish['env']['BUMP'], '${{ needs.version.outputs.bump }}')
        self.assertEqual(publish['env']['REQUIRED_LEVEL'], LEVEL_GATE)
        self.assertEqual(publish['env']['UNCHANGED'], UNCHANGED_GATE)
        self.assertIn('--bump "$BUMP"', publish['run'])
        self.assertIn('--required-level="$REQUIRED_LEVEL" --unchanged="$UNCHANGED"', publish['run'])
        self.assertEqual(build['outputs']['required-level'], '${{ steps.level.outputs.required-level }}')

    def test_the_level_check_runs_after_verification_and_before_the_packs(self):
        inputs = STAGE['on']['workflow_call']['inputs']
        self.assertEqual((inputs['level-check']['type'], inputs['level-check']['default']), ('string', ''))
        names = [s.get('name') for s in STAGE['jobs']['build']['steps']]
        self.assertLess(names.index('Verify'), names.index('Check the release level'))
        self.assertLess(names.index('Check the release level'), names.index('Package the Rust crates'))
        level = step(STAGE['jobs']['build'], 'Check the release level')
        self.assertNotIn('continue-on-error', level)
        self.assertNotIn('if', level)
        self.assertEqual(level['env'], {
            'LEVEL_CHECK': '${{ inputs.level-check }}',
            'BUMP': '${{ needs.version.outputs.bump }}',
            'PRODUCTION_TAG_PREFIX': '${{ inputs.production-tag-prefix }}',
        })
        with tempfile.TemporaryDirectory() as directory:
            tools = Path(directory, 'tools')
            tools.mkdir()
            calls = Path(directory, 'calls')
            Path(tools, 'package-release.mjs').write_text(
                'import { appendFileSync } from "node:fs";\n'
                'appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2)) + "\\n");\n')

            def run(script, start='{"from":"v1.4.2"}'):
                calls.write_text('')
                env = dict(PATH=os.environ['PATH'], RUNNER_TEMP=directory, RELEASE_TOOLS=str(tools), CALLS=str(calls),
                           LEVEL_CHECK=script, BUMP=start, PRODUCTION_TAG_PREFIX='')
                result = subprocess.run(['bash', '-c', level['run']], env=env, capture_output=True, text=True, timeout=10)
                return result, [json.loads(line) for line in calls.read_text().splitlines()]

            def requested(arguments):
                return next(a for a in arguments if a.startswith('--required-level='))[len('--required-level='):]

            result, invoked = run('')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([requested(arguments) for arguments in invoked], [''])
            result, invoked = run('test "$RELEASE_FROM" = v1.4.2; printf " major\\n" > "$RELEASE_LEVEL_FILE"')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([requested(arguments) for arguments in invoked], ['major'])
            # The script's words reach the level's validation as written, only trimmed.
            for written in ('ma jor', '--major', 'minor\npatch'):
                result, invoked = run('printf %%s "%s" > "$RELEASE_LEVEL_FILE"' % written)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([requested(arguments) for arguments in invoked], [written])
            # Blanks, a byte order mark included, are no level.
            for blank in (r'" \n"', r"'\357\273\277'", r"'\357\273\277 \n'"):
                result, invoked = run('printf %s > "$RELEASE_LEVEL_FILE"' % blank)
                self.assertNotEqual(result.returncode, 0, blank)
                self.assertIn('wrote no level', result.stderr, blank)
                self.assertEqual(invoked, [], blank)
            result, invoked = run('test -z "$RELEASE_FROM"; echo none > "$RELEASE_LEVEL_FILE"', start='{"from":null}')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([requested(arguments) for arguments in invoked], ['none'])
            result, invoked = run('echo "checked"')
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('wrote no level', result.stderr)
            self.assertEqual(invoked, [])
            result, invoked = run('exit 7')
            self.assertEqual(result.returncode, 7)
            self.assertEqual(invoked, [])

    def test_crates_are_packaged_after_verification_and_before_the_npm_packs(self):
        names = [s.get('name') for s in STAGE['jobs']['build']['steps']]
        self.assertLess(names.index('Verify'), names.index('Package the Rust crates'))
        self.assertLess(names.index('Package the Rust crates'), names.index('Pack the production candidate'))
        self.assertIn('--crates="$CRATES"', step(STAGE['jobs']['publish'], 'Publish the staging build and attach its candidates')['run'])

    def test_promotion_resolves_read_only_and_publishes_behind_the_environment(self):
        resolve = PROMOTE['jobs']['resolve']
        self.assertEqual(resolve['if'], "github.ref == 'refs/heads/main'")
        self.assertFalse(any(level == 'write' for level in resolve['permissions'].values()))
        publish = PROMOTE['jobs']['publish']
        self.assertEqual(publish['needs'], 'resolve')
        self.assertEqual(publish['if'], "needs.resolve.outputs.pending == 'true'")
        self.assertEqual(publish['environment'], "${{ !(%s || %s) && inputs.environment || '' }}" % (TRUSTED_DISPATCH, MERGED_PUSH))
        self.assertEqual(PROMOTE['on']['workflow_call']['inputs']['environment']['default'], 'production')
        self.assertIn('--channel production', step(publish, 'Publish the candidates under latest')['run'])
        signer = step(resolve, 'Resolve and verify the candidates')['env']['SIGNER_WORKFLOW']
        self.assertEqual(signer, '${{ job.workflow_repository }}/.github/workflows/package-stage.yml')
        self.assertNotEqual(STAGE['jobs']['publish']['concurrency']['group'], publish['concurrency']['group'])


    def test_only_the_trusted_actors_own_dispatch_publishes_without_the_environment(self):
        inputs = PROMOTE['on']['workflow_call']['inputs']
        self.assertEqual(inputs['trusted-actor']['default'], '')
        resolve = step(PROMOTE['jobs']['resolve'], 'Resolve and verify the candidates')
        self.assertEqual(resolve['env']['APPROVED_BY'], "${{ %s && github.triggering_actor || '' }}" % TRUSTED_DISPATCH)
        self.assertIn('--approved-by "$APPROVED_BY"', resolve['run'])
        # Its declaration and the two expressions above: nothing else decides on it.
        self.assertEqual(yaml.dump(PROMOTE).count('trusted-actor'), 7)

    def test_only_a_merge_to_main_the_caller_opts_into_publishes_without_the_environment(self):
        inputs = PROMOTE['on']['workflow_call']['inputs']
        self.assertEqual((inputs['merge-approves']['type'], inputs['merge-approves']['default']), ('boolean', 'false'))
        resolve = step(PROMOTE['jobs']['resolve'], 'Resolve and verify the candidates')
        self.assertEqual(resolve['env']['MERGED'], '${{ %s }}' % MERGED_PUSH)
        self.assertIn('--merged "$MERGED"', resolve['run'])
        # Its declaration and the two expressions above: nothing else decides on it.
        self.assertEqual(yaml.dump(PROMOTE).count('merge-approves'), 3)

    def test_each_publication_notifies_central_renovate_when_the_caller_has_the_app(self):
        self.assertNotIn('downstream', PROMOTE['on']['workflow_call']['inputs'])
        self.assertNotIn('notify-downstream', PROMOTE['jobs'])
        notify = PROMOTE['jobs']['notify-renovate']
        self.assertEqual((notify['needs'], notify['continue-on-error'], notify['permissions']), ('publish', 'true', {}))
        self.assertNotIn('if', notify)
        self.assertEqual(notify['env'], {'HAS_APP': "${{ secrets.APP_ID != '' }}"})
        mint = step(notify, 'Mint dispatch token')
        self.assertEqual(mint['with']['repositories'], 'renovate')
        dispatch = step(notify, 'Ask Renovate to check for updates')
        self.assertEqual((mint['if'], dispatch['if']), ("env.HAS_APP == 'true'",) * 2)
        self.assertIn('repos/$GITHUB_REPOSITORY_OWNER/renovate/dispatches', dispatch['run'])
        self.assertIn('event_type=internal-package-published', dispatch['run'])

    def test_every_package_records_its_source_and_usage_before_collection(self):
        build = STAGE['jobs']['build']
        names = [s.get('name') for s in build['steps']]
        stamp = step(build, 'Record the source commit, repository and usage list in every package')
        self.assertLess(names.index('Pack the production candidate'), names.index(stamp['name']))
        self.assertLess(names.index(stamp['name']), names.index('Collect'))
        # npmjs packages get their usage list too; the stamp itself leaves their source to npm.
        self.assertNotIn('if', stamp)
        self.assertEqual(stamp['env'], {
            'SOURCE_COMMIT': '${{ needs.version.outputs.source-commit }}',
            'BUMP': '${{ steps.level.outputs.bump }}',
            'REGISTRY': '${{ inputs.registry }}',
        })
        self.assertIn('--git-head "$SOURCE_COMMIT" --bump "$BUMP" --registry "$REGISTRY"', stamp['run'])
        self.assertIn('--production "$RUNNER_TEMP/pack/production" --proto-usage "$GITHUB_WORKSPACE"', stamp['run'])
        self.assertNotIn('--staging', stamp['run'])

    def test_an_unchanged_build_keeps_the_latest_release_only_when_the_caller_asks(self):
        inputs = STAGE['on']['workflow_call']['inputs']
        self.assertEqual((inputs['skip-unchanged']['type'], inputs['skip-unchanged']['default']), ('boolean', 'false'))
        self.assertEqual((inputs['version-files']['type'], inputs['version-files']['default']), ('string', ''))
        build = STAGE['jobs']['build']
        names = [s.get('name') for s in build['steps']]
        keep = step(build, 'Keep the latest release when no package changed')
        # It compares the stamped packages, and collection takes its bump.
        self.assertLess(names.index('Record the source commit, repository and usage list in every package'), names.index(keep['name']))
        self.assertEqual(names.index(keep['name']) + 1, names.index('Collect'))
        self.assertEqual((keep['id'], keep['if']), ('unchanged', 'inputs.skip-unchanged'))
        self.assertEqual(keep['env'], {
            'BUMP': '${{ steps.level.outputs.bump }}',
            'PRODUCTION_TAG_PREFIX': '${{ inputs.production-tag-prefix }}',
            'REGISTRY': '${{ inputs.registry }}',
            'VERSION_FILES': '${{ inputs.version-files }}',
        })
        self.assertIn('unchanged --bump "$BUMP" --production-tag-prefix "$PRODUCTION_TAG_PREFIX"', keep['run'])
        self.assertIn('--registry "$REGISTRY" --production "$RUNNER_TEMP/pack/production" --version-files="$VERSION_FILES"', keep['run'])
        self.assertEqual(build['outputs']['unchanged'], '${{ steps.unchanged.outputs.unchanged }}')
        self.assertEqual(json.dumps(STAGE).count(UNCHANGED_GATE), 2)
        # Crates release on their own and the comparison reads only npm packages, so
        # the build refuses them before it fetches or runs anything. A level check
        # combines: it runs before the comparison, which takes its bump.
        refuse = build['steps'][0]
        self.assertEqual((refuse['name'], refuse['if']), ('Refuse skip-unchanged with crates', 'inputs.skip-unchanged'))
        self.assertEqual(refuse['env'], {'CRATES': '${{ inputs.crates }}'})
        for crates, refused in (('', False), (' \n', False), ('adapter', True)):
            result = subprocess.run(['bash', '-c', refuse['run']], env=dict(PATH=os.environ['PATH'], CRATES=crates, LEVEL_CHECK='npm run api-check'),
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode != 0, refused, crates)
            self.assertEqual('cannot be combined with crates' in result.stderr, refused, crates)
        self.assertLess(names.index('Check the release level'), names.index(keep['name']))

    def test_stage_packs_only_the_candidate_and_publishes_no_staging_package(self):
        inputs = STAGE['on']['workflow_call']['inputs']
        self.assertNotIn('staging-package', inputs)
        self.assertNotIn('downstream', inputs)
        self.assertNotIn('notify-downstream', STAGE['jobs'])
        collect = step(STAGE['jobs']['build'], 'Collect')
        self.assertIn('--production "$RUNNER_TEMP/pack/production"', collect['run'])
        self.assertNotIn('--staging', collect['run'])
        publish = STAGE['jobs']['publish']
        self.assertNotIn('packages', publish['permissions'])
        self.assertNotIn('--staging-package', step(publish, 'Publish the staging build and attach its candidates')['run'])

    def test_a_pull_request_is_told_its_version_by_a_job_that_runs_no_caller_code(self):
        self.assertNotIn('permissions', STAGE)
        for name, job in STAGE['jobs'].items():
            self.assertEqual('permissions' in job, name != 'comment-version', name)
        inputs = STAGE['on']['workflow_call']['inputs']
        self.assertEqual((inputs['announce-version']['type'], inputs['announce-version']['default']), ('boolean', 'false'))
        comment = STAGE['jobs']['comment-version']
        self.assertEqual(comment['needs'], ['version', 'build'])
        self.assertEqual(comment['if'], "github.event_name == 'pull_request' && inputs.announce-version")
        self.assertEqual(comment['concurrency'], {
            'group': 'package-version-${{ github.repository }}-${{ github.event.pull_request.number }}-${{ inputs.package }}',
            'queue': 'max',
        })
        post = step(comment, 'Comment what merging publishes')
        self.assertEqual(post['continue-on-error'], 'true')
        # The build job ran the caller's code: only the package list and the
        # release level come from it, and the script checks both.
        self.assertEqual(post['env'], {
            'BUMP': '${{ needs.version.outputs.bump }}',
            'REQUIRED_LEVEL': LEVEL_GATE,
            'UNCHANGED': UNCHANGED_GATE,
            'PRODUCTION_TAG_PREFIX': '${{ inputs.production-tag-prefix }}',
            'PACKAGE': '${{ inputs.package }}',
            'PACKAGE_SELECTION': '${{ inputs.package-selection }}',
            'REGISTRY': '${{ inputs.registry }}',
            'PACKAGES': '${{ needs.build.outputs.packages }}',
        })
        self.assertIn('--package "$PACKAGE"', post['run'])
        self.assertIn('--required-level="$REQUIRED_LEVEL" --unchanged="$UNCHANGED"', post['run'])
        self.assertEqual(STAGE['jobs']['build']['outputs']['packages'], '${{ steps.collect.outputs.packages }}')
        self.assertNotIn('package', STAGE['jobs']['build']['outputs'])

    def test_every_release_script_uses_the_registry_and_selection_the_caller_names(self):
        for workflow in (STAGE, PROMOTE):
            self.assertEqual(workflow['on']['workflow_call']['inputs']['registry']['default'], 'https://npm.pkg.github.com')
            self.assertEqual(workflow['on']['workflow_call']['inputs']['package-selection']['default'], '')
        scripts = [
            (STAGE['jobs']['build'], 'Collect'),
            (STAGE['jobs']['comment-version'], 'Comment what merging publishes'),
            (STAGE['jobs']['publish'], 'Publish the staging build and attach its candidates'),
            (PROMOTE['jobs']['resolve'], 'Resolve and verify the candidates'),
            (PROMOTE['jobs']['publish'], 'Publish the candidates under latest'),
        ]
        for job, name in scripts:
            for env, input_name, flag in (('REGISTRY', 'registry', '--registry'), ('PACKAGE_SELECTION', 'package-selection', '--package-selection')):
                self.assertEqual(step(job, name)['env'][env], '${{ inputs.%s }}' % input_name, name)
                self.assertIn('%s "$%s"' % (flag, env), step(job, name)['run'], name)

    def test_npmjs_is_reached_through_trusted_publishing(self):
        publish = PROMOTE['jobs']['publish']
        install = step(publish, 'Install the npm that publishes through trusted publishing')
        self.assertEqual(install['if'], "inputs.registry == 'https://registry.npmjs.org'")
        version = re.search(r'npm@(\d+)\.(\d+)\.(\d+) ', install['run'])
        self.assertGreaterEqual(tuple(map(int, version.groups())), (11, 21, 0))
        names = [s.get('name') for s in publish['steps']]
        self.assertLess(names.index(install['name']), names.index('Publish the candidates under latest'))
        node = next(s for s in publish['steps'] if s.get('uses', '').startswith('actions/setup-node@'))
        self.assertEqual(node['with']['registry-url'], "${{ inputs.registry != 'https://registry.npmjs.org' && 'https://npm.pkg.github.com' || '' }}")
        self.assertEqual(node['with']['scope'], "${{ inputs.registry != 'https://registry.npmjs.org' && format('@{0}', github.repository_owner) || '' }}")
        self.assertEqual(STAGE['jobs']['publish']['permissions']['id-token'], 'write')
        # The caller grants id-token: write to the promotion that needs it.
        self.assertNotIn('permissions', PROMOTE)
        self.assertNotIn('permissions', PROMOTE['jobs']['publish'])
        for name, job in PROMOTE['jobs'].items():
            if name != 'publish':
                self.assertIn('permissions', job, name)

    def test_a_bun_repository_builds_with_bun_in_place_of_pnpm(self):
        self.assertEqual(STAGE['on']['workflow_call']['inputs']['bun-version']['default'], '')
        steps = STAGE['jobs']['build']['steps']
        pnpm = next(s for s in steps if s.get('uses', '').startswith('pnpm/action-setup@'))
        bun = next(s for s in steps if s.get('uses', '').startswith('oven-sh/setup-bun@'))
        self.assertEqual(pnpm['if'], "inputs.setup-pnpm && inputs.bun-version == ''")
        self.assertEqual(bun['if'], "inputs.bun-version != ''")
        self.assertEqual(bun['with'], {'bun-version': '${{ inputs.bun-version }}', 'no-cache': 'true'})

    def test_an_npm_repository_can_skip_pnpm_without_changing_the_default(self):
        inputs = STAGE['on']['workflow_call']['inputs']
        self.assertEqual(inputs['setup-pnpm']['type'], 'boolean')
        self.assertEqual(inputs['setup-pnpm']['default'], 'true')
        steps = STAGE['jobs']['build']['steps']
        node = next(s for s in steps if s.get('uses', '').startswith('actions/setup-node@'))
        self.assertNotIn('if', node)
        self.assertEqual(step(STAGE['jobs']['build'], 'Install')['env']['INSTALL'], '${{ inputs.install }}')

    def test_an_image_tag_selects_the_build_and_a_released_build_stores_nothing(self):
        resolve = PROMOTE['jobs']['resolve']
        self.assertIn('--image-tag "$IMAGE_TAG"', step(resolve, 'Resolve and verify the candidates')['run'])
        upload = next(s for s in resolve['steps'] if 'upload-artifact' in s.get('uses', ''))
        self.assertEqual(upload['if'], "steps.resolve.outputs.pending == 'true'")
        self.assertEqual(PROMOTE['on']['workflow_call']['outputs']['pending']['value'], '${{ jobs.resolve.outputs.pending }}')


class CiGateTests(unittest.TestCase):
    def test_wait_step_requires_the_latest_matching_green_main_push(self):
        sha = 'a' * 40
        workflow = 'verify-contracts.yaml'
        green = dict(id=5, path=f'.github/workflows/{workflow}', head_sha=sha,
                     head_branch='main', event='push', status='completed', conclusion='success')
        gate = step(STAGE['jobs']['verify-ci'], 'Require CI to pass on this exact commit')
        with tempfile.TemporaryDirectory() as directory:
            gh = Path(directory, 'gh')
            gh.write_text('#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = api ] && [ "$2" = "$ENDPOINT" ] || exit 7\nprintf "%s" "$RESPONSE"\n')
            gh.chmod(0o755)
            env = dict(PATH=f"{directory}:{os.environ['PATH']}", HOME=directory, GITHUB_SHA=sha,
                       GITHUB_REPOSITORY='example/package', RELEASE_TOOLS=str(Path('.github/package-release').resolve()),
                       CI_WORKFLOW=workflow, CI_WAIT_MINUTES='0',
                       ENDPOINT=f'repos/example/package/actions/workflows/{workflow}/runs?head_sha={sha}&event=push&branch=main&per_page=100')
            for runs, error in (
                ([green], None),
                ([green, dict(green, id=6, conclusion='failure')], 'concluded failure'),
                ([green, dict(green, id=6, conclusion='cancelled')], 'concluded cancelled'),
                ([green, dict(green, id=6, status='queued', conclusion=None)], 'Timed out'),
                ([], 'Timed out'),
                ([dict(green, head_sha='b' * 40), dict(green, event='pull_request'),
                  dict(green, head_branch='staging'), dict(green, path='.github/workflows/other.yml')], 'Timed out'),
            ):
                with self.subTest(runs=runs):
                    response = json.dumps({'workflow_runs': runs})
                    result = subprocess.run(['bash', '-euo', 'pipefail', '-c', gate['run']], cwd=directory,
                                            env={**env, 'RESPONSE': response}, capture_output=True, text=True, timeout=5)
                    self.assertEqual(result.returncode, 1 if error else 0, result.stderr)
                    self.assertIn(error or f'{workflow} passed on {sha}', result.stderr if error else result.stdout)

    def test_gate_fetch_uses_public_release_tools_and_only_reads_actions(self):
        gate = STAGE['jobs']['verify-ci']
        self.assertEqual(gate['needs'], 'version')
        self.assertEqual(gate['permissions'], {'actions': 'read'})
        self.assertNotIn('environment', gate)
        fetch, wait = gate['steps']
        version_fetch = STAGE['jobs']['version']['steps'][0]
        self.assertEqual(fetch['env'], version_fetch['env'])
        self.assertEqual(fetch['run'], version_fetch['run'])
        self.assertEqual(fetch['if'], "inputs.ci-workflow != ''")
        self.assertNotIn('GH_TOKEN', fetch['env'])
        self.assertNotIn('env', gate)
        self.assertNotIn('uses', fetch)
        self.assertNotIn('uses', wait)
        self.assertEqual(wait['env']['CI_WORKFLOW'], '${{ inputs.ci-workflow }}')
        self.assertEqual(wait['env']['GH_TOKEN'], '${{ github.token }}')

    def test_inline_and_external_verification_are_independent_publication_gates(self):
        build = STAGE['jobs']['build']
        gate = STAGE['jobs']['verify-ci']
        publish = STAGE['jobs']['publish']
        self.assertEqual(gate['if'], "github.ref == 'refs/heads/main' && !inputs.dry-run")
        self.assertEqual(publish['if'], gate['if'])
        self.assertEqual(set(publish['needs']), {'version', 'build', 'verify-ci'})
        verify = step(build, 'Verify')
        wait = step(gate, 'Require CI to pass on this exact commit')
        self.assertNotIn('if', verify)
        self.assertNotIn('if', wait)
        for prerequisite in (build, gate, verify, wait):
            self.assertNotIn('continue-on-error', prerequisite)
        self.assertEqual(verify['env'], dict(VERIFY='${{ inputs.verify }}', CI_WORKFLOW='${{ inputs.ci-workflow }}',
                                             DRY_RUN='${{ inputs.dry-run }}'))
        def execute(script, env):
            return subprocess.run(['bash', '-euo', 'pipefail', '-c', script], env=env,
                                  capture_output=True, text=True, timeout=5)

        with tempfile.TemporaryDirectory() as directory:
            poll = Path(directory, 'node')
            poll.write_text('#!/bin/sh\nexit "$POLL_EXIT"\n')
            poll.chmod(0o755)
            cases = product((False, True), ('', ' \t', 'ci.yml'), ('', ' \n', 'exit 0', 'exit 19'), (0, 23))
            for dry, workflow, inline, external in cases:
                with self.subTest(dry=dry, workflow=workflow, inline=inline, external=external):
                    env = dict(PATH=f'{directory}:/usr/bin:/bin', VERIFY=inline, CI_WORKFLOW=workflow,
                               DRY_RUN=str(dry).lower(), POLL_EXIT=str(external),
                               RELEASE_TOOLS=directory, CI_WAIT_MINUTES='1')
                    result = execute(verify['run'], env)
                    missing = not dry and not workflow.strip() and not inline.strip()
                    if missing:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn('Set ci-workflow or verify', result.stderr)
                    else:
                        self.assertEqual(result.returncode, 19 if inline == 'exit 19' else 0)
                    if not dry:
                        result = execute(wait['run'], env)
                        self.assertEqual(result.returncode, external if workflow.strip() else 0)
                        if not workflow.strip():
                            self.assertIn('inline verification', result.stdout)


class PackStepTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        git = ['git', '-C', str(self.root), '-c', 'user.name=Test', '-c', 'user.email=test@example.com']
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        (self.root / 'package.json').write_text('{"version":"1.2.3"}\n')
        subprocess.run([*git, 'add', '.'], check=True)
        subprocess.run([*git, 'commit', '-qm', 'source'], check=True)
        self.script = step(STAGE['jobs']['build'], 'Pack the production candidate')['run']

    def pack(self, command):
        env = dict(os.environ, RUNNER_TEMP=str(self.root / 'temp'), PACK=command)
        return subprocess.run(['bash', '-c', self.script], cwd=self.root, env=env, capture_output=True, text=True)

    def test_pack_runs_for_the_production_candidate_only(self):
        result = self.pack('echo "$RELEASE_CHANNEL[$RELEASE_SUFFIX]" > "$PACK_DESTINATION/seen"')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / 'temp/pack/staging').exists())
        self.assertEqual((self.root / 'temp/pack/production/seen').read_text(), 'production[]\n')

    def test_a_pack_that_leaves_tracked_changes_fails(self):
        result = self.pack('echo changed > package.json')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('changed tracked files', result.stderr)

    def test_packing_requires_a_clean_checkout(self):
        (self.root / 'package.json').write_text('{"version":"9.9.9"}\n')
        self.assertNotEqual(self.pack('true').returncode, 0)


@unittest.skipUnless(shutil.which('cargo'), 'cargo is not installed')
class CrateStepTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.git = ['git', '-C', str(self.root), '-c', 'user.name=Test', '-c', 'user.email=test@example.com']
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        (self.root / 'src').mkdir()
        (self.root / 'src/lib.rs').write_text('pub fn adapter() {}\n')
        (self.root / 'Cargo.toml').write_text('[package]\nname = "adapter"\nversion = "0.4.0"\nedition = "2021"\npublish = false\n')
        (self.root / '.gitignore').write_text('/target\n')
        subprocess.run(['cargo', 'generate-lockfile', '--offline', '--quiet'], cwd=self.root, check=True)
        subprocess.run([*self.git, 'add', '.'], check=True)
        subprocess.run([*self.git, 'commit', '-qm', 'source'], check=True)
        self.script = step(STAGE['jobs']['build'], 'Package the Rust crates')['run']

    def package(self, crates):
        env = dict(os.environ, RUNNER_TEMP=str(self.root / 'temp'), CRATES=crates, CARGO_NET_OFFLINE='true')
        return subprocess.run(['bash', '-c', self.script], cwd=self.root, env=env, capture_output=True, text=True)

    def test_each_crate_is_packaged_from_the_checked_out_commit(self):
        result = self.package('adapter')
        self.assertEqual(result.returncode, 0, result.stderr)
        head = subprocess.run([*self.git, 'rev-parse', 'HEAD'], check=True, capture_output=True, text=True).stdout.strip()
        with tarfile.open(self.root / 'temp/pack/crates/adapter-0.4.0.crate') as crate:
            names = crate.getnames()
            vcs = crate.extractfile('adapter-0.4.0/.cargo_vcs_info.json').read().decode()
        self.assertIn(head, vcs)
        self.assertNotIn('adapter-0.4.0/Cargo.lock', names)

    def test_uncommitted_changes_and_invalid_names_fail(self):
        self.assertNotEqual(self.package('--allow-dirty').returncode, 0)
        (self.root / 'src/lib.rs').write_text('pub fn changed() {}\n')
        result = self.package('adapter')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('uncommitted', result.stderr)


if __name__ == '__main__':
    unittest.main()
