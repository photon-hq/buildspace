import unittest
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]


class PackageConsumersWorkflowTests(unittest.TestCase):
    def test_an_organization_ruleset_can_require_it_without_blocking_merges(self):
        workflow = yaml.load((ROOT / '.github/workflows/package-consumers.yml').read_text(), Loader=yaml.BaseLoader)
        self.assertLessEqual({'pull_request', 'merge_group', 'workflow_call'}, set(workflow['on']))
        steps = workflow['jobs']['consumers']['steps']
        # A failing step would fail a required check and block every PR of the ruleset's repositories.
        self.assertEqual([step.get('continue-on-error') for step in steps], ['true'] * len(steps))
        self.assertEqual(steps[-1]['if'], "steps.consumers.outcome == 'success'")


if __name__ == '__main__':
    unittest.main()
