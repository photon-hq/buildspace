"""Exercise the PR image publisher's shell boundaries without AWS credentials."""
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


class PrPublisherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.env = dict(os.environ, PATH=f'{self.root}:{os.environ["PATH"]}',
                        RUNNER_TEMP=str(self.root), GITHUB_OUTPUT=str(self.root / 'output'),
                        IMAGE='worker', PR_NUMBER='47', HEAD_SHA=SHA,
                        IMAGE_TAG='dev-pr47-9c1e2a7', TEST_AWS='existing')
        stub = self.root / 'aws'
        stub.write_text('''#!/bin/sh
case "$TEST_AWS" in
  existing) printf '%s\\n' '{"imageDetails":[{"imageDigest":"DIGEST"}]}' ;;
  *) echo "$TEST_AWS" >&2; exit 254 ;;
esac
'''.replace('DIGEST', DIGEST))
        stub.chmod(0o755)

    def run_step(self, step_id, **env):
        step = next(s for s in STEPS if s.get('id') == step_id)
        return subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', step['run']],
                              env={**self.env, **env}, capture_output=True, text=True)

    def output(self):
        path = self.root / 'output'
        return path.read_text() if path.exists() else ''

    def test_runs_only_for_same_repository_pull_requests_by_people(self):
        condition = ' '.join(JOB['if'].split())
        self.assertIn("github.event_name == 'pull_request'", condition)
        self.assertIn('github.event.pull_request.head.repo.full_name == github.repository', condition)
        self.assertIn("github.event.pull_request.user.type != 'Bot'", condition)

    def test_tag_names_the_pr_and_its_head_commit(self):
        result = self.run_step('identity')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output(), 'tag=dev-pr47-9c1e2a7\n')
        for env in [{'PR_NUMBER': ''}, {'PR_NUMBER': '0'}, {'PR_NUMBER': '4 7'}, {'HEAD_SHA': 'main'},
                    {'HEAD_SHA': SHA.upper()}]:
            (self.root / 'output').unlink(missing_ok=True)
            self.assertNotEqual(self.run_step('identity', **env).returncode, 0, env)

    def test_existing_tag_is_reused(self):
        result = self.run_step('reuse')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output(), f'digest={DIGEST}\n')

    def test_missing_tag_builds_and_registry_errors_fail(self):
        result = self.run_step('reuse', TEST_AWS='An error occurred (ImageNotFoundException)')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output(), '')
        self.assertNotEqual(self.run_step('reuse', TEST_AWS='AccessDeniedException').returncode, 0)

    def test_head_commit_is_checked_out_and_stamped_last(self):
        checkout = next(s for s in STEPS if s.get('uses', '').startswith('actions/checkout@'))
        self.assertEqual(checkout['with']['ref'], '${{ github.event.pull_request.head.sha }}')
        build = next(s for s in STEPS if s.get('id') == 'build')
        args = build['with']['build-args'].strip().splitlines()
        self.assertEqual(args[-1].strip(), 'GIT_SHA=${{ github.event.pull_request.head.sha }}')


if __name__ == '__main__':
    unittest.main()
