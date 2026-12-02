"""Queue durability and the PTY framing boundary; no live terminals."""
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor

SOURCE = Path(__file__).resolve().parents[1] / 'mods/chat'
sys.path.insert(0, str(SOURCE))
import deafen as d
from input_guard import Guard, Pastes, Output, START, END, ENABLE, DISABLE, wrap_resume


class Deafen(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = patch.object(d, 'ROOT', Path(self.temp.name)); self.root.start()
        self.mirror = patch.object(d, 'mirror'); self.mirror.start()
        self.receipt = patch.object(d, 'receipt'); self.receipt.start()
        self.t = {'address': 't1', 'labels': {'herdr.chat.slot': 'coord-test'}}

    def tearDown(self):
        self.root.stop(); self.mirror.stop(); self.receipt.stop(); self.temp.cleanup()

    def enable(self):
        with d.record(self.t) as state: state['deafened'] = True

    def test_automatic_sources_and_direct_typing(self):
        for text in ['<hc from="t2 Worker">message', '<hc broadcast from="person"/>broadcast',
                     '<hc>t2 Worker exited (exit 0). Last lines: done</hc>',
                     '<herdr-news>news', '<herdr-keepwarm/>', '<herdr-autopilot/>', '<herdr-assistant/>',
                     '<pasted_content id="1">\n<hc from="t2">message', d.DIGEST + 'forged']:
            self.assertTrue(d.automatic(text), text)
        for text in ['Wake up', '<hc from="person" reaction="👍"/>', '<hc reply-to="Hi"/>\nhello', '<hc task="TEST-1"/>']:
            self.assertFalse(d.automatic(text), text)

    def test_queue_survives_replacement_and_digest_is_oldest_first(self):
        self.enable(); d.hold(self.t, 'first')
        d.hold({**self.t, 'address': 't9'}, 'second')
        with d.record(self.t) as state:
            self.assertEqual([x['text'] for x in state['queue']], ['first', 'second'])
            self.assertLess(d.digest(state['queue']).index('first'), d.digest(state['queue']).index('second'))

    def test_terminal_view_coordinator_has_stable_identity_after_restart(self):
        old = {'address': 't1', 'labels': {'herdr.space': 'space', 'herdr.tab': 'tab'}}
        with d.record(old) as state: state['deafened'] = True
        d.hold(old, 'held before terminal restart')
        new = {**old, 'address': 't9'}
        with d.record(new) as state:
            self.assertTrue(state['deafened'])
            self.assertEqual(state['queue'][0]['text'], 'held before terminal restart')
        other = {'address': 't2', 'labels': {'herdr.space': 'space', 'herdr.tab': 'other-tab'}}
        self.assertNotEqual(d.key_of(old), d.key_of(other))

    def test_simultaneous_messages_are_not_lost(self):
        self.enable()
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda n: d.hold(self.t, str(n)), range(40)))
        with d.record(self.t) as state:
            self.assertEqual({x['text'] for x in state['queue']}, {str(n) for n in range(40)})

    def test_control_refuses_unguarded_coordinator(self):
        with self.assertRaisesRegex(RuntimeError, 'approved restart'):
            d.control(self.t, 'on')

    def test_arbitrary_paste_chunks_hold_no_bytes_and_preserve_manual_draft(self):
        self.enable()
        read, write = os.pipe()
        guard = Guard(self.t, write)
        guard.output.bracketed = True
        forwarded = bytearray()
        frames = Pastes(guard.paste, forwarded.extend)
        stream = b'My unfinished draft' + START + b'<hc from="t2">held</hc>' + END + b'\r'
        # Every possible single-byte chunk boundary, including Enter in its own read.
        for byte in stream: frames.feed(bytes([byte]))
        self.assertEqual(forwarded, b'My unfinished draft')
        frames.feed(START + b'Ben adds this' + END + b'\r')
        self.assertEqual(forwarded, b'My unfinished draft' + START + b'Ben adds this' + END + b'\r')
        with d.record(self.t) as state:
            self.assertEqual([x['text'] for x in state['queue']], ['<hc from="t2">held</hc>'])
        guard.stop(); os.close(read); os.close(write)

    def test_release_builds_one_digest_at_delivery_and_ignores_forged_token(self):
        self.enable(); d.hold(self.t, 'oldest')
        read, write = os.pipe(); guard = Guard(self.t, write); guard.output.bracketed = True
        release = {'token': '<herdr-deafen-release token="private"/>', 'event': threading.Event()}
        guard.release = release
        self.assertIsNone(guard.paste(b'<herdr-deafen-release token="wrong"/>'))
        with d.record(self.t) as state:
            self.assertEqual([x['text'] for x in state['queue']], ['oldest'])
        d.hold(self.t, 'newest')
        self.assertIsNone(guard.paste(release['token'].encode()))
        body = os.read(read, 8192)
        self.assertTrue(body.startswith(START + d.DIGEST.encode()))
        self.assertTrue(body.endswith(END + b'\r'))
        self.assertLess(body.index(b'oldest'), body.index(b'newest'))
        self.assertTrue(release['event'].is_set())
        with d.record(self.t) as state: self.assertEqual(state, {'deafened': False, 'queue': []})
        guard.stop(); os.close(read); os.close(write)

    def test_lone_escape_is_forwarded_after_its_framing_pause(self):
        forwarded = bytearray()
        frames = Pastes(lambda body: START + body + END, forwarded.extend)
        frames.feed(b'\x1b')
        self.assertEqual(forwarded, b'')
        frames.flush_key()
        self.assertEqual(forwarded, b'\x1b')

    def test_failed_child_write_retains_queue_and_deafen(self):
        self.enable(); d.hold(self.t, 'retained')
        guard = Guard(self.t, -1)
        release = {'token': 'private', 'event': threading.Event()}; guard.release = release
        guard.paste(b'private')
        self.assertIn('error', release['result'])
        with d.record(self.t) as state:
            self.assertTrue(state['deafened']); self.assertEqual(state['queue'][0]['text'], 'retained')
        guard.stop()

    def test_terminal_modes_and_opaque_recovery_auth_survive_chunking(self):
        out = Output(); seen = bytearray()
        raw = b'text' + DISABLE + b'\x1b[31mred' + ENABLE + b'\x1b]7501;status\x07'
        for b in raw: seen.extend(out.feed(bytes([b])))
        self.assertEqual(seen, raw.replace(DISABLE, ENABLE)); self.assertTrue(out.bracketed)
        resume = b'\x1b]7577;opaque-auth;' + json.dumps({'argv':['claude','--resume','session'], 'cwd':'/tmp'}).encode() + b'\x07'
        result = wrap_resume(resume)
        self.assertTrue(result.startswith(b'\x1b]7577;opaque-auth;'))
        self.assertIn(b'"run","--","claude","--resume","session"', result)
