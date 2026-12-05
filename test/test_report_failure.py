import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[1]
ACTION = yaml.load((ROOT / '.github/blocks/report-failure/action.yaml').read_text(), Loader=yaml.BaseLoader)
ISSUE, SLACK = ACTION['runs']['steps']
RUN_URL = 'https://github.com/photon-hq/caller/actions/runs/42'
GH = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
with open(os.environ['CALLS'], 'a') as calls:
    calls.write(json.dumps(['gh', *args]) + '\n')
if os.environ.get('GH_FAIL') == ' '.join(args[:2]):
    sys.exit(1)
if args[:2] == ['issue', 'list']:
    issues = os.environ.get('OPEN_ISSUES', '[]')
    sys.stdout.write(subprocess.run(['jq', '-r', args[args.index('--jq') + 1]], input=issues,
                                    capture_output=True, text=True, check=True).stdout)
'''
CURL = r'''#!/usr/bin/env python3
import json, os, sys
with open(os.environ['CALLS'], 'a') as calls:
    calls.write(json.dumps(['curl', *sys.argv[1:], sys.stdin.read()]) + '\n')
sys.exit(int(os.environ.get('CURL_EXIT', '0')))
'''


class ReportFailureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for name, body in (('gh', GH), ('curl', CURL)):
            path = self.root / name
            path.write_text(body)
            path.chmod(0o755)
        self.calls = self.root / 'calls.jsonl'
        self.env = dict(os.environ, PATH=f'{self.root}:{os.environ["PATH"]}', CALLS=str(self.calls),
                        GITHUB_SERVER_URL='https://github.com', GITHUB_REPOSITORY='photon-hq/caller',
                        GITHUB_RUN_ID='42', GITHUB_WORKFLOW='Publish staging packages', GITHUB_EVENT_NAME='push',
                        GH_TOKEN='token', ALERT_REPOSITORY='photon-hq/alerts', TITLE='Staging publish failed',
                        DETAILS='', MESSAGE='', LABEL='workflow-failure', SLACK_WEBHOOK_URL='https://hooks.slack.test/T/B/X')

    def run_step(self, step, **env):
        result = subprocess.run(['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step['run']],
                                env={**self.env, **env}, capture_output=True, text=True)
        calls = [json.loads(line) for line in self.calls.read_text().splitlines()] if self.calls.exists() else []
        return result, calls

    def test_inputs_reach_each_step_and_slack_is_optional(self):
        self.assertEqual(ACTION['runs']['using'], 'composite')
        self.assertEqual(set(ACTION['inputs']), {'token', 'repository', 'title', 'details', 'label', 'message', 'slack-webhook-url'})
        self.assertEqual(ACTION['inputs']['label']['default'], 'workflow-failure')
        for name in ('token', 'repository', 'title'):
            self.assertEqual(ACTION['inputs'][name]['required'], 'true')
        self.assertEqual(ISSUE['env'], {'GH_TOKEN': '${{ inputs.token }}', 'ALERT_REPOSITORY': '${{ inputs.repository }}',
                                        'TITLE': '${{ inputs.title }}', 'DETAILS': '${{ inputs.details }}',
                                        'MESSAGE': '${{ inputs.message }}', 'LABEL': '${{ inputs.label }}'})
        self.assertNotIn('if', ISSUE)
        self.assertEqual(SLACK['if'], "${{ !cancelled() && inputs.slack-webhook-url != '' }}",
                         'Slack still gets the alert when the issue step fails')
        self.assertEqual(SLACK['env'], {'SLACK_WEBHOOK_URL': '${{ inputs.slack-webhook-url }}', 'TITLE': '${{ inputs.title }}',
                                        'DETAILS': '${{ inputs.details }}', 'MESSAGE': '${{ inputs.message }}'})

    def test_first_alert_opens_one_labeled_issue_in_the_alert_repository(self):
        result, calls = self.run_step(ISSUE, DETAILS='Pull request 7')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[0], ['gh', 'label', 'create', 'workflow-failure', '--repo', 'photon-hq/alerts',
                                    '--color', 'B60205', '--force'])
        listing = calls[1]
        self.assertEqual(listing[:5], ['gh', 'issue', 'list', '--repo', 'photon-hq/alerts'])
        self.assertEqual(listing[listing.index('--label') + 1], 'workflow-failure')
        self.assertEqual(listing[listing.index('--state') + 1], 'open')
        self.assertEqual(listing[listing.index('--limit') + 1], '500', 'gh lists 30 issues unless told otherwise')
        self.assertNotIn('--search', listing, 'the search index lags; list by label and match the title exactly')
        create = calls[2]
        self.assertEqual(create[:5], ['gh', 'issue', 'create', '--repo', 'photon-hq/alerts'])
        self.assertEqual(create[create.index('--title') + 1], 'Staging publish failed')
        self.assertEqual(create[create.index('--label') + 1], 'workflow-failure')
        self.assertEqual(create[create.index('--body') + 1],
                         f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}\n\nPull request 7')
        self.assertEqual(len(calls), 3)

    def test_a_custom_label_marks_finds_and_creates_the_issue(self):
        result, calls = self.run_step(ISSUE, LABEL='openapi-sync-failure')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[0][:4], ['gh', 'label', 'create', 'openapi-sync-failure'])
        self.assertEqual(calls[1][calls[1].index('--label') + 1], 'openapi-sync-failure')
        self.assertEqual(calls[2][calls[2].index('--label') + 1], 'openapi-sync-failure')

    def test_a_repeated_alert_comments_on_the_open_issue_with_the_exact_title(self):
        issues = json.dumps([{'number': 3, 'title': 'Staging publish failed again'},
                             {'number': 5, 'title': 'Staging publish failed'}])
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=issues)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1], ['gh', 'issue', 'comment', '5', '--repo', 'photon-hq/alerts', '--body',
                                     f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}'])
        self.assertFalse(any(call[1:3] == ['issue', 'create'] for call in calls))

    def test_a_title_with_quotes_still_finds_its_open_issue(self):
        title = 'Release "v1" failed'
        result, calls = self.run_step(ISSUE, TITLE=title, OPEN_ISSUES=json.dumps([{'number': 9, 'title': title}]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][:4], ['gh', 'issue', 'comment', '9'])

    def test_an_issue_with_a_similar_title_does_not_absorb_the_alert(self):
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=json.dumps([{'number': 3, 'title': 'Staging publish failed again'}]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][1:3], ['issue', 'create'])

    def test_github_errors_fail_the_step_before_any_issue_is_written(self):
        result, calls = self.run_step(ISSUE, GH_FAIL='issue list')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[1:3] in (['issue', 'create'], ['issue', 'comment']) for call in calls))

    def test_slack_receives_the_title_run_and_details_as_json(self):
        result, calls = self.run_step(SLACK, DETAILS='Pull request 7')
        self.assertEqual(result.returncode, 0, result.stderr)
        [curl] = calls
        *argv, stdin = curl
        self.assertEqual(argv[-2:], ['--config', '-'])
        self.assertEqual(stdin, 'url = "https://hooks.slack.test/T/B/X"\n')
        self.assertFalse(any('hooks.slack.test' in arg for arg in argv), 'the webhook URL stays out of the arguments')
        self.assertIn('--fail', curl)
        self.assertEqual(json.loads(curl[curl.index('--data') + 1]),
                         {'text': f'Staging publish failed in photon-hq/caller: {RUN_URL}\nPull request 7'})
        result, calls = self.run_step(SLACK, TITLE='Quote " and $(dollar)')
        self.assertEqual(json.loads(calls[-1][calls[-1].index('--data') + 1])['text'],
                         f'Quote " and $(dollar) in photon-hq/caller: {RUN_URL}')

    def test_a_message_replaces_the_title_line_in_the_issue_and_on_slack(self):
        message = 'Staging sync pull request 420 has been open for 1 h 12 min (limit 1 h)'
        result, calls = self.run_step(ISSUE, MESSAGE=message, DETAILS='Pull request 420')
        self.assertEqual(result.returncode, 0, result.stderr)
        create = calls[-1]
        self.assertEqual(create[create.index('--title') + 1], 'Staging publish failed')
        self.assertEqual(create[create.index('--body') + 1],
                         f'{message}\n\nReported by Publish staging packages (push) in photon-hq/caller: {RUN_URL}\n\nPull request 420')
        result, calls = self.run_step(SLACK, MESSAGE=message)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(calls[-1][calls[-1].index('--data') + 1]), {'text': message})

    def test_a_slack_error_fails_the_step(self):
        result, _ = self.run_step(SLACK, CURL_EXIT='22')
        self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
