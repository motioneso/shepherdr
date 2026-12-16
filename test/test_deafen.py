"""Queue durability and the PTY framing boundary; no live terminals."""
import json
import os
from pathlib import Path
import sys
import tempfile
import time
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

    def test_asleep_holds_automatic_messages_and_wakes_on_direct_typing(self):
        with d.record(self.t) as state:
            state['asleep'] = True
        read, write = os.pipe()
        guard = Guard(self.t, write)
        guard.output.bracketed = True
        guard.asleep = True
        woke = []
        guard.trigger_wake = lambda: woke.append(True)

        # Broadcast, hc send, worker news are held while asleep
        self.assertIsNone(guard.paste(b'<hc broadcast from="person"/>hello all'))
        self.assertIsNone(guard.paste(b'<hc from="t2">ping from other coord</hc>'))
        self.assertIsNone(guard.paste(b'<herdr-news task="RG-1" event="ready">ready</herdr-news>'))
        with d.record(self.t) as state:
            self.assertEqual(len(state['queue']), 3)
            self.assertTrue(state['asleep'])

        # Direct typing passes through immediately and triggers wake
        direct = guard.paste(b'Hey Ranger, wake up')
        self.assertEqual(direct, START + b'Hey Ranger, wake up' + END)
        self.assertEqual(woke, [True])

        # Release for wake delivers one digest and clears asleep
        release = {'token': '<herdr-deafen-release token="wake1"/>', 'action': 'wake', 'event': threading.Event()}
        guard.release = release
        self.assertIsNone(guard.paste(release['token'].encode()))
        body = os.read(read, 8192)
        self.assertIn(b'3 messages held while asleep, oldest first.', body)
        self.assertIn(b'hello all', body)
        self.assertIn(b'ping from other coord', body)
        self.assertIn(b'ready</herdr-news>', body)
        with d.record(self.t) as state:
            self.assertFalse(state.get('asleep'))
            self.assertEqual(state['queue'], [])
            self.assertGreater(state.get('woke_at', 0), 0)
        guard.stop(); os.close(read); os.close(write)

    def test_cli_hold_lets_a_person_message_through_while_asleep(self):
        with d.record(self.t) as state:
            state['asleep'] = True
        held, _, reason = d.hold_incoming(self.t, 'Re: GENE-1 - yes')
        self.assertFalse(held)
        self.assertIsNone(reason)
        held, _, reason = d.hold_incoming(self.t, '<hc broadcast from="person"/>hi')
        self.assertTrue(held)
        self.assertEqual(reason, 'asleep')
        with d.record(self.t) as state:
            state['deafened'] = True
        held, _, reason = d.hold_incoming(self.t, 'Re: GENE-1 - yes')
        self.assertTrue(held)
        self.assertEqual(reason, 'deafened')

    def test_urgent_escape_bypasses_asleep_but_respects_manual_deafen(self):
        self.assertTrue(d.is_urgent('<hc from="t2"><hc urgent/> disk full</hc>'))
        self.assertTrue(d.is_urgent('<hc broadcast from="person" to="all coordinators" urgent="1"/>\nDisk full'))
        self.assertFalse(d.is_urgent('<hc from="t2">not urgent</hc>'))

        with d.record(self.t) as state:
            state['asleep'] = True
        read, write = os.pipe()
        guard = Guard(self.t, write)
        guard.output.bracketed = True
        guard.asleep = True
        woke = []
        guard.trigger_wake = lambda: woke.append(True)

        # Urgent send passes through while asleep and triggers wake
        urgent = b'<hc from="t2"><hc urgent/> disk is 99% full</hc>'
        self.assertEqual(guard.paste(urgent), START + urgent + END)
        self.assertEqual(woke, [True])

        # Manual deafen still holds even urgent messages
        with d.record(self.t) as state:
            state['deafened'] = True
        self.assertIsNone(guard.paste(urgent))
        with d.record(self.t) as state:
            self.assertEqual(len(state['queue']), 1)

        # Wake while manually deafened clears asleep without releasing manual deafen queue
        release = {'token': '<herdr-deafen-release token="wake2"/>', 'action': 'wake', 'event': threading.Event()}
        guard.release = release
        self.assertIsNone(guard.paste(release['token'].encode()))
        with d.record(self.t) as state:
            self.assertTrue(state['deafened'])
            self.assertFalse(state.get('asleep'))
            self.assertEqual(len(state['queue']), 1)
        guard.stop(); os.close(read); os.close(write)

    def test_asleep_receipt_names_coordinator(self):
        self.receipt.stop()
        sent = []
        t = {'address': 't2rg', 'labels': {'where': 'Ranger / Ranger Coordinator'}}
        with patch.object(d, 'send_plain', side_effect=lambda dst, txt: sent.append((dst, txt))):
            d.receipt(t, '<hc from="t2zw">hello</hc>', reason='asleep')
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][0], 't2zw')
        self.assertIn('held: the Ranger coordinator (t2rg) is asleep', sent[0][1])
        self.assertIn('<hc urgent/>', sent[0][1])
        self.receipt.start()

    def test_sender_extracts_herdr_assistant_and_force_bypasses_only_asleep(self):
        self.assertEqual(d.sender('<herdr-assistant from="t2zw" machine="host">hi</herdr-assistant>'), 't2zw')
        self.assertEqual(d.sender('<herdr-assistant from="abl10/t9x">hi</herdr-assistant>'), 'abl10/t9x')
        with d.record(self.t) as state:
            state['asleep'] = True
        held, _, reason = d.hold_with_reason(self.t, 'disk full', sync=False, force=True)
        self.assertFalse(held)
        self.assertIsNone(reason)
        with d.record(self.t) as state:
            state['deafened'] = True
        held, _, reason = d.hold_with_reason(self.t, 'disk full', sync=False, force=True)
        self.assertTrue(held)
        self.assertEqual(reason, 'deafened')


