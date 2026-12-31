"""The permissions a caller must grant the TypeScript release workflows.

GitHub validates the permissions every nested job requests before it evaluates
any `if`, so one job asking for more than the caller grants stops the whole
caller workflow from starting, even when that job would have been skipped.
"""

import unittest
from pathlib import Path

import yaml

WORKFLOWS = Path(__file__).parents[1] / ".github" / "workflows"
LEVELS = {"none": 0, "read": 1, "write": 2}
# What README.md tells every caller to grant. `id-token: write` and
# `packages: write` are only for callers that turn those features on.
GRANTED = {"contents": "write", "pull-requests": "read"}


class TypeScriptReleasePermissionsTest(unittest.TestCase):
    def test_no_job_requests_more_than_the_documented_grant(self):
        for name in ("typescript-service-release.yaml", "typescript-monorepo-release.yaml"):
            jobs = yaml.safe_load((WORKFLOWS / name).read_text())["jobs"]
            for job, definition in jobs.items():
                for scope, level in (definition.get("permissions") or {}).items():
                    with self.subTest(workflow=name, job=job, scope=scope):
                        self.assertLessEqual(LEVELS[level], LEVELS[GRANTED.get(scope, "none")])


if __name__ == "__main__":
    unittest.main()
