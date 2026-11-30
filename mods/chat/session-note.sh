#!/bin/sh
# SessionStart hook (Claude Code's settings.json, Codex's hooks.json): inside Herdr only
# ($HC_TERMINAL_ID), tells the agent how the chat's reactions travel (mods/chat log.js),
# and restores a warm-context handoff after a planned /clear. Outside Herdr it says nothing.
[ -n "${HC_TERMINAL_ID:-}" ] || exit 0
BASE_NOTE='Herdr chat: the person may react to your messages. A reaction arrives as a line like <hc from="person" reaction="👍" to="first words of your message"/> (removed: reaction-removed=). Reactions need no reply: if one is all you got, answer only <hc no-reply/>. A <herdr-keepwarm> ping is only to keep your prompt cache warm: run no tools and answer only <hc no-reply/>. To react to the person'\''s message, write a line of its own in the reply that ends your turn (a message before a tool call may be shortened, losing the line): <hc react="👀" to="first words of their message"/>. The chat shows these as reactions and hides the lines. A reply to one of your messages starts with <hc reply-to="first words of that message"/>. A mention of a task (e.g. HAT-1) comes with a line <hc task="HAT-1" title=… state=… folder=…>its prompt</hc>: that is the task they mean. Artifacts: to show the person something richer than text (a report, chart, board, form or proof), write a recipe (recipe.json, drawn in the window and on their phone) and publish it with herdr-artifact; run `herdr-artifact guide` first.'
WARM_DIR="${HERDR_COMPACT_CHECKPOINTS:-$HOME/.claude/compact-checkpoints}"
SAFE_ID="$(printf '%s' "$HC_TERMINAL_ID" | tr -c 'A-Za-z0-9_.-' '-')"
WARM_MARK="$WARM_DIR/hc-$SAFE_ID.warm"
WARM_FILE="$WARM_DIR/hc-$SAFE_ID.md"
if [ -f "$WARM_MARK" ] && [ -s "$WARM_FILE" ] && command -v python3 >/dev/null 2>&1; then
  rm -f "$WARM_MARK" 2>/dev/null || true
  BASE_NOTE="$BASE_NOTE" WARM_FILE="$WARM_FILE" python3 - <<'PY'
import json, os, shutil
base = os.environ["BASE_NOTE"]
wf = os.environ["WARM_FILE"]
try:
    with open(wf, encoding="utf-8", errors="replace") as f:
        body = f.read().strip()
except OSError:
    body = ""
if body:
    try:
        shutil.move(wf, wf[:-3] + ".used" if wf.endswith(".md") else wf + ".used")
    except OSError:
        pass
    ctx = (
        base
        + "\n\nYour previous session was cleared before its prompt cache expired so you can resume "
        + "from a fresh context without paying a cold reload. This is the handoff you wrote for yourself "
        + "right before the clear. Pick up from it when the next message arrives; do not re-read old "
        + "transcripts. You are a NEW session with a NEW id.\n\n"
        + "----- your warm handoff -----\n"
        + body
        + "\n----- end warm handoff -----"
    )
else:
    ctx = base
print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": ctx}}))
PY
  exit 0
fi
cat <<'JSON'
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Herdr chat: the person may react to your messages. A reaction arrives as a line like <hc from=\"person\" reaction=\"👍\" to=\"first words of your message\"/> (removed: reaction-removed=). Reactions need no reply: if one is all you got, answer only <hc no-reply/>. A <herdr-keepwarm> ping is only to keep your prompt cache warm: run no tools and answer only <hc no-reply/>. To react to the person's message, write a line of its own in the reply that ends your turn (a message before a tool call may be shortened, losing the line): <hc react=\"👀\" to=\"first words of their message\"/>. The chat shows these as reactions and hides the lines. A reply to one of your messages starts with <hc reply-to=\"first words of that message\"/>. A mention of a task (e.g. HAT-1) comes with a line <hc task=\"HAT-1\" title=… state=… folder=…>its prompt</hc>: that is the task they mean. Artifacts: to show the person something richer than text (a report, chart, board, form or proof), write a recipe (recipe.json, drawn in the window and on their phone) and publish it with herdr-artifact; run `herdr-artifact guide` first."}}
JSON
