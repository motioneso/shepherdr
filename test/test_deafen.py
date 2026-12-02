"""Delivery gate: persistence, classification, concurrent senders and failed digest."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor

SOURCE = Path(__file__).resolve().parents[1] / 'mods/chat/deafen.py'
spec = importlib.util.spec_from_file_location('deafen', SOURCE)
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)


class Deafen(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = patch.object(d, 'ROOT', Path(self.temp.name)); self.root.start()
        self.mirror = patch.object(d, 'mirror'); self.mirror.start()
        self.t = {'address': 't1', 'labels': {'herdr.chat.slot': 'coord-test', 'herdr.deafen.hook': '1'}}

    def tearDown(self):
        self.root.stop(); self.mirror.stop(); self.temp.cleanup()

    def test_all_automatic_sources_and_direct_typing(self):
        for text in ['<hc from="t2 Worker">message', '<hc broadcast from="person"/>broadcast',
                     '<herdr-news>news', '<herdr-keepwarm/>', '<herdr-autopilot/>', '<herdr-assistant/>',
                     '<pasted_content id="1">\n<hc from="t2">message']:
            self.assertTrue(d.automatic(text), text)
        for text in ['Wake up', '<hc from="person" reaction="👍"/>', '<hc reply-to="Hi"/>\nhello',
                     '<hc task="TEST-1"/>', d.DIGEST + '\n<hc from="t2">message']:
            self.assertFalse(d.automatic(text), text)

    def test_queue_survives_replacement_and_digest_is_oldest_first(self):
        d.toggle(self.t, True)
        d.hold(self.t, 'first')
        replaced = {**self.t, 'address': 't9'}
        d.hold(replaced, 'second')
        with patch.object(d, 'send_plain') as send:
            d.toggle(replaced, False)
            send.assert_called_once()
            addr, digest = send.call_args.args
            self.assertEqual(addr, 't9')
            self.assertLess(digest.index('first'), digest.index('second'))
        with d.record(self.t) as state:
            self.assertEqual(state, {'deafened': False, 'queue': []})

    def test_failed_digest_keeps_queue_and_deafen(self):
        d.toggle(self.t, True); d.hold(self.t, 'retained')
        with patch.object(d, 'send_plain', side_effect=RuntimeError('blocked')):
            with self.assertRaises(RuntimeError): d.toggle(self.t, False)
        with d.record(self.t) as state:
            self.assertTrue(state['deafened'])
            self.assertEqual(state['queue'][0]['text'], 'retained')

    def test_simultaneous_messages_are_not_lost(self):
        d.toggle(self.t, True)
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda n: d.hold(self.t, str(n)), range(40)))
        with d.record(self.t) as state:
            self.assertEqual({x['text'] for x in state['queue']}, {str(n) for n in range(40)})

    def test_refuses_to_deafen_without_an_active_hook(self):
        with self.assertRaisesRegex(RuntimeError, 'hook is not active'):
            d.toggle({'address': 't1', 'labels': {}}, True)
