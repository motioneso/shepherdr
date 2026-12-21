// Shared core: the source is core/chat-log.js (was mods/chat/log.js); the chat mod, the service and the web
// app read agents' logs with it. bin/sync-shared copies it into mods/chat/core/. Edit it here, never a copy.
// Finding an agent's own session log and reading it as a conversation.
// Claude Code: ~/.claude/sessions/<pid>.json names the session its process writes, so the
// log is ~/.claude/projects/*/<sessionId>.jsonl. Codex keeps its rollout file open, so the
// file is whatever rollout-*.jsonl its process (or a child) holds. OpenCode 2 keeps sessions
// in ~/.local/share/opencode/opencode.db (session_v2, messages in session_message), found by
// the process's own session argument or its folder. All are exact: no guessing by time, so
// two agents in one folder never get mixed up.

// Prints the log's path on the agent's machine, or nothing. Args: kind, pid.
export const FIND = `
kind="$1"; pid="$2"
kids() { for k in $(pgrep -P "$1" 2>/dev/null); do echo "$k"; kids "$k"; done; }
for p in "$pid" $(kids "$pid"); do
  if [ "$kind" = claude ]; then
    j="$HOME/.claude/sessions/$p.json"
    [ -f "$j" ] || continue
    id=$(sed -n 's/.*"sessionId":"\\([0-9a-fA-F-]*\\)".*/\\1/p' "$j")
    [ -n "$id" ] || continue
    for f in "$HOME"/.claude/projects/*/"$id".jsonl; do [ -f "$f" ] && { echo "$f"; exit 0; }; done
    echo "pending"; exit 0
  elif [ "$kind" = agy ]; then
    if [ -d "/proc/$p/fd" ]; then
      id=$(for d in /proc/$p/fd/*; do readlink "$d"; done 2>/dev/null | sed -n -e 's|.*/\\.gemini/antigravity-cli/conversations/\\([0-9a-fA-F-]*\\)\\.db.*|\\1|p' -e 's|.*/\\.gemini/antigravity-cli/presence/\\([0-9a-fA-F-]*\\)\\.lock$|\\1|p' | head -1)
    else
      id=$(lsof -p "$p" -Fn 2>/dev/null | sed -n -e 's|^n.*/\\.gemini/antigravity-cli/conversations/\\([0-9a-fA-F-]*\\)\\.db.*|\\1|p' -e 's|^n.*/\\.gemini/antigravity-cli/presence/\\([0-9a-fA-F-]*\\)\\.lock$|\\1|p' | head -1)
    fi
    [ -n "$id" ] || continue
    for name in transcript_full.jsonl transcript.jsonl; do
      f="$HOME/.gemini/antigravity-cli/brain/$id/.system_generated/logs/$name"
      [ -f "$f" ] && { echo "$f"; exit 0; }
    done
    echo "pending"; exit 0
  elif [ "$kind" = opencode ]; then
    db="$HOME/.local/share/opencode/opencode.db"
    [ -f "$db" ] || continue
    j="$HOME/.local/share/opencode/herdr-sessions/$p.json"
    if [ -f "$j" ]; then
      id=$(sed -n 's/.*"sessionId":"\\([^"]*\\)".*/\\1/p' "$j")
      [ -n "$id" ] && { echo "$db#$id"; exit 0; }
    fi
    cwd=""
    if [ -L "/proc/$p/cwd" ]; then
      cwd=$(readlink "/proc/$p/cwd" 2>/dev/null)
    else
      cwd=$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)
    fi
    id=$(python3 -c '
import os, re, sqlite3, subprocess, sys
db, pid, cwd = sys.argv[1], sys.argv[2], sys.argv[3]
args = subprocess.run(["ps", "-o", "args=", "-p", pid], capture_output=True, text=True).stdout
m = re.search(r"(?:--session|-s)(?:=|\\s+)(ses_[A-Za-z0-9_-]+)", args)
if m:
    print(m.group(1)); raise SystemExit
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
row = con.execute("SELECT id FROM session_v2 WHERE directory = ? ORDER BY time_updated DESC LIMIT 1", (cwd,)).fetchone() if cwd else None
if row: print(row[0])
' "$db" "$p" "$cwd" 2>/dev/null)
    [ -n "$id" ] && { echo "$db#$id"; exit 0; }
    echo "pending"; exit 0
  else
    if [ -d "/proc/$p/fd" ]; then
      f=$(for d in /proc/$p/fd/*; do readlink "$d"; done 2>/dev/null | grep '/rollout-.*\\.jsonl$' | head -1)
    else
      f=$(lsof -p "$p" -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/rollout-.*\\.jsonl$' | head -1)
    fi
    [ -n "$f" ] && { echo "$f"; exit 0; }
  fi
done
true`;