class QuestionCard(unittest.TestCase):
    """Agent messages wait while a question card is open; the person's typing and urgent ones do not."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name)
        self.patches = [patch.object(d, 'ROOT', self.home / 'deafen'), patch.object(d, 'APP_HOME', self.home / 'app'),
                        patch.object(d, 'mirror'), patch.object(d, 'receipt')]
        self.mocks = [p.start() for p in self.patches]
        self.t = {'address': 't7', 'labels': {'herdr.chat.slot': 'coord-card'}}
        self.read, self.write = os.pipe()
        self.guard = Guard(self.t, self.write); self.guard.output.bracketed = True

    def tearDown(self):
        self.guard.stop(); os.close(self.read); os.close(self.write)
        for p in self.patches: p.stop()
        self.temp.cleanup()

    def card(self, on=True, age=0):
        req = self.home / 'app/data/chat-asks/req'; req.mkdir(parents=True, exist_ok=True)
        f = req / 't7.1.99.json'
        if on:
            f.write_text('{}'); os.utime(f, (time.time() - age,) * 2)
        else:
            f.unlink()

    def queue(self):
        with d.record(self.t) as state: return list(state['queue'])

    def test_card_open_sees_only_this_terminals_fresh_request(self):
        self.assertFalse(d.card_open(self.t))
        self.card(); self.assertTrue(d.card_open(self.t))
        self.assertFalse(d.card_open({'address': 't8'}))
        self.card(False); self.card(age=32 * 60); self.assertFalse(d.card_open(self.t))

    def test_agent_message_is_held_while_card_open_and_person_passes(self):
        self.card()
        self.assertIsNone(self.guard.paste(b'<hc from="t3">report</hc>'))
        self.assertEqual([x['text'] for x in self.queue()], ['<hc from="t3">report</hc>'])
        self.assertEqual(self.queue()[0]['why'], 'asking')
        self.assertTrue(self.guard.asking_held)
        self.mocks[3].assert_called()  # the sender is told it is held
        self.assertEqual(self.mocks[3].call_args.kwargs['reason'], 'asking')
        typed = self.guard.paste(b'my own words')
        self.assertEqual(typed, START + b'my own words' + END)

    def test_urgent_message_gets_through_a_card(self):
        self.card()
        body = b'<hc from="t3"><hc urgent/> now</hc>'
        self.assertEqual(self.guard.paste(body), START + body + END)
        self.assertEqual(self.queue(), [])

    def test_no_card_no_hold(self):
        body = b'<hc from="t3">report</hc>'
        self.assertEqual(self.guard.paste(body), START + body + END)

    def test_held_messages_are_delivered_in_order_once_the_card_closes(self):
        self.card()
        self.guard.paste(b'<hc from="t3">first</hc>'); self.guard.paste(b'<hc from="t4">second</hc>')
        self.card(False)
        self.guard.terminal_blocked = lambda: False
        sent = []
        self.guard._run_release = lambda action: (sent.append(action), self.guard.paste(self.guard.release['token'].encode()))[1]
        # the real release is exercised below; here the watcher only has to ask for it
        self.guard.stopped.clear()
        threading.Thread(target=self.guard.watch_card, daemon=True).start()
        for _ in range(40):
            if sent: break
            time.sleep(.1)
        self.guard.stopped.set()
        self.assertEqual(sent[:1], ['asking'])

    def test_release_delivers_one_digest_oldest_first_and_keeps_other_holds(self):
        self.card()
        self.guard.paste(b'<hc from="t3">first</hc>'); self.guard.paste(b'<hc from="t4">second</hc>')
        with d.record(self.t) as state:
            state['queue'].insert(0, {'at': 1, 'text': 'asleep-held'})
        self.card(False)
        release = {'token': '<herdr-deafen-release token="a1"/>', 'action': 'asking', 'event': threading.Event()}
        self.guard.release = release
        self.assertIsNone(self.guard.paste(release['token'].encode()))
        body = os.read(self.read, 8192)
        self.assertIn(b'2 messages held while a question card was open, oldest first.', body)
        self.assertLess(body.index(b'first'), body.index(b'second'))
        self.assertNotIn(b'asleep-held', body)
        self.assertEqual([x['text'] for x in self.queue()], ['asleep-held'])
        self.assertFalse(self.guard.asking_held)

    def test_release_leaves_messages_to_deafen_when_it_is_on(self):
        self.card(); self.guard.paste(b'<hc from="t3">first</hc>')
        with d.record(self.t) as state: state['deafened'] = True
        release = {'token': '<herdr-deafen-release token="a2"/>', 'action': 'asking', 'event': threading.Event()}
        self.guard.release = release
        self.guard.paste(release['token'].encode())
        os.set_blocking(self.read, False)
        with self.assertRaises(BlockingIOError): os.read(self.read, 10)
        self.assertEqual([x.get('why') for x in self.queue()], [None])

    def test_cli_send_holds_while_card_open_and_force_passes(self):
        self.card()
        held, count, reason = d.hold_with_reason(self.t, '<hc from="t3">x</hc>', asking=d.card_open(self.t))
        self.assertEqual((held, reason), (True, 'asking'))
        held, _, _ = d.hold_with_reason(self.t, '<hc from="t3">y</hc>', force=True, asking=True)
        self.assertFalse(held)

    def test_message_held_by_the_cli_send_is_delivered_when_the_card_closes(self):
        self.card()
        d.hold_with_reason(self.t, '<hc from="t3">from the CLI</hc>', asking=d.card_open(self.t))
        self.guard.terminal_blocked = lambda: False
        sent = []
        self.guard._run_release = lambda action: sent.append(action)
        threading.Thread(target=self.guard.watch_card, daemon=True).start()
        time.sleep(1.2); self.assertEqual(sent, [])  # card still open
        self.card(False)
        for _ in range(40):
            if sent: break
            time.sleep(.1)
        self.assertEqual(sent, ['asking'])

    def test_release_waits_when_another_card_opened_on_the_way(self):
        self.card(); self.guard.paste(b'<hc from="t3">first</hc>')
        release = {'token': '<herdr-deafen-release token="a3"/>', 'action': 'asking', 'event': threading.Event()}
        self.guard.release = release
        self.guard.paste(release['token'].encode())  # card still open
        os.set_blocking(self.read, False)
        with self.assertRaises(BlockingIOError): os.read(self.read, 10)
        self.assertEqual([x.get('why') for x in self.queue()], ['asking'])
