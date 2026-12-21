# Antigravity CLI (agy) side of the question card (ask-hook.sh).
#
#   agy-ask.py convert <file>   rewrites agy's PreToolUse payload for ask_question, in place, as the request
#                               Claude's hook files (so the card, the service and the keeper need no agy branch).
#                               Exits 1 when the payload is not an ask_question call (the hook then does nothing).
#   agy-ask.py notice <req>     prints agy's answer to the hook: refuse the call, the question is on the card.
import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = "ask_question"
LEAD = "(recommended)"


def label(opt):
    """agy writes "(Recommended)" first; the card looks for it last."""
    s = str((opt.get("label") if isinstance(opt, dict) else opt) or "").strip()
    if s.lower().startswith(LEAD):
        s = s[len(LEAD):].strip() + " (Recommended)"
    return s


def listed(v):
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            return []
    return v if isinstance(v, list) else []


def convert(p):
    call = p.get("toolCall") or {}
    if call.get("name") != TOOL:
        return None
    a = call.get("args")
    if isinstance(a, str):
        try:
            a = json.loads(a)
        except ValueError:
            a = {}
    questions = []
    for q in listed(a.get("questions") if isinstance(a, dict) else None):
        if not isinstance(q, dict) or not q.get("question"):
            continue
        options = [{"label": label(o)} for o in listed(q.get("options")) if label(o)]
        questions.append({"question": str(q["question"]), "multiSelect": q.get("is_multi_select") is True, "options": options})
    if not questions:
        return None
    return {"tool_name": "AskUserQuestion", "tool_input": {"questions": questions}, "cwd": p.get("cwd") or "",
            "session_id": p.get("conversationId") or "", "transcript_path": p.get("transcriptPath") or "",
            "hook_event_name": "PermissionRequest", "agent": "agy"}


def notice(req):
    import importlib.util
    spec = importlib.util.spec_from_file_location("ask_deliver", os.path.join(HERE, "ask-deliver.py"))
    m = importlib.util.module_from_spec(spec)
    sys.path.insert(0, HERE)
    spec.loader.exec_module(m)
    msg = json.loads(m.notice(req))["hookSpecificOutput"]["decision"]["message"]
    return json.dumps({"decision": "deny", "reason": msg})


def main():
    cmd, path = sys.argv[1], sys.argv[2]
    if cmd == "convert":
        try:
            req = convert(json.load(open(path)))
        except (OSError, ValueError, AttributeError):
            req = None
        if not req:
            return 1
        with open(path, "w") as f:
            json.dump(req, f)
        return 0
    print(notice(json.load(open(path))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