// Reads a log on the agent's machine, sending back only what the chat shows. Each kept line
// comes back as "<offset>\t<kind>\t<data>": J a JSON line (images emptied), R a tool result's
// ids only (outputs stay in the file, fetched when a row is opened; "TASK=<id>" when the call
// left a job running in the background), T a call too big to send (its tool name), N a
// background job that ended ("<call id> <task id> <status>"). Lines the chat doesn't show
// (bookkeeping, thinking, requests) stay.
//   log tail <file> <from>            what was added since byte <from>: "T <size> <from> <end>"
//   log page <file> <before> <want>   about <want> messages ending at byte <before> (or the
//                                     last whole line), going back in growing chunks:
//                                     "P <start> <end>" (start 0: the very start)
//   log results <file> <offset>...    the first 64 KB of the lines at those offsets
export const LOG = String.raw`
mode="$1"; f="$2"
case "$f" in
  *.db#ses_*)
    shift 2
    python3 - "$mode" "$f" "$@" <<'PY'
import json, os, sqlite3, sys
mode = sys.argv[1]
db, sid = sys.argv[2].split("#", 1)
if not os.path.isfile(db):
    print("missing"); raise SystemExit
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
con.execute("PRAGMA busy_timeout=1000")
# OpenCode 2: a session lives in session_v2, its messages in session_message, one row per
# message with the parts embedded (data.content) and the message's own fields beside them
# (text for a user row, model/finish/tokens for an assistant one). A record is one part;
# its offset is rowid*PARTS+index, so results can find that part again.
PARTS = 1000
if mode == "results":
    for raw_off in sys.argv[3:]:
        print("\x1e" + raw_off)
        row = con.execute("SELECT data FROM session_message WHERE rowid = ?", (int(raw_off) // PARTS,)).fetchone()
        out = ""
        if row:
            try:
                d = json.loads(row[0])
                item = (d.get("content") or [])[int(raw_off) % PARTS]
                st = item.get("state") or {}
                if isinstance(st.get("content"), list):
                    out = "\n".join(str(x.get("text") or "") for x in st["content"] if isinstance(x, dict))
                out = out or st.get("output") or (st.get("metadata") or {}).get("output") or ""
            except Exception:
                out = ""
        print(json.dumps({"content": str(out)[:65000]}))
    raise SystemExit
def emit(rows):
    for rowid, mid, typ, ptc, ptu, mdata in rows:
        try:
            m = json.loads(mdata)
        except Exception:
            continue
        model = m.get("model") or {}
        at = (m.get("time") or {}).get("created") or ptc or 0
        parts = []
        if typ == "user":
            if isinstance(m.get("text"), str) and m["text"]:
                parts.append({"type": "text", "text": m["text"]})
        else:
            for item in (m.get("content") or []):
                t = item.get("type")
                if t == "text":
                    parts.append({"type": "text", "text": item.get("text")})
                elif t == "reasoning":
                    parts.append({"type": "reasoning", "text": item.get("text")})
                elif t == "tool":
                    st = item.get("state") or {}
                    parts.append({"type": "tool", "tool": item.get("name"), "callID": item.get("id"),
                                  "state": {"status": st.get("status"), "input": st.get("input")}})
            tok = m.get("tokens") or {}
            cache = tok.get("cache") or {}
            used = tok.get("total")
            if used is None:
                used = (tok.get("input") or 0) + (tok.get("output") or 0) + (tok.get("reasoning") or 0) + (cache.get("read") or 0)
            if used or m.get("finish"):
                parts.append({"type": "step-finish", "reason": m.get("finish"),
                              "tokens": {"total": used, "input": tok.get("input"), "output": tok.get("output"), "cache": {"read": cache.get("read")}}})
        for idx, p in enumerate(parts):
            rec = {"_opencode": True, "pid": f"{mid}:{idx}", "mid": mid, "role": typ, "at": at,
                   "model": model.get("modelID") or model.get("id"), "part": p}
            print(f"{rowid * PARTS + idx}\tJ\t{json.dumps(rec, separators=(',', ':'))}")
if mode == "tail":
    since = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    top = con.execute("SELECT COALESCE(MAX(time_updated), 0) FROM session_message WHERE session_id = ?", (sid,)).fetchone()[0]
    if top < since:
        since = 0
    print(f"T {top} {since} {top}")
    if top > since:
        rows = con.execute(
            "SELECT rowid, id, type, time_created, time_updated, data FROM session_message "
            "WHERE session_id = ? AND type IN ('user', 'assistant') AND time_updated > ? "
            "ORDER BY time_created ASC, rowid ASC",
            (sid, since),
        ).fetchall()
        emit(rows)
elif mode == "page":
    before = int(sys.argv[3]) if len(sys.argv) > 3 else 9999999999999
    want = int(sys.argv[4]) if len(sys.argv) > 4 else 200
    rows = con.execute(
        "SELECT rowid, id, type, time_created, time_updated, data FROM session_message "
        "WHERE session_id = ? AND type IN ('user', 'assistant') AND time_updated <= ? "
        "ORDER BY time_updated DESC, rowid DESC LIMIT ?",
        (sid, before, want * 2),
    ).fetchall()
    rows.reverse()
    top = rows[-1][4] if rows else 0
    first = rows[0][4] if rows else 0
    earlier = con.execute("SELECT 1 FROM session_message WHERE session_id = ? AND time_updated < ? LIMIT 1", (sid, first)).fetchone() if rows else None
    print(f"P {first if earlier else 0} {top}")
    emit(rows)
PY
    exit 0
    ;;
esac
[ -f "$f" ] || { echo "missing"; exit 0; }
s=$(wc -c < "$f" | tr -d ' ')
X='
BEGIN { pos = base; first = base; msgs = 0 }
{
  off = pos; pos += length($0) + 1
  if (NR == 1 && skip) { first = pos; next }
  line = $0
  head = substr(line, 1, 400)
  claude = index(head, "\"isSidechain\":false") && index(line, "\"type\":\"user\",\"message\"")
  codex = index(head, "\"type\":\"response_item\"")
  # A background job (a shell, a watcher, a helper) that ended: Claude Code notes it the moment it
  # ends, as a message queued for the agent (which may read it much later).
  if (index(head, "\"type\":\"queue-operation\",\"operation\":\"enqueue\"") && index(line, "<task-notification>") && index(line, "<status>")) {
    if (count) next
    u = "-"; k = "-"; st = "-"
    if (match(line, /<tool-use-id>[^<]+/)) u = substr(line, RSTART + 13, RLENGTH - 13)
    if (match(line, /<task-id>[^<]+/)) k = substr(line, RSTART + 9, RLENGTH - 9)
    if (match(line, /<status>[^<]+/)) st = substr(line, RSTART + 8, RLENGTH - 8)
    print off "\tN\t" u " " k " " st
    # and as a place in the queue below
    if (length(line) <= 262144) print off "\tJ\t" line
    next
  }
  if ((claude && index(line, "\"tool_result\"")) || (codex && (index(head, "\"function_call_output\"") || index(head, "\"custom_tool_call_output\"")))) {
    if (count) next
    ids = ""; t = line
    while (match(t, /"(tool_use_id|call_id)":"[^"]*"/)) { m = substr(t, RSTART, RLENGTH); sub(/^"[a-z_]*":"/, "", m); sub(/"$/, "", m); ids = ids " " m; t = substr(t, RSTART + RLENGTH) }
    # A helper (or job) launched to run on its own: its result came at once, it is not done yet.
    if (index(line, "Async agent launched") || index(line, "running in background")) ids = ids " ASYNC"
    # A shell or watcher left running in the background (or moved there mid-run): its task id.
    if (match(line, /"(backgroundTaskId|taskId)":"[^"]+"/)) { m = substr(line, RSTART, RLENGTH); sub(/^"[A-Za-z]*":"/, "", m); sub(/"$/, "", m); ids = ids " TASK=" m }
    print off "\tR\t" ids
    # An answer to a question, or words that declined a request: read whole (answers()).
    if (claude && length(line) <= 262144 && ((index(line, "\"answers\":{") && index(line, "\"questions\":[")) || index(line, "wrote in the chat instead: ") || index(line, "card. It does not block you"))) print off "\tJ\t" line
    next
  }
  # The queue of messages typed while Claude Code works: what goes in (the words of the person)
  # and what comes out, so the chat shows them queued at once. (No apostrophes: X is quoted.)
  if (index(head, "\"type\":\"queue-operation\"")) {
    if (count || length(line) > 262144) next
    gsub(/"data":"[^"]*"/, "\"data\":\"\"", line)
    print off "\tJ\t" line
    next
  }
  if (index(head, "\"type\":\"GENERIC\"")) {
    # A question the hook refused so its card could hold it (ask-hook.sh): read whole, before the call closes (agy()).
    if (!count && length(line) <= 262144 && index(line, "card. It does not block you")) print off "\tJ\t" line
    if (!count) print off "\tR\tAGY_DONE"
    next
  }
  keep = 0
  if (index(head, "\"isSidechain\":false")) {
    if (index(line, "\"type\":\"user\",\"message\"") || index(line, "\"type\":\"assistant\",\"uuid\"") || (index(line, "\"type\":\"attachment\",\"uuid\"") && index(line, "\"queued_command\""))) keep = 1
  } else if (index(head, "\"type\":\"response_item\"")) {
    if (index(head, "\"type\":\"message\"") || index(head, "_call\"")) keep = 1
  } else if (index(head, "\"type\":\"event_msg\"")) {
    if (index(head, "\"task_complete\"") || index(head, "\"turn_aborted\"") || index(head, "\"token_count\"")) keep = 1
  } else if (index(head, "\"type\":\"turn_context\"")) {
    keep = 1
  } else if (index(head, "\"type\":\"USER_INPUT\"") || index(head, "\"type\":\"PLANNER_RESPONSE\"")) {
    keep = 1
  }
  if (!keep) next
  if (index(line, "\"type\":\"text\"") || index(line, "\"role\":\"user\",\"content\":\"") || index(head, "\"type\":\"message\"") || index(head, "\"type\":\"USER_INPUT\"") || (index(head, "\"type\":\"PLANNER_RESPONSE\"") && index(line, "\"content\":\""))) msgs++
  if (count) next
  gsub(/"data":"[^"]*"/, "\"data\":\"\"", line)
  gsub(/"image_url":"data:[^"]*"/, "\"image_url\":\"\"", line)
  big = (index(line, "\"tool_use\"") || index(head, "_call\"")) ? 32768 : 262144
  if (length(line) > big) {
    nm = ""
    if (match(line, /"name":"[^"]*"/)) nm = substr(line, RSTART + 8, RLENGTH - 9)
    # A call too big to send: its name and its small fields (what the working line says).
    n = split("file_path notebook_path description command pattern url query path activeForm", ks, " ")
    for (k = 1; k <= n; k++) if (match(line, "\"" ks[k] "\":\"[^\"]*")) nm = nm "\037" ks[k] "=" substr(line, RSTART + length(ks[k]) + 4, (RLENGTH - length(ks[k]) - 4 > 200) ? 200 : RLENGTH - length(ks[k]) - 4)
    print off "\tT\t" nm
    next
  }
  print off "\tJ\t" line
}
END { if (first > pos) first = pos; print "#\t" first "\t" msgs }'
range() { tail -c +$(($1 + 1)) "$f" | head -c $(($2 - $1)) | LC_ALL=C awk -v base="$1" -v skip="$3" -v count="$4" "$X"; }
case "$mode" in
tail)
  o="$3"; [ "$s" -lt "$o" ] && o=0
  part=0
  if [ "$s" -gt "$o" ] && [ "$(tail -c +"$s" "$f" | head -c 1 | wc -l | tr -d ' ')" = 0 ]; then
    part=$(tail -c +$((o + 1)) "$f" | head -c $((s - o)) | LC_ALL=C awk 'END { print length($0) }')
  fi
  e=$((s - part))
  echo "T $s $o $e"
  [ "$e" -gt "$o" ] && range "$o" "$e" 0 0
  ;;
page)
  e="$3"; want="$4"
  if [ "$e" -ge "$s" ]; then
    e="$s"
    if [ "$s" -gt 0 ] && [ "$(tail -c +"$s" "$f" | head -c 1 | wc -l | tr -d ' ')" = 0 ]; then
      e=$((s - $(tail -c 1048576 "$f" | LC_ALL=C awk 'END { print length($0) }')))
    fi
  fi
  a="$e"; b="$e"; n=0; c=1000000
  while [ "$a" -gt 0 ] && [ "$n" -lt "$want" ]; do
    lo=$((b - c)); [ "$lo" -lt 0 ] && lo=0
    k=0; [ "$lo" -gt 0 ] && k=1
    r=$(range "$lo" "$b" "$k" 1 | tail -n 1)
    first=$(echo "$r" | cut -f2); m=$(echo "$r" | cut -f3)
    if [ "$first" -ge "$b" ] && [ "$lo" -gt 0 ]; then c=$((c * 2)); continue; fi
    n=$((n + m)); a="$first"; b="$first"
    [ "$c" -lt 16000000 ] && c=$((c * 2))
  done
  echo "P $a $e"
  [ "$e" -gt "$a" ] && range "$a" "$e" 0 0
  ;;
results)
  shift 2
  for o in "$@"; do printf '\036%s\n' "$o"; tail -c +$((o + 1)) "$f" | head -c 65536 | head -n 1; done
  ;;
esac
true`;


