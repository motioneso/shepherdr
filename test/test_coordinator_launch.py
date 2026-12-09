"""Coordinator launch options are re-read across fresh starts and resumed restarts."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / 'mods/chat'
sys.path.insert(0, str(SOURCE))
import coordinator_launch as launch
import input_guard


class Launch(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / 'settings.json'
        self.state = self.root / 'bot'
        self.state.mkdir()
        self.terminal = {'labels': {'herdr.coordinator.space': 'cad'}}
        self.opts = {'env': {'TELEGRAM_STATE_DIR': str(self.state)},
                     'claude_args': ['--channels', launch.TELEGRAM],
                     'claude_settings': {'enabledPlugins': {'telegram@claude-plugins-official': True}}}
        self.save()

    def save(self):
        self.path.write_text(json.dumps({'spaces': {'cad': {'coordinator_launch': self.opts}}}))

    def test_start_and_rebuilt_restart_keep_bot_plugin_and_conversation(self):
        argv = ['claude', '--settings', '{"fastMode":true}', '--resume', 'conversation']
        for _ in range(2):
            argv, env = launch.prepare(argv, self.terminal, self.path, {})
            self.assertEqual(env['TELEGRAM_STATE_DIR'], str(self.state))
            self.assertEqual(argv.count('--channels'), 1)
            self.assertEqual(argv[argv.index('--channels') + 1], launch.TELEGRAM)
            self.assertEqual(argv[argv.index('--resume') + 1], 'conversation')
            settings = json.loads(argv[argv.index('--settings') + 1])
            self.assertTrue(settings['fastMode'])
            self.assertTrue(settings['enabledPlugins']['telegram@claude-plugins-official'])
            # argvFor rebuilds its own settings on each restart.
            argv[argv.index('--settings') + 1] = '{"fastMode":true}'

    def test_unconfigured_coordinator_is_unchanged(self):
        argv, env = ['claude', '--resume', 'conversation'], {'EXISTING': 'yes'}
        self.assertEqual(launch.prepare(argv, {'labels': {'herdr.space': 'other'}}, self.path, env), (argv, env))
        self.assertEqual(launch.prepare(argv, {}, self.root / 'missing', env), (argv, env))

    def test_terminal_view_and_chat_view_use_same_space(self):
        a = launch.prepare(['claude'], self.terminal, self.path, {})
        b = launch.prepare(['claude'], {'labels': {'herdr.space': 'cad'}}, self.path, {})
        self.assertEqual(a, b)

    def test_settings_are_read_again_and_tilde_expands(self):
        self.opts['env']['TELEGRAM_STATE_DIR'] = '~/.claude/channels/separate'
        self.save()
        _, env = launch.prepare(['claude'], self.terminal, self.path, {})
        self.assertEqual(env['TELEGRAM_STATE_DIR'], str(Path.home() / '.claude/channels/separate'))

    def test_telegram_fails_closed_even_with_inherited_environment(self):
        for state in [None, '', str(Path.home() / '.claude/channels/telegram'), 'relative']:
            self.opts['env'] = {} if state is None else {'TELEGRAM_STATE_DIR': state}
            self.save()
            with self.assertRaisesRegex(RuntimeError, 'isolated'):
                launch.prepare(['claude'], self.terminal, self.path, {'TELEGRAM_STATE_DIR': str(self.state)})
        with self.assertRaisesRegex(RuntimeError, 'isolated'):
            launch.prepare(['claude', '--channels', launch.TELEGRAM], {}, self.path, {})

    def test_bad_settings_and_dangling_channels_refuse_start(self):
        self.path.write_text('{')
        with self.assertRaisesRegex(RuntimeError, 'Cannot read'):
            launch.prepare(['claude'], self.terminal, self.path, {})
        self.opts['claude_args'] = ['--channels']
        self.save()
        with self.assertRaisesRegex(RuntimeError, 'requires a value'):
            launch.prepare(['claude'], self.terminal, self.path, {})
        self.opts['claude_args'] = ['--settings', '{}']
        self.save()
        with self.assertRaisesRegex(RuntimeError, 'claude_settings'):
            launch.prepare(['claude'], self.terminal, self.path, {})

    def test_guard_applies_launch_before_exec(self):
        argv, env = ['claude', '--resume', 'conversation'], {'SAMPLE': 'value'}
        with patch.dict(os.environ, {}, clear=True), patch.object(input_guard.launch, 'prepare', return_value=(argv, env)) as prepare, patch.object(input_guard.launch, 'poll_lock') as lock, patch.object(os, 'execvpe', side_effect=SystemExit) as execute:
            with self.assertRaises(SystemExit): input_guard.run(['claude'])
            prepare.assert_called_once_with(['claude'], {})
            lock.assert_called_once_with(argv, env)
            execute.assert_called_once_with('claude', argv, env)

    def test_poll_lock_survives_exec_and_serializes_same_bot(self):
        argv, env = launch.prepare(['claude'], self.terminal, self.path, {})
        fd = launch.poll_lock(argv, env)
        self.addCleanup(os.close, fd)
        self.assertTrue(os.get_inheritable(fd))
        # Another process cannot take the bot's lock until the old CLI exits.
        code = 'import fcntl,os,sys; f=os.open(sys.argv[1],os.O_RDWR); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)'
        result = subprocess.run([sys.executable, '-c', code, str(self.state / '.coordinator-poll.lock')], capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        fcntl.flock(fd, fcntl.LOCK_UN)
        result = subprocess.run([sys.executable, '-c', code, str(self.state / '.coordinator-poll.lock')], capture_output=True)
        self.assertEqual(result.returncode, 0)
