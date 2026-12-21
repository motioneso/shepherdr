#!/bin/sh
# Claude Code's PermissionRequest hook (in ~/.claude/settings.json): lets the person answer a
# permission, a question (AskUserQuestion) or a plan (ExitPlanMode) on the agent's chat card.
#
# Antigravity CLI (agy) calls this same script as a PreToolUse hook for ask_question; agy-ask.py turns its
# payload into the request below and its refusal into agy's own format. Nothing after that differs.
#
# A question (AskUserQuestion) never blocks the agent. The hook files it for a card (chat open or
# not), starts a keeper that outlives it (this script with --keep) and at once refuses the tool
# call with a note that the question is on the card, so the agent goes on. The keeper holds the
# card until the person answers or dismisses it, then sends the answer to the agent as a message
# from the person that names the question (ask-deliver.py). If the agent has stopped by then, the
# card's quiet line carries the answer and says so. Anything else does
# nothing (no decision, so Claude shows its own prompt in the terminal) unless it runs in a
# Herdr terminal ($HC_TERMINAL_ID) whose chat is showing right now: the chat mod touches
# data/chat-asks/open/<terminal> every few seconds while it is open. Either way it leaves the request
# in data/chat-asks/req/ and waits for the chat's answer in data/chat-asks/ans/, which it
# prints as it is: the hook's decision, or nothing (answer in the terminal). Any error, the
# chat closing, or no answer in time also means no decision. It never decides by itself.
#
# Claude keeps this hook running when its prompt is answered elsewhere (typed in the terminal,
# by another agent's `hc send`), so the hook watches for that itself: once Claude's own status
# (OSC 7501, `hc get`) has been blocked and isn't any more, or the terminal ended, Claude no
# longer waits on it. It leaves what happened in data/chat-asks/end/<id> ("Answered in the
# terminal", from Claude's log when it can tell) for the chat's card, then goes, so every copy
# (the card, Needs you, the counts) closes at once.

# Agents can start with a PATH that lacks ~/.local/bin, where hc lives.
# Append rather than prepend so an explicit hc earlier on PATH still wins.
PATH="$PATH:$HOME/.local/bin"; export PATH

