"""Exercise the real restart shell script against an isolated hc command boundary."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class CoordinatorRestart(unittest.TestCase):
    def run_restart(self, fail_link=False):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        folder = Path(temp.name)
        hc = folder / "hc"
        hc.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
with open(os.environ['CALLS'], 'a') as f: f.write(json.dumps(args) + '\\n')
if args[0] == 'get':
    print(json.dumps({'address':'told', 'cwd':'/tmp', 'labels':{
        'herdr.role':'coordinator', 'herdr.coordinator.space':'test-space',
        'herdr.chat':'other/pane', 'where':'Test / Coordinator'}}))
elif args[0] == 'ls': print('{"terminals":[]}')
elif args[0] == 'run': print('{"address":"tnew"}')
elif args[0] == 'label' and args[1] == 'told' and os.environ.get('FAIL_LINK'): sys.exit(1)
''')
        hc.chmod(0o755)
        calls = folder / "calls"
        env = dict(os.environ, PATH=str(folder) + os.pathsep + os.environ['PATH'],
                   CALLS=str(calls), HERDR_APP_HOME=str(folder / 'app'), HERDR_RESTART_RESUME='1')
        if fail_link:
            env['FAIL_LINK'] = '1'
        result = subprocess.run(['bash', str(ROOT / 'mods/coordinator/restart.sh'),
                                 'told', '["claude","--resume","test-session"]'],
                                env=env, capture_output=True, text=True, timeout=15)
        return result, [json.loads(line) for line in calls.read_text().splitlines()]

    def test_chat_restart_keeps_a_direct_handoff_and_visible_name(self):
        result, calls = self.run_restart()
        self.assertEqual(result.returncode, 0, result.stderr)
        link = ['label', 'told', 'herdr.chat.replaced-by=tnew']
        self.assertIn(link, calls)
        self.assertLess(calls.index(link), calls.index(['kill', 'told']))
        self.assertIn(['keep', 'told'], calls)
        self.assertNotIn(['rm', 'told'], calls)
        self.assertNotIn(['ls', '--json', '--label', 'herdr.coordinator='], calls)
        run = next(c for c in calls if c[0] == 'run')
        self.assertIn('where=Test / Coordinator', run)
        self.assertIn('herdr.coordinator.space=test-space', run)
        self.assertNotIn('herdr.chat.slot=', ' '.join(run))
        self.assertEqual(result.stdout.strip(), 'tnew')

    def test_failed_link_leaves_old_agent_running_and_removes_new_agent(self):
        result, calls = self.run_restart(fail_link=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(['kill', 'told'], calls)
        self.assertNotIn(['rm', 'told'], calls)
        self.assertIn(['kill', 'tnew'], calls)
        self.assertIn(['rm', 'tnew'], calls)
