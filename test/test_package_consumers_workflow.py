import unittest
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]


class PackageConsumersWorkflowTests(unittest.TestCase):
    def test_an_organization_ruleset_can_require_it_without_blocking_merges(self):
        workflow = yaml.load((ROOT / '.github/workflows/package-consumers.yml').read_text(), Loader=yaml.BaseLoader)
        self.assertLessEqual({'pull_request', 'merge_group', 'workflow_call'}, set(workflow['on']))
        job = workflow['jobs']['consumers']
        # A skipped job is not documented to pass a ruleset: the job always runs and its steps decide.
        self.assertNotIn('if', job)
        self.assertIn("github.event_name == 'pull_request'", job['env']['READ'])
        # A cancelled run fails the required workflow, and other runs of the PR may share the group.
        self.assertEqual(job['concurrency']['queue'], 'max')
        self.assertNotIn('cancel-in-progress', job['concurrency'])
        steps = job['steps']
        # A failing step, or one hanging until the job times out, would block every PR of the ruleset's repositories.
        self.assertEqual([step.get('continue-on-error') for step in steps], ['true'] * len(steps))
        self.assertLess(sum(int(step['timeout-minutes']) for step in steps), int(job['timeout-minutes']))
        self.assertEqual([step['if'] for step in steps[:-1]], ["env.READ == 'true'"] * (len(steps) - 1))
        self.assertEqual(steps[-1]['if'], "steps.consumers.outcome == 'success'")


if __name__ == '__main__':
    unittest.main()
