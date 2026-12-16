# Words for a question card (ask-hook.sh), and delivery of the person's answer to the asking agent.
#
#   ask-deliver.py notice <req>              prints the hook's decision: the question is on the card, carry on
#   ask-deliver.py send <req> <ans> <end>    sends the answer as a message from the person
#
# send exits 0 when the agent took the message. Otherwise it writes the reason and the answer to
# <end> (the card's quiet line) and exits 4.
import json, os, sys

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


def message(req, text):
    name = label(req)
    try:
        ans = json.loads(text) if text.strip() else None
    except ValueError:
        ans = None
    if not ans:
        return f"Ben closed the card for your question \"{name}\" without answering. Ask again only if you still need it."
    lines = picked(ans)
    if lines is not None:
        return f"Ben answered your question \"{name}\":\n" + "\n".join(lines)
    note = str((((ans.get("hookSpecificOutput") or {}).get("decision")) or {}).get("message") or "")
    if note.startswith(DISMISSED):
        return f"Ben dismissed: {name}. It is no longer needed; go on without it and don't ask again unless it comes up anew."
    if note.startswith(TALK):
        return f"Ben wants to talk over your question \"{name}\" before answering. His message follows; don't ask it again."
    return f"Ben declined your question \"{name}\"." + (f" {note}" if note else "")


def send(req, text, end):
    import deafen
    body = message(req, text)
    last = "No delivery acknowledgement"
    for _ in range(3):
        try:
            deafen.send_plain(os.environ["HC_TERMINAL_ID"], body)
            return 0
        except Exception as e:
            last = str(e)
    why = "The agent has stopped, so it never got this: " + body.replace("\n", " ")
    try:
        with open(end + ".tmp", "w") as f:
            f.write(why + "\n")
        os.replace(end + ".tmp", end)
    except OSError:
        pass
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