const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
const time = (s) => Date.parse(s ?? "") || 0;

// Text Claude Code puts in a user line that the person didn't type.
const INJECTED = /^\s*(<(local-command-|system-reminder|bash-|task-notification|user-memory-input|user-prompt-submit-hook|command-message)|Caveat: The messages below|\[Request interrupted)/;
const CODEX_INJECTED = /^\s*(# AGENTS\.md instructions|<(environment_context|user_instructions|user_shell_command|turn_aborted|subagent_notification|skill|INSTRUCTIONS)\b)/;

// What the person typed, without what the CLI or herdr-core wrapped around it.
// A message another agent sent with `hc send` comes as <hc from="t3 name">text</hc>.
// Reactions travel as Herdr tag lines (taught to agents by session-note.sh):
//   the person  <hc from="person" reaction="👍" to="first words of the message"/>   (or reaction-removed=)
//   the agent   <hc react="👀" to="first words of the person's message"/>   on a line of its own
//               <hc no-reply/>   a reply that is only this shows nothing (<no-reply> too)
// Task news Herdr sends a Coordinator (herdr-task's news_pass) is one <herdr-news> tag per line:
// each is a news item of its own ({ kind: "news", ref, event, text }), shown as a slim line in
// a Coordinator's chat (mods/chat newsLines()); the tags themselves never show.
// None of these lines show in the chat; the reactions show on the messages they name.
// A question call the hook refused so the agent goes on while the card stays up (mods/chat/ask-deliver.py notice).
const PARKED = /card\. It does not block you/;
const TAG = /^<hc((?:\s+[\w-]+="[^"]*")*)\s*\/>$/;
function tagOf(line) {
  const m = TAG.exec(line.trim());
  if (!m) return null;
  const a = {};
  for (const [, k, v] of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) a[k] = v;
  return a;
}
// A message's start, as a reaction names it: its first words, on one line, quotes made curly.
export function excerpt(text, n = 60) {
  const one = String(text ?? "").replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim().replace(/"/g, "”");
  return one.length > n ? one.slice(0, n - 1).trimEnd() + "…" : one;
}
// Does `text` start with what a reaction's `to` quotes (loose: an agent may shorten it)?
export function names(text, to) {
  const a = excerpt(text, 400).toLowerCase(), b = String(to ?? "").replace(/…$/, "").replace(/"/g, "”").replace(/\s+/g, " ").trim().toLowerCase();
  if (!b) return false;
  return a.startsWith(b) || (b.length >= 12 && a.includes(b.slice(0, 24)));
}

// The person's reaction lines in a message, and the rest of its text.
function reactionLines(t) {
  const reactions = [], rest = [];
  for (const line of String(t).split("\n")) {
    const a = tagOf(line);
    if (a && (a.reaction || a["reaction-removed"])) reactions.push({ emoji: a.reaction ?? a["reaction-removed"], on: Boolean(a.reaction), to: a.to ?? "" });
    else rest.push(line);
  }
  return { reactions, text: rest.join("\n").trim() };
}

// A reply from the chat: its first line <hc reply-to="first words of the message"/> (older
// replies quoted the message as a "> " blockquote instead; the chat matches those to messages).
function replyOf(t) {
  const lines = String(t).split("\n");
  const a = tagOf(lines[0] ?? "");
  if (a && "reply-to" in a) return { replyTo: a["reply-to"], text: lines.slice(1).join("\n").trim() };
  const m = /^((?:>[^\n]*\n)+)\n*([\s\S]+)$/.exec(String(t));
  if (m) return { quoted: m[1].split("\n").map((l) => l.replace(/^>\s?/, "")).join(" ").trim(), text: m[2].trim() };
  return null;
}

// Task news in a message: [{ ref, event, text }], one per <herdr-news task=… event=…> tag.
const unattr = (v) => String(v ?? "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function newsOf(t) {
  return [...String(t).matchAll(/<herdr-news\b([^>]*)>([\s\S]*?)<\/herdr-news\s*>/g)].map(([, a, text]) => ({
    ref: unattr(/\btask="([^"]*)"/.exec(a)?.[1]), event: unattr(/\bevent="([^"]*)"/.exec(a)?.[1]), text: text.trim() })).filter((n) => n.ref && n.event);
}

// A card's outcome the agent is told (mods/chat/ask-deliver.py) comes as <herdr-card line="...">words</herdr-card>.
// The agent reads the words; the chat shows only the line, quiet, never as a message of the person's.
function cardsOf(t) {
  return [...String(t).matchAll(/<herdr-card\b([^>]*)>[\s\S]*?<\/herdr-card\s*>/g)]
    .map(([, a]) => unattr(/\bline="([^"]*)"/.exec(a)?.[1])).filter(Boolean);
}

// A message's words, with the task news and card outcomes it carries (each shown as its own quiet line).
function cleanUser(t) {
  const news = newsOf(t), cards = cardsOf(t);
  const u = cleanWords(t);
  if (!news.length && !cards.length) return u;
  return { ...(u ?? { text: "" }), ...(news.length ? { news } : {}), ...(cards.length ? { cards } : {}) };
}

function cleanWords(t) {
  const r = reactionLines(t);
  if (r.reactions.length) {
    const u = r.text ? cleanWords(r.text) : null;
    return { ...(u ?? { text: "" }), reactions: r.reactions };
  }
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1] ?? "";
    return { text: `${cmd[1].trim()} ${args.trim()}`.trim() };
  }
  if (INJECTED.test(t)) return null;
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<\/?pasted_content\b[^>]*>\n?/g, "")
    // Task mentions (#4) come with a tag line each for the agent; the chat shows the "#4".
    .replace(/<hc task="[^"]*"[^>]*>[\s\S]*?<\/hc>\n?/g, "")
    // Herdr's own tags for the agent (<herdr-news>, <herdr-github>, ...), wherever they are in a
    // message: never shown, the words typed around them are.
    .replace(/<(herdr-[\w-]+)\b[^>]*>[\s\S]*?<\/\1\s*>\n?/g, "").replace(/<herdr-[\w-]+\b[^>]*\/>\n?/g, "")
    // A broadcast to every coordinator (core/broadcast.js): its tag and header line become "Broadcast: ".
    .replace(/^<hc broadcast\b[^>]*\/>\n[^\n]*\n\n/, "Broadcast: ").trim();
  if (!t) return null;
  // Herdr's own wrapper (other attributes may follow from=, e.g. reach="…").
  const hc = /^<hc\b([^>]*)>([\s\S]*?)<\/hc>$/.exec(t);
  if (hc) {
    const from = /\bfrom="([^"]*)"/.exec(hc[1])?.[1];
    const inner = hc[2].trim();
    // Messages sent by the person from Herdr's chat UI arrive via `hc send` wrapped in
    // <hc from="<machine>/ppid:<pid>">...</hc>. Unwrap unsigned ones as normal user messages.
    if (from && /(^|\/)ppid:\d+$/.test(from) && !/^From\s+[^:\n]{1,40}:\s*/.test(inner)) {
      return inner ? cleanWords(inner) : null;
    }
    // An artifact's form (mods/artifacts) says which one: "Message from Coverage". Else the
    // whole from= ("t7 herd-12-fix"): the chat names the sender from it (main.js sender()).
    const title = from === "artifact" ? /\btitle="([^"]*)"/.exec(hc[1])?.[1] : null;
    return from ? { text: inner, from: title || from } : null;
  }
  // A message that is one tag from end to end was written by a program, not typed.
  if (/^<([a-z][\w-]*)\b[^>]*>[\s\S]*<\/\1>$/.test(t)) return null;
  // A quote (a reply from the chat) ends where the typed text starts: the CLI may have joined them.
  t = t.replace(/^(>.*)\n(?!>|\n)/gm, "$1\n\n");
  const reply = replyOf(t);
  if (reply?.replyTo !== undefined) return { text: reply.text, replyTo: reply.replyTo };
  if (reply?.quoted) return { text: t, quoted: reply.quoted, rest: reply.text };
  return t ? { text: t } : null;
}

