"""Claude's PermissionRequest hook (mods/chat/ask-hook.sh) on a throwaway app home: a question is filed for its card
and returns at once, its keeper holds the card and sends the answer to the agent as a message; a permission waits
only while a chat shows the agent."""

import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# ASK_HOOK: another copy to check (an older one, to see these fail)
HOOK = os.environ.get("ASK_HOOK") or os.path.join(ROOT, "mods", "chat", "ask-hook.sh")
QUESTION = {"tool_name": "AskUserQuestion", "tool_input": {"questions": [
    {"question": "Which fruit?", "header": "Fruit", "multiSelect": False,
     "options": [{"label": "Apple (Recommended)", "description": "Crunchy"}, {"label": "Pear", "description": "Soft"}]}]}}
PERMISSION = {"tool_name": "Bash", "tool_input": {"command": "ls"}}


class AskHook(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="shep-hook-")
        self.asks = os.path.join(self.home, "data", "chat-asks")
        # hc as the hook reads it: the agent is live and blocked on its prompt
        self.bin = os.path.join(self.home, "bin")
        os.makedirs(self.bin)
        with open(os.path.join(self.bin, "hc"), "w") as f:
            # `hc connect` takes the message (kept in sent.log), or refuses it when the agent has stopped
            f.write('#!/bin/sh\nif [ "$1" = connect ]; then cat > "$HERDR_APP_HOME/in.tmp"; '
                    # terminal.send refuses while the agent sits on a prompt (the real hc says "<t> is blocked (permission)")
                    'if [ -e "$HERDR_APP_HOME/blocked" ]; then echo \'{"id":2,"error":{"message":"t99 is blocked (permission)"}}\'; exit 0; fi; '
                    'cat "$HERDR_APP_HOME/in.tmp" >> "$HERDR_APP_HOME/sent.log"; '
                    '[ -e "$HERDR_APP_HOME/stopped" ] && echo \'{"id":2,"error":{"message":"No such terminal"}}\' '
                    '|| echo \'{"id":2,"result":{}}\'; exit 0; fi\n'
                    # `hc get`: the terminal closed (as the real hc says it), or its agent exited, or live and blocked
                    'if [ -e "$HERDR_APP_HOME/closed" ]; then echo \'{"error":{"kind":"not_found","message":"no terminal"}}\'; exit 3; fi; '
                    'if [ -e "$HERDR_APP_HOME/killed" ]; then echo \'{"state":"finished","reason":"killed","signal":1}\'; exit 0; fi; '
                    'if [ -e "$HERDR_APP_HOME/finished" ]; then echo \'{"state":"finished","reason":"exited","exit_code":0}\'; exit 0; fi; '
                    'if [ -e "$HERDR_APP_HOME/server-stop" ]; then echo \'{"state":"finished","reason":"server_stop"}\'; exit 0; fi; '
                    'if [ -e "$HERDR_APP_HOME/hub-down" ]; then echo \'{"error":{"kind":"unavailable","message":"no hub"}}\'; exit 1; fi; '
                    'echo \'{"state":"live","status":{"state":"blocked"}}\'\n')
        os.chmod(os.path.join(self.bin, "hc"), 0o755)
        self.env = {**os.environ, "HERDR_APP_HOME": self.home, "HC_TERMINAL_ID": "t99",
                    "PATH": f"{self.bin}:{os.environ['PATH']}", "ASK_DELIVER_RETRY": "0.2",
                    # the keeper looks at its terminal every 3 loops (0.9 s), not every 10 s
                    "ASK_KEEP_EVERY": "3"}

    def tearDown(self):
        d = os.path.join(self.asks, "req")
        for n in os.listdir(d) if os.path.isdir(d) else []:
            try:
                os.kill(int(n[:-5].split(".")[-1]), 15)
            except (ValueError, OSError):
                pass
        time.sleep(0.2)
        shutil.rmtree(self.home, ignore_errors=True)

    def start(self, req):
        p = subprocess.Popen(["sh", HOOK], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=self.env, text=True)
        p.stdin.write(json.dumps(req))
        p.stdin.close()
        return p

    def finish(self, p):
        p.wait(timeout=5)
        return p.stdout.read()

    def filed(self, p, wait=5):
        d = os.path.join(self.asks, "req")
        end = time.time() + wait
        while time.time() < end and p.poll() is None:
            names = [n for n in os.listdir(d)] if os.path.isdir(d) else []
            if names:
                return names[0][:-5]
            time.sleep(0.05)
        return None

    def ask(self, req=QUESTION):
        p = self.start(req)
        out = self.finish(p)
        names = os.listdir(os.path.join(self.asks, "req"))
        return out, (names[0][:-5] if names else None)

    def sent(self, wait=5):
        f = os.path.join(self.home, "sent.log")
        end = time.time() + wait
        while time.time() < end:
            if os.path.exists(f) and os.path.getsize(f):
                time.sleep(0.2)
                return open(f).read()
            time.sleep(0.05)
        return ""

    def answer(self, rid, text):
        with open(os.path.join(self.asks, "ans", f"{rid}.json"), "w") as f:
            f.write(text)

    def decision(self, behavior, **kw):
        return json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                                  "decision": {"behavior": behavior, **kw}}})

    def test_question_returns_at_once_and_its_card_stays_up(self):
        out, rid = self.ask()
        d = json.loads(out)["hookSpecificOutput"]["decision"]
        self.assertEqual(d["behavior"], "deny")
        self.assertIn("Your question \"Fruit\" is on Ben's card", d["message"])
        self.assertIn("Carry on with other work", d["message"])
        self.assertTrue(rid and rid.startswith("t99."))
        # the hook is over, the keeper is not: the card is still filed and its pid (the id's last part) runs
        time.sleep(1)
        self.assertTrue(os.path.exists(os.path.join(self.asks, "req", f"{rid}.json")))
        os.kill(int(rid.split(".")[-1]), 0)

    def test_answer_reaches_the_agent_as_a_message_naming_the_question(self):
        _, rid = self.ask()
        self.answer(rid, self.decision("allow", updatedInput={**QUESTION["tool_input"], "answers": {"Which fruit?": "Pear"}}))
        text = self.sent()
        self.assertIn("Ben answered your question \\\"Fruit\\\"", text)
        self.assertIn("- Which fruit?: Pear", text)
        self.assertIn('"terminal": "t99"', text)
        self.assertNotIn("from=", text)
        time.sleep(0.5)
        self.assertFalse(os.path.exists(os.path.join(self.asks, "req", f"{rid}.json")))

    def close(self, rid, how):
        """As a card (or a script) closes one: how it ended in end/<id> first, then the answer."""
        with open(os.path.join(self.asks, "end", rid), "w") as f:
            f.write(how + "\n")

    def test_dismissal_reaches_the_agent(self):
        _, rid = self.ask()
        self.close(rid, "Dismissed in its chat")
        self.answer(rid, self.decision("deny", message="The person dismissed this card: it is no longer needed."))
        self.assertIn("Ben dismissed: Fruit", self.sent())

    def test_chat_about_this_tells_the_agent_to_repeat_the_question(self):
        _, rid = self.ask()
        self.answer(rid, self.decision("deny", message="The person wants to talk about these questions before answering, and the card is now closed."))
        text = self.sent()
        self.assertIn("Ben wants to talk over your question \\\"Fruit\\\"", text)
        self.assertIn("each option and any command he needs to see", text)
        self.assertIn("ask on a card again", text)
        self.assertIn('<herdr-card line=\\"Left to talk over: Fruit\\">', text)
        self.assertNotIn("His message follows", text)
        self.assertNotIn("don't ask it again", text)

    def test_a_card_closed_by_an_agent_or_script_does_not_say_ben(self):
        _, rid = self.ask()
        self.close(rid, "Replaced by the Phone test card")
        self.answer(rid, self.decision("deny", message="The person dismissed this card: it is no longer needed."))
        text = self.sent()
        self.assertIn("Closed: Fruit (Replaced by the Phone test card)", text)
        self.assertNotIn("Ben dismissed", text)

    def test_a_dismissal_with_no_end_note_is_not_the_persons(self):
        _, rid = self.ask()
        self.answer(rid, self.decision("deny", message="The person dismissed this card: it is no longer needed."))
        text = self.sent()
        self.assertIn("Closed: Fruit (no reason given)", text)
        self.assertNotIn("Ben dismissed", text)

    def test_an_empty_answer_from_a_script_says_closed(self):
        _, rid = self.ask()
        self.close(rid, "Superseded by a newer question")
        self.answer(rid, "")
        text = self.sent()
        self.assertIn("Closed: Fruit (Superseded by a newer question)", text)
        self.assertNotIn("Ben closed", text)

    def test_card_survives_agent_turns_and_other_messages(self):
        _, rid = self.ask()
        _, rid2 = self.ask({"tool_name": "AskUserQuestion", "tool_input": {"questions": [{"question": "Which colour should it be?", "options": []}]}})
        time.sleep(1.5)
        names = sorted(os.listdir(os.path.join(self.asks, "req")))
        self.assertEqual(len(names), 2, "each question keeps its own card until answered")

    def test_answer_after_the_agent_stopped_is_kept_on_the_card(self):
        _, rid = self.ask()
        open(os.path.join(self.home, "stopped"), "w").close()
        self.answer(rid, self.decision("allow", updatedInput={**QUESTION["tool_input"], "answers": {"Which fruit?": "Pear"}}))
        end = os.path.join(self.asks, "end", rid)
        for _ in range(100):
            if os.path.exists(end):
                break
            time.sleep(0.1)
        line = open(end).read()
        self.assertTrue(line.startswith("The agent has stopped"), line)
        self.assertIn("Which fruit?: Pear", line)

    def gone_within(self, rid, wait):
        """True once the card's request file is gone and its keeper has exited."""
        end = time.time() + wait
        while time.time() < end:
            if not os.path.exists(os.path.join(self.asks, "req", f"{rid}.json")):
                try:
                    os.kill(int(rid.split(".")[-1]), 0)
                except OSError:
                    return True
            time.sleep(0.1)
        return False

    def test_card_closes_when_its_terminal_closes(self):
        _, rid = self.ask()
        time.sleep(1)
        open(os.path.join(self.home, "closed"), "w").close()
        self.assertTrue(self.gone_within(rid, 8), "a closed terminal's card leaves Needs you")
        with open(os.path.join(self.asks, "end", rid)) as f:
            self.assertEqual(f.read().strip(), "Its terminal closed")
        self.assertFalse(os.path.exists(os.path.join(self.home, "sent.log")), "nothing is sent to a closed terminal")

    def test_card_closes_when_its_tab_closes(self):
        _, rid = self.ask()
        time.sleep(1)
        open(os.path.join(self.home, "killed"), "w").close()
        self.assertTrue(self.gone_within(rid, 8), "a closed tab's card leaves Needs you")

    def test_card_stays_through_a_server_stop(self):
        _, rid = self.ask()
        open(os.path.join(self.home, "server-stop"), "w").close()
        self.assertFalse(self.gone_within(rid, 4), "a server stop may resume the terminal, so the card stays")

    def test_card_stays_while_the_hub_cannot_say(self):
        _, rid = self.ask()
        open(os.path.join(self.home, "hub-down"), "w").close()
        self.assertFalse(self.gone_within(rid, 4), "an hc error other than not_found keeps the card")

    def test_card_stays_when_its_agent_exits_but_the_terminal_is_open(self):
        _, rid = self.ask()
        open(os.path.join(self.home, "finished"), "w").close()
        self.assertFalse(self.gone_within(rid, 4), "an exited agent keeps its card for a day")

    def test_permission_does_nothing_with_no_chat_open(self):
        p = self.start(PERMISSION)
        out = self.finish(p)
        self.assertEqual(out, "")
        d = os.path.join(self.asks, "req")
        self.assertEqual(os.listdir(d) if os.path.isdir(d) else [], [])

    def test_permission_waits_while_a_chat_shows(self):
        os.makedirs(os.path.join(self.asks, "open"))
        open(os.path.join(self.asks, "open", "t99"), "w").close()
        p = self.start(PERMISSION)
        try:
            self.assertIsNotNone(self.filed(p))
        finally:
            p.kill()


    def test_answer_waits_while_the_agent_is_on_a_prompt_then_arrives(self):
        _, rid = self.ask()
        blocked = os.path.join(self.home, "blocked")
        open(blocked, "w").close()
        self.answer(rid, self.decision("allow", updatedInput={**QUESTION["tool_input"], "answers": {"Which fruit?": "Pear"}}))
        # refused (blocked) over and over: not given up as "stopped", the card's line says it is waiting
        time.sleep(2)
        end = os.path.join(self.asks, "end", rid)
        self.assertFalse(os.path.exists(os.path.join(self.home, "sent.log")))
        self.assertTrue(os.path.exists(os.path.join(self.asks, "req", f"{rid}.json")), "the keeper is still holding it")
        self.assertIn("waiting on a prompt", open(end).read())
        os.remove(blocked)
        self.assertIn("- Which fruit?: Pear", self.sent(wait=5))
        time.sleep(0.5)
        self.assertFalse(os.path.exists(end), "the waiting line is gone once it arrived")
        # and the refusals left their reason where it can be read
        self.assertIn("is blocked", open(os.path.join(self.asks, "deliver.log")).read())

    def test_a_failed_delivery_logs_why(self):
        _, rid = self.ask()
        open(os.path.join(self.home, "stopped"), "w").close()
        self.answer(rid, self.decision("allow", updatedInput={**QUESTION["tool_input"], "answers": {"Which fruit?": "Pear"}}))
        log = os.path.join(self.asks, "deliver.log")
        for _ in range(100):
            if os.path.exists(log) and "No such terminal" in open(log).read():
                break
            time.sleep(0.1)
        self.assertIn("No such terminal", open(log).read())

    def test_delivery_finds_hc_when_path_lacks_local_bin(self):
        """An agent started without ~/.local/bin on PATH (like the HA coordinator) still receives card answers."""
        local_bin = os.path.join(self.home, ".local", "bin")
        os.makedirs(local_bin, exist_ok=True)
        shutil.copy2(os.path.join(self.bin, "hc"), os.path.join(local_bin, "hc"))
        # Strip self.bin and ~/.local/bin from PATH: only system dirs remain, so hc exists ONLY at $HOME/.local/bin/hc.
        bare_path = "/usr/bin:/bin"
        env = {**self.env, "HOME": self.home, "PATH": bare_path}
        env.pop("SHEPHERDR_HC", None)
        p = subprocess.Popen(["sh", HOOK], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, text=True)
        p.stdin.write(json.dumps(QUESTION))
        p.stdin.close()
        out = self.finish(p)
        d = json.loads(out)["hookSpecificOutput"]["decision"]
        self.assertIn("Your question \"Fruit\" is on Ben's card", d["message"])
        names = os.listdir(os.path.join(self.asks, "req"))
        self.assertEqual(len(names), 1)
        rid = names[0][:-5]
        self.answer(rid, self.decision("allow", updatedInput={**QUESTION["tool_input"], "answers": {"Which fruit?": "Apple"}}))
        text = self.sent(wait=5)
        self.assertIn("Ben answered your question \\\"Fruit\\\"", text)
        self.assertIn("- Which fruit?: Apple", text)

    def test_deliver_script_falls_back_to_local_bin_without_path(self):
        """deafen.py / ask-deliver.py finds ~/.local/bin/hc even when invoked directly without ask-hook.sh's PATH."""
        local_bin = os.path.join(self.home, ".local", "bin")
        os.makedirs(local_bin, exist_ok=True)
        shutil.copy2(os.path.join(self.bin, "hc"), os.path.join(local_bin, "hc"))
        req_f = os.path.join(self.home, "req.json")
        ans_f = os.path.join(self.home, "ans.json")
        end_f = os.path.join(self.home, "end-direct")
        with open(req_f, "w") as f:
            json.dump(QUESTION, f)
        with open(ans_f, "w") as f:
            f.write(self.decision("allow", updatedInput={**QUESTION["tool_input"], "answers": {"Which fruit?": "Pear"}}))
        env = {**self.env, "HOME": self.home, "PATH": "/usr/bin:/bin"}
        env.pop("SHEPHERDR_HC", None)
        deliver = os.path.join(ROOT, "mods", "chat", "ask-deliver.py")
        r = subprocess.run(["python3", deliver, "send", req_f, ans_f, end_f], env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("- Which fruit?: Pear", self.sent(wait=2))


CORE_ASKS = os.path.join(ROOT, "core", "asks.js")


def card(call, *args):
    """What the card's answer would be, from core/asks.js itself: call is a function of its exports and the request."""
    code = f'import {{ answers, dismissed, chatAbout }} from "{CORE_ASKS}"; const req = JSON.parse(process.argv[1]); process.stdout.write({call});'
    return subprocess.run(["bun", "-e", code, json.dumps(args[0])], capture_output=True, text=True, check=True).stdout


AGY = {"toolCall": {"id": "call_1", "name": "ask_question", "args": {"questions": [
    {"question": "Pick a colour", "is_multi_select": False, "options": ["(Recommended) Red", "Blue"]},
    {"question": "Pick toppings", "is_multi_select": True, "options": ["Ham", "Egg"]}]}},
    "hookEventName": "PreToolUse", "cwd": "/work/here", "conversationId": "c-1", "stepIdx": 3, "transcriptPath": "/x/t.jsonl"}


class AgyAskHook(AskHook):
    """Antigravity CLI's PreToolUse for ask_question, through the same hook, queue and keeper."""

    def filed_req(self, rid):
        return json.load(open(os.path.join(self.asks, "req", f"{rid}.json")))

    def test_ask_question_is_filed_as_the_claude_card_request_and_agy_is_told_to_carry_on(self):
        out, rid = self.ask(AGY)
        o = json.loads(out)
        self.assertEqual(sorted(o), ["decision", "reason"], "agy rejects other keys")
        self.assertEqual(o["decision"], "deny")
        self.assertIn("Your question \"Pick a colour\" is on Ben's card. It does not block you.", o["reason"])
        self.assertTrue(rid.startswith("t99."), "named by the terminal, so a remote machine's poll addresses it as <machine>/t99")
        r = self.filed_req(rid)
        self.assertEqual(r["tool_name"], "AskUserQuestion")
        self.assertEqual(r["cwd"], "/work/here")
        qs = r["tool_input"]["questions"]
        self.assertEqual([q["question"] for q in qs], ["Pick a colour", "Pick toppings"])
        self.assertEqual([q["multiSelect"] for q in qs], [False, True])
        self.assertEqual([o["label"] for o in qs[0]["options"]], ["Red (Recommended)", "Blue"])
        time.sleep(0.5)
        os.kill(int(rid.split(".")[-1]), 0)

    def test_args_sent_as_json_text_work_too(self):
        req = json.loads(json.dumps(AGY))
        req["toolCall"]["args"] = json.dumps({"questions": json.dumps(AGY["toolCall"]["args"]["questions"])})
        out, rid = self.ask(req)
        self.assertIn("is on Ben's card", json.loads(out)["reason"])
        self.assertEqual(len(self.filed_req(rid)["tool_input"]["questions"]), 2)

    def test_single_and_multi_select_answers_reach_agy_as_one_message(self):
        _, rid = self.ask(AGY)
        req = self.filed_req(rid)
        self.answer(rid, card('answers(req, { "Pick a colour": "Red", "Pick toppings": "Ham, Egg" })', req))
        text = self.sent()
        self.assertIn("Ben answered your question \\\"Pick a colour\\\"", text)
        self.assertIn("- Pick a colour: Red", text)
        self.assertIn("- Pick toppings: Ham, Egg", text)

    def test_other_text_is_passed_as_written(self):
        _, rid = self.ask(AGY)
        req = self.filed_req(rid)
        self.answer(rid, card('answers(req, { "Pick a colour": "Teal, but darker", "Pick toppings": "Egg" })', req))
        self.assertIn("- Pick a colour: Teal, but darker", self.sent())

    def test_dismiss_and_chat_about_reach_agy(self):
        _, rid = self.ask(AGY)
        req = self.filed_req(rid)
        self.close(rid, "Dismissed in its chat")
        self.answer(rid, card("dismissed()", req))
        self.assertIn("Ben dismissed: Pick a colour", self.sent())

    def test_chat_about_this(self):
        _, rid = self.ask(AGY)
        self.answer(rid, card("chatAbout()", self.filed_req(rid)))
        self.assertIn("Ben wants to talk over your question", self.sent())

    def test_any_other_agy_tool_gets_no_decision_and_no_card(self):
        req = {**AGY, "toolCall": {"id": "c", "name": "run_command", "args": {"CommandLine": "ls"}}}
        out, rid = self.ask(req)
        self.assertEqual(out.strip(), "")
        self.assertIsNone(rid)

    def test_an_empty_question_gets_no_decision_so_agy_shows_its_own_prompt(self):
        req = {**AGY, "toolCall": {"id": "c", "name": "ask_question", "args": {"questions": []}}}
        out, rid = self.ask(req)
        self.assertEqual(out.strip(), "")
        self.assertIsNone(rid)


# Only the agy tests above run in this class; the Claude ones run in AskHook.
for _n in dir(AskHook):
    if _n.startswith("test_") and _n not in AgyAskHook.__dict__:
        setattr(AgyAskHook, _n, None)


if __name__ == "__main__":
    unittest.main()
