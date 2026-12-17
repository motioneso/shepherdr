# Words for a question card (ask-hook.sh), and delivery of the person's answer to the asking agent.
#
#   ask-deliver.py notice <req>              prints the hook's decision: the question is on the card, carry on
#   ask-deliver.py send <req> <ans> <end>    sends the answer as a message from the person
#
# send exits 0 when the agent took the message. Otherwise it writes the reason and the answer to
# <end> (the card's quiet line) and exits 4.
import json, os, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

DISMISSED = "The person dismissed this card"
TALK = "The person wants to talk about these questions"


def questions(req):
    qs = ((req.get("tool_input") or {}).get("questions")) or []
    return [q for q in qs if isinstance(q, dict) and q.get("question")]


def label(req):
    """What names the question: the first header, else the first words."""
    qs = questions(req)
    if not qs:
        return "your question"
    head = str(qs[0].get("header") or "").strip()
    if head:
        return head
    words = str(qs[0]["question"]).split()
    return " ".join(words[:8]) + (" ..." if len(words) > 8 else "")


def notice(req):
    msg = (f"Your question \"{label(req)}\" is on Ben's card. It does not block you. His answer will come later "
           "as a message that names the question. Carry on with other work, and end your turn if you have nothing else to do.")
    return json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                              "decision": {"behavior": "deny", "message": msg}}})


def picked(ans):
    """The answers as lines, or None when the answer is not a pick."""
    d = ((ans.get("hookSpecificOutput") or {}).get("decision")) or {}
    got = ((d.get("updatedInput") or {}).get("answers")) if d.get("behavior") == "allow" else None
    if not isinstance(got, dict):
        return None
    return [f"- {q}: {a}" for q, a in got.items()]


def closer(end):
    """The end note's first line, or None. A card the person closes says "Dismissed <where>" there."""
    try:
        with open(end) as f:
            return f.readline().strip() or None
    except OSError:
        return None


def by_person(how):
    return bool(how) and how.startswith("Dismissed ")


def closed(name, how):
    return (f"Closed: {name} ({how or 'no reason given'}). Ben did not answer it. "
            "Ask again only if you still need it.")


def attr(v):
    return str(v).replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;")


def message(req, text, how=None):
    """how: the card's end note as it was when the answer came (closer())."""
    name = label(req)
    try:
        ans = json.loads(text) if text.strip() else None
    except ValueError:
        ans = None
    if not ans:
        if how and not by_person(how):
            return closed(name, how)
        return f"Ben closed the card for your question \"{name}\" without answering. Ask again only if you still need it."
    lines = picked(ans)
    if lines is not None:
        return f"Ben answered your question \"{name}\":\n" + "\n".join(lines)
    note = str((((ans.get("hookSpecificOutput") or {}).get("decision")) or {}).get("message") or "")
    if note.startswith(DISMISSED):
        if not by_person(how):
            return closed(name, how)
        return f"Ben dismissed: {name}. It is no longer needed; go on without it and don't ask again unless it comes up anew."
    if note.startswith(TALK):
        # The tag keeps this out of the chat as words in Ben's voice; the chat shows only the line.
        return (f"<herdr-card line=\"Left to talk over: {attr(name)}\">"
                f"Ben wants to talk over your question \"{attr(name)}\" before answering, and his card is now closed. "
                "In your chat reply, put the question again in plain words, with each option and any command he needs to see. "
                "Then wait for his message and talk it through. Once he is ready to decide, ask on a card again if you still need the answer.</herdr-card>")
    return f"Ben declined your question \"{name}\"." + (f" {note}" if note else "")


BLOCKED = "is blocked"
# Seconds between tries while the agent sits on a prompt, and how long to keep trying.
RETRY = float(os.environ.get("ASK_DELIVER_RETRY", "5"))
PATIENCE = float(os.environ.get("ASK_DELIVER_PATIENCE", str(24 * 3600)))
WAITING = "Answered. The agent is waiting on a prompt in its terminal, so it gets this once that is answered."


def log(end, line):
    """One line in data/chat-asks/deliver.log, so a failed delivery leaves its reason."""
    try:
        with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(end))), "deliver.log"), "a") as f:
            f.write(f"{time.strftime('%F %T')} {os.path.basename(end)} {line}\n")
    except OSError:
        pass


def put(end, line):
    try:
        with open(end + ".tmp", "w") as f:
            f.write(line + "\n")
        os.replace(end + ".tmp", end)
    except OSError:
        pass


def send(req, text, end):
    """Terminal.send refuses while the agent is blocked on a prompt, so that waits and tries again; any other
    refusal gets three tries and then counts as the agent having stopped."""
    import deafen
    body = message(req, text, closer(end))
    target = os.environ["HC_TERMINAL_ID"]
    began, fails, noted, was = time.time(), 0, False, None
    while True:
        try:
            deafen.send_plain(target, body)
            if noted and was:
                put(end, was)
            elif noted and os.path.exists(end):
                os.remove(end)
            log(end, f"delivered to {target}")
            return 0
        except Exception as e:
            last = str(e) or type(e).__name__
            if not (noted and BLOCKED in last):
                log(end, f"send to {target} failed: {last}")
            if BLOCKED in last and time.time() - began < PATIENCE:
                if not noted:
                    try:
                        was = open(end).read().strip() or None
                    except OSError:
                        was = None
                    put(end, WAITING)
                    noted = True
                time.sleep(RETRY)
                continue
            fails += 1
            if fails >= 3:
                break
            time.sleep(min(RETRY, 1))
    put(end, "The agent has stopped, so it never got this: " + body.replace("\n", " "))
    sys.stderr.write(last + "\n")
    return 4


def main():
    cmd, req = sys.argv[1], json.load(open(sys.argv[2]))
    if cmd == "notice":
        print(notice(req))
        return 0
    text = open(sys.argv[3]).read()
    return send(req, text, sys.argv[4])


if __name__ == "__main__":
    sys.exit(main())