t="${HC_TERMINAL_ID:-}"
[ -n "$t" ] || exit 0
case "$t" in */*|*..*) exit 0 ;; esac
d="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/chat-asks"
flag="$d/open/$t"

# The chat's flag was touched in the last 15 seconds.
fresh() {
  m=$(stat -c %Y "$flag" 2>/dev/null || stat -f %m "$flag" 2>/dev/null) || return 1
  [ $(( $(date +%s) - m )) -le 15 ]
}
id="$t.$(date +%s).$$"
here=$(cd "$(dirname "$0")" && pwd)
req="$d/req/$id.json"
ans="$d/ans/$id.json"
end="$d/end/$id"
done_() { rm -f "$req" "$req.tmp" "$ans"; exit 0; }
# Over without a decision from here: why, for the card's quiet line, then go.
ended() { printf '%s\n' "$1" > "$end.tmp" 2>/dev/null && mv "$end.tmp" "$end" 2>/dev/null; done_; }
# Claude stops the hook itself when its prompt is refused or interrupted in the terminal.
trap 'ended "$(how declined)"' TERM INT HUP
mkdir -p "$d/req" "$d/ans" "$d/end" "$d/new" 2>/dev/null || exit 0
find "$d/end" -type f -mmin +1440 -delete 2>/dev/null

# The keeper: the request is in $d/new/ (named by $2); it takes the id with its own pid, so the
# cards see it as running for as long as the question is open (a week at most).
if [ "$1" = --keep ]; then
  trap 'ended "The card was closed"' TERM INT
  trap '' HUP
  mv "$2" "$req" 2>/dev/null || exit 0
  # Delivery (and what the card shows after) is the keeper's, whoever answered.
  watch=0
  command -v hc >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 && watch=1
  # live; closed (removed, or ended by a tab closing or hc kill); gone (its program exited, or a server stop that
  # may resume it); or empty when hc can't say
  status() {
    hc get "$t" --json 2>/dev/null | jq -r 'if .state == "live" then "live" elif .error.kind == "not_found" or .reason == "killed" then "closed" elif .state then "gone" else "" end' 2>/dev/null
  }
  every="${ASK_KEEP_EVERY:-33}"
  case "$every" in ''|*[!0-9]*|0) every=33 ;; esac
  i=0; gone=0; closed=0; limit=2016000
  while [ "$i" -lt "$limit" ]; do
    if [ -f "$ans" ]; then
      # a card writes its answer in place: let a slow write finish
      sleep 0.3
      # background + wait, so a TERM reaches the trap while a blocked agent keeps the send waiting
      python3 "$here/ask-deliver.py" send "$req" "$ans" "$end" 2>>"$d/deliver.log" &
      dp=$!
      wait "$dp"
      kill "$dp" 2>/dev/null
      done_
    fi
    [ -f "$req" ] || exit 0
    # Every 10 s. A closed terminal (two looks in a row) closes the card: nobody is left to hear the answer.
    # One that ended otherwise leaves its card up for a day (the person may still answer, and the answer stays
    # on the card's line), then it closes; back live, it gets its week again.
    if [ $((i % every)) = 0 ] && [ "$watch" = 1 ]; then
      st=$(status)
      if [ "$st" = closed ]; then
        closed=$((closed + 1))
        [ "$closed" -ge 2 ] && ended "Its terminal closed"
      else
        closed=0
      fi
      if [ "$st" = gone ] && [ "$gone" = 0 ]; then
        gone=1
        [ $((i + 288000)) -lt 2016000 ] && limit=$((i + 288000))
      elif [ "$st" = live ] && [ "$gone" = 1 ]; then
        gone=0
        limit=2016000
      fi
    fi
    sleep 0.3
    i=$((i + 1))
  done
  ended "$([ "$gone" = 1 ] && echo "Agent stopped" || echo "No answer in a week")"
fi

cat > "$req.tmp" 2>/dev/null || done_
watch=0
command -v hc >/dev/null 2>&1 && command -v jq >/dev/null 2>&1 && watch=1
q=0
grep -q '"tool_name" *: *"AskUserQuestion"' "$req.tmp" 2>/dev/null && q=1
# Antigravity (agy) PreToolUse for ask_question: filed as the same request and answered in agy's own words.
# Any other agy call, or no python3, is no decision (agy goes on and shows its own prompt).
agy=0
if grep -q '"hookEventName" *: *"PreToolUse"' "$req.tmp" 2>/dev/null && grep -q '"toolCall"' "$req.tmp" 2>/dev/null; then
  { command -v python3 >/dev/null 2>&1 && python3 "$here/agy-ask.py" convert "$req.tmp" 2>/dev/null; } || done_
  agy=1; q=1
fi

# A question does not wait: the keeper holds its card, and the agent hears so at once.
if [ "$q" = 1 ] && command -v python3 >/dev/null 2>&1; then
  n="$d/new/$$.json"
  mv "$req.tmp" "$n" 2>/dev/null || done_
  if [ "$agy" = 1 ]; then note=$(python3 "$here/agy-ask.py" notice "$n" 2>/dev/null)
  else note=$(python3 "$here/ask-deliver.py" notice "$n" 2>/dev/null); fi
  [ -n "$note" ] || { rm -f "$n"; exit 0; }
  if command -v setsid >/dev/null 2>&1; then
    setsid sh "$here/ask-hook.sh" --keep "$n" >/dev/null 2>&1 </dev/null &
  else
    nohup sh "$here/ask-hook.sh" --keep "$n" >/dev/null 2>&1 </dev/null &
  fi
  # The card is filed before the agent goes on (the keeper moves the request out of new/).
  w=0
  while [ -f "$n" ] && [ "$w" -lt 50 ]; do sleep 0.1; w=$((w + 1)); done
  [ -f "$n" ] && { rm -f "$n"; exit 0; }
  printf '%s\n' "$note"
  exit 0
fi
# A question waits whether or not a chat shows, when this hook can see it answered in the
# terminal (hc and jq); anything else only while a chat shows.
held() { { [ "$q" = 1 ] && [ "$watch" = 1 ]; } || fresh; }
held || done_
mv "$req.tmp" "$req" 2>/dev/null || done_

# Claude's own status now: blocked, working, idle, done; "gone" once the terminal ended.
status() {
  hc get "$t" --json 2>/dev/null | jq -r 'if .state == "live" then (.status | if type == "object" then .state else . end) // "" else "gone" end' 2>/dev/null
}
# How the prompt went, from Claude's log: the tool call this asks about and its result there
# (a refusal's result is written at once; an allowed call's only once it has run). $1: what
# no result there yet means.
how() {
  sleep 0.5
  r=$(python3 "$(dirname "$0")/ask-end.py" "$req" 2>/dev/null)
  case "${r:-$1}" in
    declined) echo "Declined or interrupted in the terminal" ;;
    *) echo "Answered in the terminal" ;;
  esac
}
armed=0

# Up to 30 minutes (the hook's timeout in settings.json is the same).
i=0
while [ "$i" -lt 6000 ]; do
  if [ -f "$ans" ]; then
    cat "$ans" 2>/dev/null
    done_
  fi
  held || done_
  if [ "$watch" = 1 ]; then
    case "$(status)" in
      blocked) armed=1 ;;
      gone) ended "Agent stopped" ;;
      working|idle|done) [ "$armed" = 1 ] && ended "$(how answered)" ;;
    esac
  fi
  sleep 0.3
  i=$((i + 1))
done
ended "No answer here in 30 minutes; it waits in the terminal"