function claudeUser(c) {
  if (typeof c === "string") return cleanUser(c);
  if (!Array.isArray(c) || c.some((b) => b?.type === "tool_result")) return null;
  // Images sent with the message (Claude Code turns an image path into one): counted, and the
  // "[Image #1]" markers it leaves in the text go.
  const images = c.filter((b) => b?.type === "image").length;
  const parts = c.filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => cleanUser(images ? b.text.replace(/\[Image #\d+\]\s*/g, "") : b.text)).filter(Boolean);
  if (!parts.length) return images ? { text: "", images } : null;
  const reactions = parts.flatMap((p) => p.reactions ?? []), news = parts.flatMap((p) => p.news ?? []), cards = parts.flatMap((p) => p.cards ?? []);
  return { text: parts.map((p) => p.text).filter(Boolean).join("\n\n"), from: parts[0].from, images, reactions, news, cards,
    replyTo: parts[0].replyTo, quoted: parts[0].quoted, rest: parts[0].rest };
}

// Claude Code may show the person a message it wrote mid-turn (before a call) as a short update in other words
// (thinkingDisplay "updates"): what it wrote never reaches the log, nor its <hc react> lines. The update is a
// thinking block the terminal shows as a message, its signature naming it narration ("narration" in base64, at
// each of its three alignments): the chat shows it as the agent's message too. Real thinking stays hidden (empty
// in the log, or "summarized").
const NARRATION = /bmFycmF0aW9u|5hcnJhdGlvb|uYXJyYXRpb2/;
function narration(l, b) {
  if (b?.type !== "thinking" || typeof b.thinking !== "string" || !b.thinking.trim()) return false;
  return l.thinkingDisplay === "updates" || NARRATION.test(String(b.signature ?? "").slice(0, 80));
}

const short = (p) => {
  const s = String(p ?? "");
  const parts = s.split("/").filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join("/") : s;
};
const clip = (s, n = 90) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

// A command that publishes an artifact (mods/artifacts): the chat shows a card for it, found in
// the artifacts' registry by who published it and when.
const ARTIFACT = /\bherdr-artifact\b[^\n|;&]*\b(publish|update)\b/;

// One tool call in words: its kind (for the summary) and a line for the open row.
// A command that only waits (hc wait, sleep): what it waits for, in words; else null. While
// it runs the agent is waiting, not busy: a message wakes it (hc wait returns on one).
function waitWords(command, description) {
  const w = /(?:^|[;&|(]\s*)(hc\s+wait\b[^;&|)]*|sleep\s+\d+)/.exec(String(command ?? ""));
  if (!w) return null;
  if (description) return description;
  if (/--children/.test(w[1])) return "Waiting for workers";
  const who = /hc\s+wait\s+([^\s-][^\s]*)/.exec(w[1])?.[1];
  return who ? `Waiting for ${who}` : "Waiting";
}

// A command in a few words: "bun test", "git status".
export const cmdWords = (c) => clip(String(c ?? "").replace(/^(cd [^&;]+(&&|;)\s*)+/, "").split(/\s*(?:&&|\|\||;|\|)\s*/)[0], 48);
const base = (p) => String(p ?? "").split("/").filter(Boolean).pop() ?? "";
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return clip(u, 40); } };

// One tool call in words: its kind (for the summary), a line for the open row, and what it is
// doing (for the working line: "Editing main.js", "Run the auth tests").
function claudeStep(name, input = {}) {
  switch (name) {
    case "Read": return { kind: "read", line: `Read ${short(input.file_path)}`, doing: `Reading ${base(input.file_path)}` };
    case "Edit": case "MultiEdit": case "NotebookEdit":
      return { kind: "edit", line: `Edited ${short(input.file_path ?? input.notebook_path)}`, doing: `Editing ${base(input.file_path ?? input.notebook_path)}` };
    case "Write": return { kind: "edit", line: `Wrote ${short(input.file_path)}`, doing: `Writing ${base(input.file_path)}` };
    case "Bash": {
      const line = input.description ? `${input.description}: ${clip(input.command, 80)}` : `Ran ${clip(input.command, 80)}`;
      // `shell`: what it is, should it move to the background mid-run (Claude Code does so when a
      // message comes while it runs).
      const shell = { kind: "shell", label: input.description || cmdWords(input.command), cmd: String(input.command ?? "") };
      // A job left running in the background: the turn goes on; the chat watches the job.
      if (input.run_in_background) return { kind: "run", line, doing: `Started ${shell.label}`, bg: shell, shell };
      const wait = waitWords(input.command, input.description);
      return { kind: "run", line, doing: wait ?? (input.description || `Running ${cmdWords(input.command)}`), waiting: Boolean(wait), shell };
    }
    // A watcher runs its command in the background and tells the agent each line it prints.
    case "Monitor": return { kind: "tool", line: `Watched ${clip(input.description ?? input.command, 70)}`,
      doing: `Watching ${clip(input.description ?? input.command ?? "", 50)}`.trim(), waiting: true,
      bg: { kind: "monitor", label: clip(input.description || cmdWords(input.command), 60), cmd: String(input.command ?? "") } };
    case "Grep": return { kind: "search", line: `Searched for “${clip(input.pattern, 50)}”`, doing: `Searching for “${clip(input.pattern, 40)}”` };
    case "Glob": return { kind: "search", line: `Looked for ${clip(input.pattern, 60)}`, doing: `Looking for ${clip(input.pattern, 40)}` };
    case "WebSearch": return { kind: "web", line: `Searched the web for “${clip(input.query, 60)}”`, doing: `Searching the web for “${clip(input.query, 40)}”` };
    case "WebFetch": return { kind: "web", line: `Opened ${clip(input.url, 80)}`, doing: `Reading ${host(input.url)}` };
    // A helper it waits on (one launched to run on its own answers at once: then the call is over).
    case "Agent": case "Task": return { kind: "agent", line: `Asked a helper: ${clip(input.description, 70)}`,
      doing: input.description ? `Waiting for helper: ${clip(input.description, 50)}` : "Waiting for a helper", waiting: true };
    case "TodoWrite": {
      const now = (Array.isArray(input.todos) ? input.todos : []).find((x) => x?.status === "in_progress");
      return { kind: "plan", line: "Updated its plan", doing: clip(now?.activeForm || now?.content, 60) || "Planning" };
    }
    case "TaskCreate": case "TaskUpdate": return { kind: "plan", line: "Updated its plan", doing: clip(input.activeForm, 60) || "Planning" };
    case "AskUserQuestion": return null;
  }
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (mcp) return { kind: "tool", line: `Used ${mcp[1]}: ${mcp[2]}`, doing: `${mcp[2].replace(/[_-]+/g, " ")} (${mcp[1]})` };
  return { kind: "tool", line: `Used ${name}`, doing: input.description ? clip(input.description, 60) : `Using ${name}` };
}

function codexStep(name, args) {
  let a = args;
  if (typeof a === "string") a = parse(a) ?? { input: a };
  a = a ?? {};
  if (name === "shell" || name === "exec_command" || name === "local_shell" || name === "container.exec") {
    const cmd = Array.isArray(a.command) ? a.command.join(" ") : a.cmd ?? a.command ?? "";
    const plain = String(cmd).replace(/^(bash|sh|zsh) -l?c /, "");
    const wait = waitWords(plain);
    return { kind: "run", line: `Ran ${clip(plain, 80)}`, doing: wait ?? `Running ${cmdWords(plain)}`, waiting: Boolean(wait) };
  }
  if (name === "exec") {
    // Code mode: a script that runs commands (tools.exec_command({cmd: "..."})).
    const cmds = [...String(a.input ?? args ?? "").matchAll(/exec_command\(\{\s*cmd:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\"/g, '"'));
    if (cmds.length) return { kind: "run", line: cmds.map((c) => `Ran ${clip(c, 80)}`).join("\n"), doing: `Running ${cmdWords(cmds[cmds.length - 1])}`, count: cmds.length };
    return { kind: "run", line: "Ran a script", doing: "Running a script" };
  }
  if (name === "apply_patch") {
    const files = [...String(a.input ?? args ?? "").matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+)/g)].map((m) => short(m[1]));
    return { kind: "edit", line: files.length ? `Edited ${files.join(", ")}` : "Edited files", doing: files.length ? `Editing ${files.map(base).slice(0, 3).join(", ")}` : "Editing files", count: Math.max(1, files.length) };
  }
  if (name === "web_search" || name === "web.run") return { kind: "web", line: "Searched the web", doing: "Searching the web" };
  if (name === "update_plan") return { kind: "plan", line: "Updated its plan", doing: "Planning" };
  if (name === "spawn_agent") return { kind: "agent", line: `Asked a helper: ${clip(a.task ?? a.message ?? a.prompt ?? "", 70)}`, doing: "Starting a helper", spawn: clip(a.task ?? a.message ?? a.prompt ?? "a helper", 60) };
  if (name === "wait_agent") return { kind: "agent", line: "Waited for helpers", doing: "Waiting for helpers", waiting: true };
  return { kind: "tool", line: `Used ${name}`, doing: `Using ${name}` };
}

function agyArg(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    const parsed = parse(s);
    if (parsed !== null) return parsed;
  }
  return v;
}

function agyStep(name, rawArgs = {}) {
  const a = {};
  if (rawArgs && typeof rawArgs === "object") {
    for (const [k, v] of Object.entries(rawArgs)) a[k] = agyArg(v);
  }
  switch (name) {
    case "read_file": return { kind: "read", line: `Read ${short(a.Path)}`, doing: `Reading ${base(a.Path)}` };
    case "edit_file": return { kind: "edit", line: `Edited ${short(a.Path)}`, doing: `Editing ${base(a.Path)}` };
    case "write_file": return { kind: "edit", line: `Wrote ${short(a.Path)}`, doing: `Writing ${base(a.Path)}` };
    case "run_command": {
      const cmd = String(a.CommandLine ?? "");
      const summary = a.toolSummary ? String(a.toolSummary) : "";
      const line = summary ? `${summary}: ${clip(cmd, 80)}` : `Ran ${clip(cmd, 80)}`;
      const wait = waitWords(cmd, summary);
      return { kind: "run", line, doing: wait ?? (summary || `Running ${cmdWords(cmd)}`), waiting: Boolean(wait) };
    }
    case "grep_search": return { kind: "search", line: `Searched for “${clip(a.Query, 50)}”`, doing: `Searching for “${clip(a.Query, 40)}”` };
    case "find_by_name": return { kind: "search", line: `Looked for ${clip(a.Pattern, 60)}`, doing: `Looking for ${clip(a.Pattern, 40)}` };
    case "search_web": return { kind: "web", line: `Searched the web for “${clip(a.query, 60)}”`, doing: `Searching the web for “${clip(a.query, 40)}”` };
    case "update_steps": return { kind: "plan", line: "Updated its plan", doing: "Planning" };
    case "invoke_subagent": return { kind: "agent", line: `Asked a helper: ${clip(a.Role || a.Prompt || "", 70)}`, doing: a.Role ? `Waiting for ${clip(a.Role, 40)}` : "Waiting for a helper", waiting: true };
    case "call_mcp_tool": return { kind: "tool", line: `Used ${a.ServerName || "mcp"}: ${a.ToolName || "tool"}`, doing: `${String(a.ToolName || "tool").replace(/[_-]+/g, " ")} (${a.ServerName || "mcp"})` };
    case "ask_question": return null;
  }
  return { kind: "tool", line: `Used ${name}`, doing: `Using ${name}` };
}

function opencodeStep(name, input = {}) {
  const a = input && typeof input === "object" ? input : {};
  switch (String(name || "").toLowerCase()) {
    case "read": return { kind: "read", line: `Read ${short(a.filePath ?? a.file_path ?? a.path)}`, doing: `Reading ${base(a.filePath ?? a.file_path ?? a.path)}` };
    case "edit": return { kind: "edit", line: `Edited ${short(a.filePath ?? a.file_path ?? a.path)}`, doing: `Editing ${base(a.filePath ?? a.file_path ?? a.path)}` };
    case "write": return { kind: "edit", line: `Wrote ${short(a.filePath ?? a.file_path ?? a.path)}`, doing: `Writing ${base(a.filePath ?? a.file_path ?? a.path)}` };
    case "bash": {
      const cmd = String(a.command ?? "");
      const desc = a.description ? String(a.description) : "";
      const line = desc ? `${desc}: ${clip(cmd, 80)}` : `Ran ${clip(cmd, 80)}`;
      const wait = waitWords(cmd, desc);
      return { kind: "run", line, doing: wait ?? (desc || `Running ${cmdWords(cmd)}`), waiting: Boolean(wait) };
    }
    case "grep": return { kind: "search", line: `Searched for “${clip(a.pattern, 50)}”`, doing: `Searching for “${clip(a.pattern, 40)}”` };
    case "glob": return { kind: "search", line: `Looked for ${clip(a.pattern, 60)}`, doing: `Looking for ${clip(a.pattern, 40)}` };
    case "webfetch": return { kind: "web", line: `Opened ${clip(a.url, 80)}`, doing: `Reading ${host(a.url)}` };
    case "websearch": return { kind: "web", line: `Searched the web for “${clip(a.query, 60)}”`, doing: `Searching the web for “${clip(a.query, 40)}”` };
    case "task": return { kind: "agent", line: `Asked a helper: ${clip(a.description ?? a.prompt ?? "", 70)}`, doing: a.description ? `Waiting for helper: ${clip(a.description, 50)}` : "Waiting for a helper", waiting: true };
    case "todowrite": return { kind: "plan", line: "Updated its plan", doing: "Planning" };
  }
  return { kind: "tool", line: `Used ${name}`, doing: a.description ? clip(a.description, 60) : `Using ${name}` };
}

// The conversation in one log, built from LOG's records ({ off, kind, data }) in file order.
// Items (ids come from byte offsets, so they stay the same when earlier pages are added):
//   { kind: "user", id, text, from?, at, images, paths? }   { kind: "agent", id, text, at }
//   (images: how many were sent; paths: where the ones Claude Code read from files came from;
//   replyTo: the start of the message it answers)
//   { kind: "mark", id }  (a message of only reactions: ends the turn, shows nothing)
//   { kind: "news", id, at, ref, event, text }  (one line of task news Herdr told a Coordinator)
//   { kind: "tools", id, steps: [{ id, kind, line, out? }] }  (calls in a row, between texts;
//                                             out: where the call's result line is)
//   { kind: "ask", id, text, closed? }  (the agent's own question tool; closed once its dialog
//                                          is gone: "answered" | "dismissed"; "parked" while its card still waits and
//                                          the answer will come as a message)   { kind: "error", id, text }
// `doing` is what it does right now (the last call not answered yet), for the status line.
// `meta` is what the agent runs on, from its newest lines: { model, effort, speed, used, window }
// (used: tokens in its context window now; window: that window's size when the log says it;
// at: when the model was last named).
// The chat's markdown view draws a pipe table as a blank gap (the row below it never paints), so a table
// becomes one bullet per row: "- **first cell**: Header: cell; Header: cell". Fenced code is left alone.
function tablesToLists(text) {
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const isRule = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes("-");
  const lines = String(text).split("\n"), out = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*```/.test(l)) fence = !fence;
    if (!fence && l.includes("|") && i + 1 < lines.length && isRule(lines[i + 1]) && !isRule(l)) {
      const head = cells(l);
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const row = cells(lines[i]);
        const rest = row.slice(1).map((c, k) => (c ? `${head[k + 1] ?? ""}${head[k + 1] ? ": " : ""}${c}` : "")).filter(Boolean);
        out.push(`- **${row[0]}**${rest.length ? ": " + rest.join("; ") : ""}`);
        i++;
      }
      i--;
      continue;
    }
    out.push(l);
  }
  return out.join("\n");
}

export class Conversation {
  constructor(kind) {
    this.kind = kind;
    this.items = [];
    // Bumped whenever an earlier item or reaction is mutated in place so chat row caches invalidate.
    this.editGen = 0;
    this.replies = new Map();
    this.calls = new Map();
    this.open = new Map();
    this.doing = null;
    this.meta = {};
    // Reactions by message id: [{ emoji, by: "you" | "agent" }].
    this.reactions = new Map();
    // Calls that only wait, while open (`waiting`: the newest open call is one); and the jobs
    // the agent left running in the background, until their end is logged: { id (its call),
    // task (Claude Code's task id, once its result says), kind: "shell" | "monitor", label, cmd,
    // at } (core/bg-jobs.js checks they still run). `stops`: the agent's own TaskStop calls.
    this.waits = new Set();
    this.waiting = false;
    this.bg = [];
    this.stops = new Map();
    // Claude Code's own helpers (Agent/Task calls) by call id: { desc, done }. One launched to
    // run on its own is done when its task-notification comes.
    this.helpers = new Map();
    this.questions = new Map();
    // Claude Code's queue of what was typed while it works, in order: { id, raw, at, text?,
    // images? } (text only for the person's words; a job's end has a place too).
    this.queue = [];
  }

  push(item) {
    this.items.push(item);
  }

  // Tool calls in a row join the last item when it is a tools row.
  step(id, off, st, helper = null) {
    if (!st) return;
    const last = this.items[this.items.length - 1];
    const s = { id, kind: st.kind, line: st.line, count: st.count ?? 1, helper, ...(st.shell ? { shell: st.shell, at: st.at } : {}) };
    if (last?.kind === "tools") last.steps.push(s);
    else this.push({ kind: "tools", id: `t${off}`, steps: [s] });
    this.calls.set(id, s);
    this.open.set(id, st.doing);
    if (st.waiting) this.waits.add(id);
    if (st.bg) this.bg = [...this.bg.slice(-20), { id, ...st.bg, at: st.at ?? Date.now() }];
    if (this.open.size > 50) this.open.delete(this.open.keys().next().value);
    this.doing = st.doing;
    this.waiting = Boolean(st.waiting);
  }

  // The agent's own question, by its call id: once the call has its result the dialog is gone,
  // answered or not (`closed`: "answered" | "dismissed"), unless the card took it over ("parked").
  asked(id, item) {
    this.push(item);
    this.questions.set(id, item);
    if (this.questions.size > 20) this.questions.delete(this.questions.keys().next().value);
  }

  done(id, off) {
    const q = this.questions.get(id);
    if (q && q.closed == null) { q.closed = "dismissed"; this.editGen++; }
    const s = this.calls.get(id);
    if (s) {
      s.out = off;
      this.calls.delete(id);
      const lastSteps = this.items[this.items.length - 1]?.steps;
      if (!lastSteps || !lastSteps.includes(s)) this.editGen++;
    }
    this.waits.delete(id);
    if (!this.open.delete(id)) return;
    this.doing = this.open.size ? [...this.open.values()].pop() : null;
    this.waiting = this.open.size ? this.waits.has([...this.open.keys()].pop()) : false;
  }

  user(id, u) {
    this.waiting = false;
    // taken from the queue: it shows as said now
    const q = u?.text ? this.queue.findIndex((x) => x.text === u.text) : -1;
    if (q >= 0) this.queue.splice(q, 1);
    for (const r of u?.reactions ?? []) this.react("you", r);
    // Task news: an item per line, at the moment Herdr told it.
    (u?.news ?? []).forEach((n, i) => this.push({ kind: "news", id: `${id}:n${i}`, at: u.at, ...n }));
    // A card's outcome: a quiet line of its own, not a message from the person.
    (u?.cards ?? []).forEach((text, i) => this.push({ kind: "askend", id: `${id}:c${i}`, at: u.at, text }));
    // Only reactions: nothing to show, but the agent's turn before it is over (its actions and
    // pills stay while it answers, and its answer is a turn of its own).
    if (!u?.text && !u?.images) { if (u?.reactions?.length) this.push({ kind: "mark", id }); return; }
    // A reply names the message it answers. An old blockquote reply counts when it matches an
    // earlier message's start; else it stays a quote.
    let text = u.text, replyTo = u.replyTo ?? null;
    if (u.quoted && this.items.some((x) => (x.kind === "user" || x.kind === "agent") && x.text && names(x.text, u.quoted.slice(0, 60)))) {
      replyTo = u.quoted;
      text = u.rest;
    }
    this.push({ kind: "user", id, text, replyTo, from: u.from, at: u.at, images: u.images || 0 });
    this.doing = null;
  }

  // A change to Claude Code's queue: enqueue adds, dequeue takes the oldest, remove takes that
  // one (taken in mid-turn).
  queueOp(l, off) {
    const c = typeof l.content === "string" ? l.content : "";
    if (l.operation === "enqueue") {
      // its pictures are "[Image #1]" markers in the words there
      const images = (c.match(/\[Image #\d+\]/g) ?? []).length;
      const u = c && !c.includes("<task-notification>") ? claudeUser(c.replace(/\[Image #\d+\]\s*/g, "")) : null;
      if (u || images) this.queue.push({ id: `q${off}`, raw: c, at: time(l.timestamp), text: u?.text ?? "", images });
      else this.queue.push({ id: `q${off}`, raw: c, at: time(l.timestamp) });
      if (this.queue.length > 50) this.queue.shift();
    } else if (l.operation === "dequeue" || !c) this.queue.shift();
    else {
      const i = this.queue.findIndex((x) => x.raw === c);
      if (i >= 0) this.queue.splice(i, 1);
    }
  }

  // What the person typed that waits in the queue for the agent to take: [{ id, text, images, at }].
  queued() {
    return this.queue.filter((x) => x.text !== undefined);
  }

  // The helpers still running: [{ desc }]. One silent for three hours is taken as gone (its
  // session ended without telling).
  running() {
    const old = Date.now() - 3 * 3600000;
    return [...this.helpers.values()].filter((h) => !h.done && (!h.at || h.at > old));
  }

  // A call that left a job running in the background (its result named the task): a shell started
  // so, or one moved there mid-run, gets its task id.
  backgrounded(id, task) {
    const j = this.bg.find((x) => x.id === id);
    if (j) { j.task = task; return; }
    const s = this.calls.get(id);
    if (s?.shell) this.bg = [...this.bg.slice(-20), { id, task, ...s.shell, at: s.at ?? Date.now() }];
  }

  // A background job ended (by its call id or its task id): a shell, a watcher, a helper.
  ended(id, task) {
    if (id) { const h = this.helpers.get(id); if (h) h.done = true; }
    this.bg = this.bg.filter((j) => !(id && j.id === id) && !(task && j.task === task));
  }

  // Claude Code's note to the agent that a job ended (<task-notification>). A watcher's note of
  // one line it printed (no status) isn't an end.
  notified(text) {
    const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1];
    const task = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
    if (id || (task && /<status>/.test(text))) this.ended(id ?? null, /<status>/.test(text) ? task ?? null : null);
  }

  // What the person wrote to answer the agent, as their own message right after its question:
  // a question's answer in their words (an option picked on the card is not a message), or the
  // words that declined a request.
  answers(l, off) {
    const at = time(l.timestamp);
    const said = [];
    const r = l.toolUseResult;
    if (r && typeof r === "object" && r.answers && typeof r.answers === "object") {
      const qs = Array.isArray(r.questions) ? r.questions : [];
      for (const [q, a] of Object.entries(r.answers)) {
        const labels = (qs.find((x) => x?.question === q)?.options ?? []).flatMap((o) => {
          const l = String(o?.label ?? o).trim();
          return [l, l.replace(/\s*\(recommended\)\s*$/i, "")];
        });
        const picked = String(a ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        if (a && !(picked.length && picked.every((x) => labels.includes(x)))) said.push(String(a).trim());
      }
    }
    for (const b of l.message.content) {
      if (b?.type !== "tool_result") continue;
      // Its question got an answer: picked, written, or words from the chat (not dismissed).
      const q = this.questions.get(String(b.tool_use_id ?? ""));
      const c = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text ?? "").join("\n") : "";
      // The hook refused the call at once so the agent goes on (ask-deliver.py notice): the question is still open on its
      // card and the answer comes later as a message, so the call's result closes nothing.
      if (q && PARKED.test(c)) { if (q.closed !== "parked") { q.closed = "parked"; this.editGen++; } continue; }
      if (q && q.closed !== "answered") { q.closed = "answered"; this.editGen++; }
      const m = /wrote in the chat instead: ([\s\S]*)$/.exec(c);
      if (m && m[1].trim()) said.push(m[1].trim());
    }
    if (said.length) { this.waiting = false; this.push({ kind: "user", id: `ua${off}`, text: said.join("\n\n"), at, answer: true }); }
  }

  // A reaction lands on the latest message its `to` names: any message for the person's
  // reactions, the person's for the agent's.
  react(by, r) {
    const kinds = by === "you" ? ["agent", "user"] : ["user"];
    const target = [...this.items].reverse().find((x) => kinds.includes(x.kind) && x.text && names(x.text, r.to));
    if (!target) return;
    const list = (this.reactions.get(target.id) ?? []).filter((x) => !(x.by === by && x.emoji === r.emoji));
    if (r.on !== false) list.push({ emoji: r.emoji, by });
    this.reactions.set(target.id, list);
    this.editGen++;
  }

  // What the agent wrote, without its reaction and no-reply lines (those act instead).
  agentText(text) {
    const out = [];
    for (const line of String(text).split("\n")) {
      const a = tagOf(line);
      if (a?.react) this.react("agent", { emoji: a.react, to: a.to ?? "", on: true });
      // <no-reply> too (a Coordinator's answer to task news it has nothing to add to).
      else if (!(a && "no-reply" in a) && !/^<hc\s+no-reply\s*\/>/.test(line.trim()) && !/^<\/?no-reply\b/.test(line.trim())) out.push(line);
    }
    return tablesToLists(out.join("\n")).trim();
  }

  feed(records) {
    for (const r of records) {
      if (r.kind === "R") {
        if (r.data === "AGY_DONE") {
          const first = this.open.keys().next().value;
          if (first) this.done(first, r.off);
          continue;
        }
        const ids = r.data.split(" ").filter(Boolean);
        const async = ids.includes("ASYNC");
        const task = ids.find((x) => x.startsWith("TASK="))?.slice(5);
        for (const id of ids) {
          if (id === "ASYNC" || id.startsWith("TASK=")) continue;
          if (task) this.backgrounded(id, task);
          // A background call answered without a task id never started (cancelled, denied, failed): no job.
          else this.bg = this.bg.filter((j) => j.id !== id || j.task);
          // The agent stopped a job itself (TaskStop): gone once that call is answered.
          if (this.stops.has(id)) { this.ended(null, this.stops.get(id)); this.stops.delete(id); }
          // A helper that answered (not one launched to run on its own) is done.
          const h = this.helpers.get(id);
          if (h && !async) h.done = true;
          this.done(id, r.off);
        }
        continue;
      }
      if (r.kind === "N") {
        const [id, task] = r.data.split(" ").map((x) => (x === "-" ? null : x));
        this.ended(id ?? null, task ?? null);
        continue;
      }
      if (r.kind === "T") {
        // A call too big to send whole: its name and small fields ("file_path=…").
        const [name, ...fields] = r.data.split("\x1f");
        const input = Object.fromEntries(fields.map((f) => { const i = f.indexOf("="); let v = f.slice(i + 1); try { v = JSON.parse(`"${v.replace(/\\$/, "")}"`); } catch {} return [f.slice(0, i), v]; }));
        if (name) this.step(`big${r.off}`, r.off, claudeStep(name, input) ?? { kind: "tool", line: `Used ${name}`, doing: "Working" });
        continue;
      }
      const l = parse(r.data);
      if (!l || typeof l !== "object") continue;
      if (this.kind === "codex") this.codex(l, r.off); else if (this.kind === "agy") this.agy(l, r.off); else if (this.kind === "opencode") this.opencode(l, r.off); else this.claude(l, r.off);
    }
  }

  claude(l, off) {
    if (l.isSidechain) return;
    if (l.type === "queue-operation") { this.queueOp(l, off); return; }
    if (l.type === "user" && l.origin?.kind === "task-notification") {
      // A helper or a background job finished (Claude Code tells the agent so): it's done.
      const c = l.message?.content;
      this.notified(typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b?.text ?? "").join("\n") : "");
      return;
    }
    if (l.type === "user") {
      // After a message with images, Claude Code notes where each came from: the chat shows them.
      if (l.isMeta) {
        const c = l.message?.content;
        const texts = typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text) : [];
        const last = this.items[this.items.length - 1];
        for (const t of texts) {
          const m = /^\[Image: source: (.+)\]$/.exec(String(t ?? "").trim());
          if (m && last?.kind === "user") (last.paths ??= []).push(m[1]);
        }
        return;
      }
      if (l.isCompactSummary || l.isVisibleInTranscriptOnly) return;
      if (Array.isArray(l.message?.content) && l.message.content.some((b) => b?.type === "tool_result")) { this.answers(l, off); return; }
      if (l.origin?.kind && l.origin.kind !== "human") return;
      const u = claudeUser(l.message?.content);
      if (u) this.user(`u${off}`, { ...u, at: time(l.timestamp) });
    } else if (l.type === "attachment" && l.attachment?.type === "queued_command") {
      // A message typed while the agent was busy, taken in mid-turn.
      const a = l.attachment;
      // Or a job's end, read by the agent mid-turn.
      if (a.commandMode === "task-notification") { this.notified(String(a.prompt ?? "")); return; }
      if (a.commandMode !== "prompt" || (a.origin?.kind && a.origin.kind !== "human")) return;
      const u = claudeUser(a.prompt);
      if (u) this.user(`u${off}`, { ...u, at: time(a.timestamp ?? l.timestamp) });
    } else if (l.type === "assistant") {
      if (l.isApiErrorMessage) {
        const err = (l.message?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
        if (err) this.push({ kind: "error", id: `e${off}`, text: err });
        return;
      }
      const m = l.message ?? {};
      const id = String(m.id ?? l.uuid);
      if (m.model && m.model !== "<synthetic>") {
        const u = m.usage ?? {};
        const used = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
        this.meta = { ...this.meta, model: m.model, effort: l.perTurnEffort ?? this.meta.effort, speed: u.speed ?? this.meta.speed, used: used || this.meta.used, at: time(l.timestamp) };
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        const told = narration(l, b);
        if (b?.type === "thinking" && !told && !this.open.size) this.doing = "Thinking";
        const said = b?.type === "text" ? this.agentText(b.text ?? "") : told ? this.agentText(b.thinking) : "";
        if (said) {
          // One reply can be written over several lines with the same id.
          const prev = this.replies.get(id);
          if (prev && this.items[this.items.length - 1] === prev) prev.text += "\n\n" + said;
          else {
            const item = { kind: "agent", id: `a${off}`, text: said, at: time(l.timestamp) };
            this.replies.set(id, item);
            if (this.replies.size > 20) this.replies.delete(this.replies.keys().next().value);
            this.push(item);
          }
        } else if (b?.type === "tool_use") {
          if (b.name === "AskUserQuestion") {
            const qs = Array.isArray(b.input?.questions) ? b.input.questions : [];
            const text = qs.map((q) => q?.question).filter(Boolean).join("\n\n");
            if (text) this.asked(String(b.id), { kind: "ask", id: `q${off}`, text, at: time(l.timestamp) });
            this.open.set(b.id, "Asking you something");
            this.doing = "Asking you something";
          } else {
            if (b.name === "Agent" || b.name === "Task") this.helpers.set(String(b.id), { desc: String(b.input?.description ?? "a helper"), done: false, at: time(l.timestamp) });
            if (b.name === "TaskStop" || b.name === "KillShell") {
              this.stops.set(String(b.id), String(b.input?.task_id ?? b.input?.shell_id ?? ""));
              if (this.stops.size > 20) this.stops.delete(this.stops.keys().next().value);
            }
            const st = claudeStep(String(b.name ?? ""), b.input ?? {});
            if (st) st.at = time(l.timestamp) || Date.now();
            this.step(String(b.id), off, st, b.name === "Agent" || b.name === "Task" ? String(b.id) : null);
            if (b.name === "Bash" && ARTIFACT.test(String(b.input?.command ?? ""))) this.push({ kind: "artifact", id: `art${off}`, at: time(l.timestamp) });
          }
        }
      }
    }
  }

  codex(l, off) {
    const p = l.payload;
    if (!p || typeof p !== "object") return;
    if (l.type === "response_item") {
      if (p.type === "message" && p.role === "user") {
        const items = Array.isArray(p.content) ? p.content : [];
        const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
        const words = items.map((it, i) => {
          if (it?.type !== "input_text" || typeof it.text !== "string") return "";
          if (Array.isArray(kinds) && kinds.length === items.length) return kinds[i] === "user.text" ? it.text.trim() : "";
          return CODEX_INJECTED.test(it.text) ? "" : it.text.trim();
        }).filter(Boolean).join("\n\n");
        const u = words ? cleanUser(words) : null;
        if (u) this.user(`u${off}`, { ...u, at: time(l.timestamp) });
      } else if (p.type === "message" && p.role === "assistant") {
        const words = this.agentText((Array.isArray(p.content) ? p.content : []).filter((it) => it?.type === "output_text" && it.text?.trim()).map((it) => it.text.trim()).join("\n\n"));
        if (words) this.push({ kind: "agent", id: `a${off}`, text: words, at: time(l.timestamp) });
      } else if ((p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") && p.name !== "wait" && p.name !== "sleep") {
        const cid = String(p.call_id ?? p.id ?? `c${off}`);
        // Codex's own questions (Plan mode): answered in its terminal, shown here as asked.
        if (p.name === "request_user_input") {
          let a = p.arguments;
          try { a = typeof a === "string" ? JSON.parse(a) : a; } catch {}
          const text = (Array.isArray(a?.questions) ? a.questions : []).map((q) => [q?.question, ...(Array.isArray(q?.options) ? q.options.map((o) => `- ${o?.label ?? o}`) : [])].filter(Boolean).join("\n")).join("\n\n");
          if (text) this.asked(cid, { kind: "ask", id: `q${off}`, text, at: time(l.timestamp) });
          this.open.set(cid, "Asking you something");
          this.doing = "Asking you something";
          return;
        }
        const st = codexStep(String(p.name ?? "shell"), p.arguments ?? p.input ?? p.action);
        // Codex's helpers count as running until its turn ends (its log says no more).
        if (st?.spawn) this.helpers.set(cid, { desc: st.spawn, done: false, untilTurn: true });
        this.step(cid, off, st, st?.spawn ? cid : null);
        if (ARTIFACT.test(JSON.stringify(p.arguments ?? p.input ?? p.action ?? ""))) this.push({ kind: "artifact", id: `art${off}`, at: time(l.timestamp) });
      }
    } else if (l.type === "turn_context") {
      this.meta = { ...this.meta, model: p.model ?? this.meta.model, effort: p.effort ?? p.reasoning_effort ?? this.meta.effort, at: time(l.timestamp) };
    } else if (p.type === "token_count") {
      const i = p.info ?? {};
      const used = i.last_token_usage?.total_tokens;
      this.meta = { ...this.meta, used: used ?? this.meta.used, window: i.model_context_window ?? this.meta.window };
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      for (const h of this.helpers.values()) if (h.untilTurn) h.done = true;
      this.open.clear();
      this.waits.clear();
      this.waiting = false;
      this.doing = null;
    }
  }

  agy(l, off) {
    const at = time(l.created_at);
    if (l.type === "GENERIC") {
      // The hook refused the agent's question so its card could hold it: the card keeps it open (AGY_DONE then closes the call).
      const q = this.questions.get(this.open.keys().next().value);
      if (q && q.closed == null && PARKED.test(String(l.error ?? l.content ?? ""))) { q.closed = "parked"; this.editGen++; }
      return;
    }
    if (l.type === "USER_INPUT" && l.source === "USER_EXPLICIT") {
      let raw = String(l.content ?? "");
      const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
      if (req) raw = req[1];
      else raw = raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim();
      const u = cleanUser(raw);
      if (u) this.user(`u${off}`, { ...u, at });
      return;
    }
    if (l.type === "PLANNER_RESPONSE") {
      if (l.model) {
        const used = (l.input_tokens ?? 0) + (l.cache_read_tokens ?? 0) + (l.output_tokens ?? 0);
        this.meta = { ...this.meta, model: l.model, used: used || this.meta.used, at };
      }
      const calls = Array.isArray(l.tool_calls) ? l.tool_calls : [];
      if (l.thinking && !calls.length && !l.content && !this.open.size) this.doing = "Thinking";
      if (l.content) {
        const words = this.agentText(l.content);
        if (words) this.push({ kind: "agent", id: `a${off}`, text: words, at });
      }
      for (let i = 0; i < calls.length; i++) {
        const c = calls[i];
        if (!c || typeof c !== "object") continue;
        const cid = `agy-${l.step_index ?? off}-${i}`;
        if (c.name === "ask_question") {
          const qs = agyArg(c.args?.questions);
          const text = (Array.isArray(qs) ? qs : []).map((q) => q?.question).filter(Boolean).join("\n\n");
          if (text) this.asked(cid, { kind: "ask", id: `q${off}-${i}`, text, at });
          this.open.set(cid, "Asking you something");
          this.doing = "Asking you something";
          continue;
        }
        const st = agyStep(String(c.name ?? "tool"), c.args ?? {});
        if (st) st.at = at || Date.now();
        this.step(cid, off, st);
        if (c.name === "run_command" && ARTIFACT.test(String(agyArg(c.args?.CommandLine) ?? ""))) {
          this.push({ kind: "artifact", id: `art${off}-${i}`, at });
        }
      }
      if (!calls.length && l.content) {
        this.open.clear();
        this.waits.clear();
        this.waiting = false;
        this.doing = null;
      }
    }
  }

  opencode(l, off) {
    const p = l.part;
    if (!p || typeof p !== "object") return;
    const at = Number(l.at) || 0;
    const pid = String(l.pid ?? off);
    if (l.role === "user") {
      if (p.type !== "text" || typeof p.text !== "string") return;
      if (this.replies.has(`u:${pid}`)) return;
      const u = cleanUser(p.text);
      if (u) {
        this.replies.set(`u:${pid}`, true);
        this.user(`u${off}`, { ...u, at });
      }
      return;
    }
    if (l.model) this.meta = { ...this.meta, model: l.model, at };
    if (p.type === "reasoning") {
      if (!this.open.size) this.doing = "Thinking";
    } else if (p.type === "text" && typeof p.text === "string") {
      const words = this.agentText(p.text);
      if (!words) return;
      const prev = this.replies.get(`a:${pid}`);
      if (prev) {
        prev.text = words;
      } else {
        const item = { kind: "agent", id: `a${off}`, text: words, at };
        this.replies.set(`a:${pid}`, item);
        if (this.replies.size > 60) this.replies.delete(this.replies.keys().next().value);
        this.push(item);
      }
    } else if (p.type === "tool") {
      const cid = String(p.callID ?? pid);
      const st = p.state ?? {};
      if (!this.calls.has(cid)) {
        const step = opencodeStep(p.tool, st.input);
        if (step) step.at = at || Date.now();
        this.step(cid, off, step);
        if (String(p.tool).toLowerCase() === "bash" && ARTIFACT.test(String(st.input?.command ?? ""))) {
          this.push({ kind: "artifact", id: `art${off}`, at });
        }
      }
      if (st.status === "completed" || st.status === "error") this.done(cid, off);
    } else if (p.type === "step-finish") {
      const tok = p.tokens ?? {};
      const used = tok.total ?? ((tok.input ?? 0) + (tok.output ?? 0) + (tok.cache?.read ?? 0));
      if (used) this.meta = { ...this.meta, used, at };
      if (p.reason === "stop") {
        this.open.clear();
        this.waits.clear();
        this.waiting = false;
        this.doing = null;
      }
    }
  }
}

// Turns LOG's output into its header line and records.
export function records(stdout) {
  const lines = stdout.split("\n");
  const head = lines.shift() ?? "";
  const out = [];
  for (const line of lines) {
    const a = line.indexOf("\t");
    if (a < 1 || line[0] === "#") continue;
    const b = line.indexOf("\t", a + 1);
    if (b < 0) continue;
    out.push({ off: Number(line.slice(0, a)), kind: line.slice(a + 1, b), data: line.slice(b + 1) });
  }
  return { head: head.trim().split(" "), records: out };
}

// A tool's output from the line LOG's `results` sent back for it (possibly cut at 64 KB):
// its first few lines.
export function resultText(line, id) {
  let text = null;
  const l = parse(line);
  if (l) {
    const c = l.message?.content;
    if (Array.isArray(c)) {
      const b = c.find((x) => x?.type === "tool_result" && x.tool_use_id === id) ?? c.find((x) => x?.type === "tool_result");
      const v = b?.content;
      text = typeof v === "string" ? v : Array.isArray(v) ? v.map((x) => x?.text ?? "").join("\n") : null;
    }
    const o = l.payload?.output;
    if (text === null && o !== undefined) text = typeof o === "string" ? o : String(o?.output ?? o?.content ?? JSON.stringify(o));
    // What LOG's `results` sends back for an OpenCode part: {"content": "..."}.
    if (text === null && typeof l?.content === "string") text = l.content;
  } else {
    // Cut short: take the first string after its content key, up to the cut.
    const m = /"(?:content|text|output)":"((?:[^"\\]|\\.)*)/.exec(line);
    if (m) { try { text = JSON.parse(`"${m[1].replace(/\\[^"]{0,5}$/, "")}"`); } catch { text = m[1]; } }
  }
  if (text === null) return null;
  const rows = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  const shown = rows.slice(0, 8).map((r) => (r.length > 160 ? r.slice(0, 159) + "…" : r));
  if (rows.length > 8) shown.push(`… ${rows.length - 8} more lines`);
  return shown.join("\n").trim() || "(no output)";
}

// The open row's summary: "Read 3 files, ran 2 commands".
export function summary(steps) {
  const n = {};
  for (const s of steps) n[s.kind] = (n[s.kind] ?? 0) + (s.count ?? 1);
  const say = (k, one, many) => n[k] ? (n[k] === 1 ? one : many.replace("#", n[k])) : null;
  const parts = [
    say("read", "read a file", "read # files"),
    say("edit", "edited a file", "edited # files"),
    say("run", "ran a command", "ran # commands"),
    say("search", "searched", "searched # times"),
    say("web", "looked on the web", "looked on the web # times"),
    say("agent", "asked a helper", "asked # helpers"),
    say("plan", "updated its plan", "updated its plan"),
    say("tool", "used a tool", "used # tools"),
  ].filter(Boolean);
  const s = parts.join(", ");
  return s ? s[0].toUpperCase() + s.slice(1) : "Worked";
}

