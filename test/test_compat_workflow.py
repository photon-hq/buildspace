import json
import re
import unittest
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = yaml.load((ROOT / '.github/workflows/compat.yml').read_text(), Loader=yaml.BaseLoader)
PINNED = re.compile(r'^[\w.-]+/[\w./-]+@[0-9a-f]{40}$')


class CompatWorkflowTests(unittest.TestCase):
    def test_a_ruleset_and_release_preflight_can_both_run_it(self):
        self.assertLessEqual({'pull_request', 'merge_group', 'workflow_call'}, set(WORKFLOW['on']))
        call = WORKFLOW['on']['workflow_call']
        self.assertEqual(set(call['inputs']), {'target', 'ref', 'app', 'mode'})
        self.assertEqual(call['secrets']['BUF_TOKEN']['required'], 'false')
        self.assertEqual(call['inputs']['target']['default'], 'staging')
        self.assertEqual(call['inputs']['mode']['default'], 'check')
        for secret in ['COMPAT_APP_PRIVATE_KEY', 'COMPAT_PACKAGES_READ_TOKEN', 'BUF_TOKEN']:
            self.assertEqual(call['secrets'][secret]['required'], 'false')
        self.assertEqual(call['outputs']['blocking']['value'], '${{ jobs.report.outputs.blocking }}')
        self.assertEqual(WORKFLOW['permissions'], {})

    def test_only_a_same_repository_pull_request_or_a_promotion_reads(self):
        read = WORKFLOW['env']['READ']
        for condition in ["""contains(fromJSON('["private", "internal"]'), github.event.repository.visibility)""", "inputs.target == 'production'", "github.event_name == 'pull_request'",
                          'head.repo.full_name == github.repository', "github.actor != 'dependabot[bot]'"]:
            self.assertIn(condition, read)

    def test_plan_never_fails_and_every_step_is_bounded(self):
        job = WORKFLOW['jobs']['plan']
        self.assertEqual(job['if'], "inputs.mode != 'produce'")
        steps = job['steps']
        self.assertEqual([step.get('continue-on-error') for step in steps], ['true'] * len(steps))
        self.assertLess(sum(int(step['timeout-minutes']) for step in steps), int(job['timeout-minutes']))
        self.assertEqual(job['outputs']['checks'], "${{ steps.plan.outputs.checks || '[]' }}")

    def test_each_check_is_a_job_of_its_own_and_only_a_required_one_can_fail_the_run(self):
        job = WORKFLOW['jobs']['check']
        self.assertEqual(job['name'], '${{ matrix.check.title }}')
        self.assertEqual(job['strategy']['matrix']['check'], '${{ fromJSON(needs.plan.outputs.checks) }}')
        self.assertEqual(job['strategy']['fail-fast'], 'false')
        self.assertEqual(job['continue-on-error'], '${{ !matrix.check.required }}')
        # fromJSON('[]') is no matrix at all; a collecting job (Usage, Config boot) that skipped or broke does not stop it.
        self.assertEqual(job['needs'], ['plan', 'usage', 'config-boot'])
        self.assertEqual(job['if'], "${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.checks != '[]' }}")
        collect = next(step for step in job['steps'] if step.get('with', {}).get('pattern') == 'compat-collect-*')
        self.assertEqual(collect['with']['path'], '${{ runner.temp }}/compat/collect')
        self.assertLess(sum(int(step['timeout-minutes']) for step in job['steps']), int(job['timeout-minutes']))
        run = next(step for step in job['steps'] if step.get('name') == 'Run the check')
        self.assertIn('check "$CHECK"', run['run'])
        self.assertNotIn('continue-on-error', run)

    def test_config_boot_runs_only_for_the_config_check_and_never_fails_the_run(self):
        job = WORKFLOW['jobs']['config-boot']
        self.assertEqual(job['needs'], 'plan')
        # Only when the config check listed something to boot.
        self.assertEqual(job['if'], "needs.plan.outputs.config-boots != '0'")
        self.assertEqual(WORKFLOW['jobs']['plan']['outputs']['config-boots'], "${{ steps.plan.outputs.config-boots || '0' }}")
        # The packages token that reads every repository builds only commits that already run.
        build = next(step for step in job['steps'] if step.get('name') == 'Build and boot')
        self.assertEqual(build['env']['NPM_TOKEN'], "${{ github.repository == 'photon-hq/application-manifest' && secrets.COMPAT_PACKAGES_READ_TOKEN || github.token }}")
        self.assertEqual(job['continue-on-error'], 'true')
        self.assertEqual(job['permissions'], {'contents': 'read', 'packages': 'read'})
        self.assertLess(sum(int(step['timeout-minutes']) for step in job['steps']), int(job['timeout-minutes']))
        token = next(step for step in job['steps'] if step.get('id') == 'token')
        self.assertEqual(token['if'], "github.repository == 'photon-hq/application-manifest'")
        upload = job['steps'][-1]
        self.assertEqual((upload['with']['name'], upload['with']['path']), ('compat-collect-config-boot', '${{ runner.temp }}/compat/collect'))

    def test_report_always_runs_and_fails_only_on_a_blocking_result(self):
        job = WORKFLOW['jobs']['report']
        self.assertEqual(job['needs'], ['plan', 'check'])
        self.assertEqual(job['if'], "always() && inputs.mode != 'produce'")
        self.assertEqual(job['permissions'], {'contents': 'read', 'pull-requests': 'write'})
        self.assertEqual(job['concurrency']['queue'], 'max')
        self.assertNotIn('cancel-in-progress', job['concurrency'])
        steps = job['steps']
        self.assertEqual(steps[-1]['if'], "env.READ == 'true'")
        self.assertEqual(steps[-1]['env']['BLOCKING'], '${{ steps.report.outputs.blocking }}')
        # An unfinished report blocks a promotion.
        self.assertEqual(steps[-1]['env']['CHECK_RESULT'], '${{ needs.check.result }}')
        self.assertEqual(steps[-1]['env']['REPORT_OUTCOME'], '${{ steps.report.outcome }}')
        self.assertIn('[[ "$BLOCKING" == true || "$CHECK_RESULT" == failure ]]', steps[-1]['run'])
        self.assertIn('[[ "$TARGET" == production && ( -z "$BLOCKING" || "$REPORT_OUTCOME" != success ) ]]', steps[-1]['run'])
        self.assertEqual(job['outputs']['blocking'], "${{ steps.verdict.outputs.blocking || 'false' }}")
        for step in steps[1:-1]:
            self.assertEqual(step.get('continue-on-error'), 'true', step.get('name') or step.get('uses'))

    def test_usage_lists_the_candidates_calls_without_running_its_code(self):
        job = WORKFLOW['jobs']['usage']
        self.assertEqual(job['continue-on-error'], 'true')
        self.assertEqual(job['permissions'], {'contents': 'read', 'packages': 'read', 'id-token': 'write'})
        self.assertIn('"id":"call-allowlist"', job['if'])
        run = next(step for step in job['steps'] if step.get('name') == 'List what the commit calls')
        self.assertIn('usage.mjs" checkout', run['run'])
        self.assertLess(sum(int(step['timeout-minutes']) for step in job['steps']), int(job['timeout-minutes']))

    def test_checks_read_the_cache_and_only_produce_writes_it(self):
        for name, job in WORKFLOW['jobs'].items():
            self.assertEqual(job['permissions'].get('id-token') == 'write', name in {'usage', 'check', 'produce'}, name)
            roles = [step['with']['role-to-assume'] for step in job['steps'] if step.get('uses', '').startswith('aws-actions/')]
            expected = ['${{ vars.COMPAT_CACHE_WRITE_ROLE_ARN }}'] if name == 'produce' else ['${{ vars.COMPAT_CACHE_READ_ROLE_ARN }}'] if name in {'usage', 'check'} else []
            self.assertEqual(roles, expected, name)
        produce = WORKFLOW['jobs']['produce']
        self.assertEqual(produce['if'], "inputs.mode == 'produce'")
        self.assertIn('compat.mjs" produce', produce['steps'][-1]['run'])

    def test_no_job_runs_the_pull_requests_code_or_holds_more_than_it_needs(self):
        for name, job in WORKFLOW['jobs'].items():
            granted = {key for key, value in job['permissions'].items() if value == 'write'}
            self.assertLessEqual(granted, {'report': {'pull-requests'}, 'usage': {'id-token'}, 'check': {'id-token'}, 'produce': {'id-token'}}.get(name, set()), name)
            for step in job['steps']:
                if 'uses' in step:
                    self.assertRegex(step['uses'], PINNED)
                if step.get('uses', '').startswith('actions/checkout@'):
                    self.assertEqual(step['with']['persist-credentials'], 'false')
                # Tools come from this workflow's own commit, never from the checkout.
                self.assertNotIn('./', step.get('run', '').replace('"$RUNNER_TEMP/buildspace/', ''))
                if step.get('uses', '').startswith('actions/create-github-app-token@'):
                    # Config boot only fetches sources.
                    self.assertEqual({key: value for key, value in step['with'].items() if key.startswith('permission-')},
                                     {'permission-contents': 'read'} if name == 'config-boot' else {'permission-contents': 'read', 'permission-deployments': 'read'})
        self.assertNotIn('pull_request_target', WORKFLOW['on'])

    def test_the_payload_gate_comes_from_application_manifest_main_and_never_fails_the_job(self):
        steps = WORKFLOW['jobs']['check']['steps']
        fetch = next(step for step in steps if step.get('name') == 'Fetch the payload gate from application-manifest')
        self.assertEqual(fetch['if'], "matrix.check.id == 'aerial-payload'")
        self.assertEqual(fetch['continue-on-error'], 'true')
        self.assertIn('https://github.com/photon-hq/application-manifest main', fetch['run'])
        self.assertIn('--ignore-scripts', fetch['run'])
        self.assertIn('PAYLOAD_GATE_DIR=', fetch['run'])
        # After the token it reads with, before the check that imports it.
        names = [step.get('id') or step.get('name') for step in steps]
        self.assertLess(names.index('token'), names.index(fetch['name']))
        self.assertLess(names.index(fetch['name']), names.index('Run the check'))

    def test_the_schema_lists_the_checks_the_registry_has(self):
        schema = json.loads((ROOT / '.github/compat/compat.schema.json').read_text())
        index = (ROOT / '.github/compat/checks/index.mjs').read_text()
        for check in schema['properties']['exemptions']['items']['properties']['check']['enum']:
            self.assertTrue((ROOT / f'.github/compat/checks/{check}.mjs').exists(), check)
            self.assertIn(f'./{check}.mjs', index)


if __name__ == '__main__':
    unittest.main()
