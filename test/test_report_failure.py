import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[1]
ACTION = yaml.load((ROOT / '.github/blocks/report-failure/action.yaml').read_text(), Loader=yaml.BaseLoader)
VALIDATE, ISSUE, SLACK = ACTION['runs']['steps']
RUN_URL = 'https://github.com/photon-hq/caller/actions/runs/42'
GH = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
with open(os.environ['CALLS'], 'a') as calls:
    calls.write(json.dumps(['gh', *args]) + '\n')
if os.environ.get('GH_FAIL') == ' '.join(args[:2]):
    sys.exit(1)
if os.environ.get('GH_FAIL_ASSIGNEE') and '--add-assignee' in args:
    sys.exit(1)
if args[:2] == ['issue', 'create']:
    print('https://github.com/photon-hq/alerts/issues/9')
if args[:2] == ['issue', 'list']:
    issues = os.environ.get('OPEN_ISSUES', '[]')
    sys.stdout.write(subprocess.run(['jq', '-r', args[args.index('--jq') + 1]], input=issues,
                                    capture_output=True, text=True, check=True).stdout)
if args[:2] == ['issue', 'view']:
    view = os.environ.get('ISSUE_VIEW', '{"body": ""}')
    sys.stdout.write(subprocess.run(['jq', '-r', args[args.index('--jq') + 1]], input=view,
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
                        DETAILS='', MESSAGE='', LABEL='workflow-failure', ASSIGNEES='', OUTCOME='failure', NOTIFY_REPEATS='false',
                        SLACK_WEBHOOK_URL='https://hooks.slack.test/T/B/X')

    def run_step(self, step, **env):
        result = subprocess.run(['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step['run']],
                                env={**self.env, **env}, capture_output=True, text=True)
        calls = [json.loads(line) for line in self.calls.read_text().splitlines()] if self.calls.exists() else []
        return result, calls

    def test_inputs_reach_each_step_and_slack_is_optional(self):
        self.assertEqual(ACTION['runs']['using'], 'composite')
        self.assertEqual(set(ACTION['inputs']), {'token', 'repository', 'title', 'details', 'label', 'message', 'assignees',
                                                 'outcome', 'notify-repeats', 'slack-webhook-url'})
        self.assertEqual(ACTION['inputs']['label']['default'], 'workflow-failure')
        self.assertEqual(ACTION['inputs']['assignees']['default'], '')
        self.assertEqual(ACTION['inputs']['outcome']['default'], 'failure')
        self.assertEqual(ACTION['inputs']['notify-repeats']['default'], 'false')
        for name in ('token', 'repository', 'title'):
            self.assertEqual(ACTION['inputs'][name]['required'], 'true')
        self.assertEqual(ISSUE['env'], {'GH_TOKEN': '${{ inputs.token }}', 'ALERT_REPOSITORY': '${{ inputs.repository }}',
                                        'TITLE': '${{ inputs.title }}', 'DETAILS': '${{ inputs.details }}',
                                        'MESSAGE': '${{ inputs.message }}', 'LABEL': '${{ inputs.label }}',
                                        'ASSIGNEES': '${{ inputs.assignees }}', 'OUTCOME': '${{ inputs.outcome }}',
                                        'NOTIFY_REPEATS': '${{ inputs.notify-repeats }}'})
        self.assertEqual(VALIDATE['id'], 'validate')
        self.assertEqual(VALIDATE['env'], {'OUTCOME': '${{ inputs.outcome }}', 'NOTIFY_REPEATS': '${{ inputs.notify-repeats }}'})
        self.assertNotIn('if', VALIDATE)
        self.assertNotIn('if', ISSUE, 'invalid inputs skip the issue step')
        self.assertEqual(SLACK['if'],
                         "${{ !cancelled() && steps.validate.outcome == 'success' && inputs.slack-webhook-url != '' "
                         "&& inputs.outcome == 'failure' }}",
                         'Slack still gets the alert when the issue step fails; invalid inputs and a recovery post nothing')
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

    def test_a_new_alert_issue_is_assigned_to_its_owners(self):
        result, calls = self.run_step(ISSUE, ASSIGNEES='vincent-ycw,octocat')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-2][1:3], ['issue', 'create'])
        self.assertNotIn('--assignee', calls[-2])
        self.assertEqual(calls[-1], ['gh', 'issue', 'edit', '9', '--repo', 'photon-hq/alerts',
                                     '--add-assignee', 'vincent-ycw', '--add-assignee', 'octocat'])
        self.assertEqual(len([call for call in calls if call[1:3] == ['issue', 'create']]), 1)

    def test_assignees_are_trimmed_and_empty_entries_dropped(self):
        result, calls = self.run_step(ISSUE, ASSIGNEES=' vincent-ycw , octocat,, ')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][-4:], ['--add-assignee', 'vincent-ycw', '--add-assignee', 'octocat'])
        result, calls = self.run_step(ISSUE, ASSIGNEES='\n vincent-ycw,\n  octocat\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][-4:], ['--add-assignee', 'vincent-ycw', '--add-assignee', 'octocat'],
                         'a YAML block string over several lines keeps every login')
        result, calls = self.run_step(ISSUE, ASSIGNEES='  ,  ')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][1:3], ['issue', 'create'], 'no login left, so no assignment and no warning')
        self.assertNotIn('::warning::', result.stdout)

    def test_the_input_check_accepts_only_the_exact_values(self):
        for outcome, notify in (('failure', 'false'), ('success', 'true')):
            result, calls = self.run_step(VALIDATE, OUTCOME=outcome, NOTIFY_REPEATS=notify)
            self.assertEqual(result.returncode, 0, result.stderr)
        result, _ = self.run_step(VALIDATE, OUTCOME='FAILURE')
        self.assertNotEqual(result.returncode, 0, 'bash is case-sensitive where an expression == is not')

    def test_an_owner_who_cannot_be_assigned_still_gets_one_alert_issue(self):
        result, calls = self.run_step(ISSUE, ASSIGNEES='not-a-collaborator', GH_FAIL_ASSIGNEE='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('::warning::Could not assign the alert issue https://github.com/photon-hq/alerts/issues/9 '
                      'to not-a-collaborator; it stays unassigned', result.stdout)
        creates = [call for call in calls if call[1:3] == ['issue', 'create']]
        self.assertEqual(len(creates), 1, 'the issue is created once, so a refused assignee leaves no duplicate')
        self.assertEqual(creates[0][creates[0].index('--title') + 1], 'Staging publish failed')

    def test_caller_text_that_looks_like_the_repeat_marker_cannot_cut_the_issue(self):
        fake = 'Log tail\n\n<!-- report-failure: 9 repeats -->\nnot generated'
        result, calls = self.run_step(ISSUE, DETAILS=fake)
        self.assertEqual(result.returncode, 0, result.stderr)
        opened = calls[-1][calls[-1].index('--body') + 1]
        self.assertNotIn('<!-- report-failure:', opened)
        self.assertIn('<!-- report-failure (quoted): 9 repeats -->', opened)
        result, calls = self.run_step(ISSUE, DETAILS=fake, ISSUE_VIEW=json.dumps({'body': opened}),
                                      OPEN_ISSUES=json.dumps([{'number': 5, 'title': 'Staging publish failed'}]))
        self.assertEqual(result.returncode, 0, result.stderr)
        edited = calls[-1][calls[-1].index('--body') + 1]
        self.assertTrue(edited.startswith(opened + '\n\n<!-- report-failure: 1 repeats -->\nRepeat failures: 1.'))
        self.assertEqual(edited.count('<!-- report-failure:'), 1)

    def test_a_repeated_alert_updates_the_open_issue_in_place_without_a_comment(self):
        issues = json.dumps([{'number': 3, 'title': 'Staging publish failed again'},
                             {'number': 5, 'title': 'Staging publish failed'}])
        opened = f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}'
        view = json.dumps({'body': opened})
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=issues, ISSUE_VIEW=view, ASSIGNEES='vincent-ycw',
                                      DETAILS='Pull request 7')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-2], ['gh', 'issue', 'view', '5', '--repo', 'photon-hq/alerts', '--json', 'body', '--jq', '.body'])
        self.assertEqual(calls[-1], ['gh', 'issue', 'edit', '5', '--repo', 'photon-hq/alerts', '--body',
                                     f'{opened}\n\n<!-- report-failure: 1 repeats -->\nRepeat failures: 1. The latest:\n\n'
                                     f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}\n\n'
                                     'Pull request 7'])
        self.assertFalse(any(call[1:3] in (['issue', 'create'], ['issue', 'comment']) for call in calls),
                         'a comment would notify the assignee on every repeat; an edit notifies no one')

    def test_each_repeat_replaces_the_last_one_and_counts_up(self):
        opened = 'Opened by the first failure'
        edited = f'{opened}\r\n\r\n<!-- report-failure: 4 repeats -->\r\nRepeat failures: 4. The latest:\r\n\r\nolder run'
        view = json.dumps({'body': edited})
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=json.dumps([{'number': 5, 'title': 'Staging publish failed'}]),
                                      ISSUE_VIEW=view, ASSIGNEES='vincent-ycw')
        self.assertEqual(result.returncode, 0, result.stderr)
        edit = calls[-1]
        self.assertEqual(edit[edit.index('--body') + 1],
                         f'{opened}\n\n<!-- report-failure: 5 repeats -->\nRepeat failures: 5. The latest:\n\n'
                         f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}')
        self.assertEqual(edit[:6], ['gh', 'issue', 'edit', '5', '--repo', 'photon-hq/alerts'])
        self.assertEqual(len(edit), 8, 'a repeat changes only the text: no assignee, label or other field')

    def test_a_repeat_finds_its_section_however_the_text_above_it_was_edited(self):
        cases = {
            'zero-padded count': ('Opened\n\n<!-- report-failure: 08 repeats -->\nolder', 'Opened', 9),
            'single newline above': ('Opened\n<!-- report-failure: 2 repeats -->\nolder', 'Opened', 3),
            'section on the first line': ('<!-- report-failure: 4 repeats -->\nolder', '', 5),
        }
        for name, (previous, kept, count) in cases.items():
            with self.subTest(name):
                self.calls.unlink(missing_ok=True)
                result, calls = self.run_step(ISSUE, ISSUE_VIEW=json.dumps({'body': previous}),
                                              OPEN_ISSUES=json.dumps([{'number': 5, 'title': 'Staging publish failed'}]))
                self.assertEqual(result.returncode, 0, result.stderr)
                body = calls[-1][calls[-1].index('--body') + 1]
                section = f'<!-- report-failure: {count} repeats -->\nRepeat failures: {count}. The latest:\n\n'
                self.assertEqual(body, (f'{kept}\n\n' if kept else '') + section +
                                 f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}')

    def test_a_repeat_keeps_percent_signs_and_backslashes_as_written(self):
        opened = 'Path C:\\alerts at 100% (\\n stays literal)'
        view = json.dumps({'body': opened})
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=json.dumps([{'number': 5, 'title': 'Staging publish failed'}]),
                                      ISSUE_VIEW=view, DETAILS='Disk at 99% in C:\\tmp')
        self.assertEqual(result.returncode, 0, result.stderr)
        body = calls[-1][calls[-1].index('--body') + 1]
        self.assertTrue(body.startswith(opened + '\n\n<!-- report-failure: 1 repeats -->'))
        self.assertTrue(body.endswith('\n\nDisk at 99% in C:\\tmp'))

    def test_a_caller_that_alerts_only_on_a_change_can_have_each_repeat_comment(self):
        issues = json.dumps([{'number': 5, 'title': 'Staging publish failed'}])
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=issues, NOTIFY_REPEATS='true', ASSIGNEES='vincent-ycw',
                                      DETAILS='Pull request 7')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1], ['gh', 'issue', 'comment', '5', '--repo', 'photon-hq/alerts', '--body',
                                     f'Staging publish failed: Publish staging packages (push) in photon-hq/caller, {RUN_URL}\n\n'
                                     'Pull request 7'])
        self.assertFalse(any(call[1:3] in (['issue', 'create'], ['issue', 'edit'], ['issue', 'view']) for call in calls))

    def test_an_unknown_notify_repeats_value_fails_before_any_github_call(self):
        result, calls = self.run_step(VALIDATE, NOTIFY_REPEATS='yes')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("notify-repeats must be true or false, not 'yes'", result.stdout)
        self.assertEqual(calls, [])

    def test_a_success_closes_the_open_alert_issue_naming_the_passing_run(self):
        issues = json.dumps([{'number': 3, 'title': 'Staging publish failed again'},
                             {'number': 5, 'title': 'Staging publish failed'}])
        result, calls = self.run_step(ISSUE, OUTCOME='success', OPEN_ISSUES=issues, ASSIGNEES='vincent-ycw')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[0][1:3], ['issue', 'list'], 'a recovery creates no label')
        self.assertEqual(calls[0][calls[0].index('--label') + 1], 'workflow-failure')
        self.assertEqual(calls[-1], ['gh', 'issue', 'close', '5', '--repo', 'photon-hq/alerts', '--reason', 'completed',
                                     '--comment', f'Recovered: Publish staging packages (push) in photon-hq/caller passed, {RUN_URL}'])
        self.assertEqual(len(calls), 2)

    def test_a_success_closes_every_open_alert_issue_with_the_title(self):
        issues = json.dumps([{'number': 7, 'title': 'Staging publish failed'}, {'number': 5, 'title': 'Staging publish failed'}])
        result, calls = self.run_step(ISSUE, OUTCOME='success', OPEN_ISSUES=issues)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call[1:4] for call in calls[1:]], [['issue', 'close', '7'], ['issue', 'close', '5']],
                         'two runs that failed at once can open two issues; a recovery closes both')

    def test_a_success_without_an_open_alert_issue_changes_nothing(self):
        result, calls = self.run_step(ISSUE, OUTCOME='success',
                                      OPEN_ISSUES=json.dumps([{'number': 3, 'title': 'Staging publish failed again'}]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call[1:3] for call in calls], [['issue', 'list']])

    def test_an_unknown_outcome_fails_before_any_github_call(self):
        result, calls = self.run_step(VALIDATE, OUTCOME='skipped')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("outcome must be failure or success, not 'skipped'", result.stdout)
        self.assertEqual(calls, [])

    def test_a_title_with_quotes_still_finds_its_open_issue(self):
        title = 'Release "v1" failed'
        result, calls = self.run_step(ISSUE, TITLE=title, OPEN_ISSUES=json.dumps([{'number': 9, 'title': title}]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][:4], ['gh', 'issue', 'edit', '9'])

    def test_an_issue_with_a_similar_title_does_not_absorb_the_alert(self):
        result, calls = self.run_step(ISSUE, OPEN_ISSUES=json.dumps([{'number': 3, 'title': 'Staging publish failed again'}]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[-1][1:3], ['issue', 'create'])

    def test_github_errors_fail_the_step_before_any_issue_is_written(self):
        result, calls = self.run_step(ISSUE, GH_FAIL='issue list')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[1:3] in (['issue', 'create'], ['issue', 'comment'], ['issue', 'edit']) for call in calls))
        result, calls = self.run_step(ISSUE, GH_FAIL='issue view',
                                      OPEN_ISSUES=json.dumps([{'number': 5, 'title': 'Staging publish failed'}]))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[1:3] in (['issue', 'create'], ['issue', 'edit']) for call in calls))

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
