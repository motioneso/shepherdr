# Board Accuracy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "Needs you" holds a task only when the person must act; every other stop goes to the space's Assistant as news.

**Architecture:** Both status rules (core/tasks.js `place()`, herdr_task/agents.py `task_status()`) gain an Assistant-only result ("aside") beside the Needs-you kinds, read three new task fields (`question`, `bg_busy`, `no_assistant`) and are pinned by one shared cases file. herdr-task gains an `ask` command. The scheduler tick stamps `bg_busy` from the process table. news.py turns asides into Assistant-only events, stamps `no_assistant`, and tells each reason once.

**Tech Stack:** Python 3 stdlib (herdr-task zipapp), JavaScript ES modules (bun:test), TypeScript service/web.

**Spec:** docs/superpowers/specs/2026-11-06-board-accuracy-design.md

## Global Constraints

- Both rules change in the same commit and pass the same cases file, `core/task-status.cases.json` (pattern: core/back-to-work.cases.json).
- Shared core files are edited at the source (`core/*.js`, `lib/*.js`), then `bin/sync-shared`. `bin/sync-shared --check` exits 0 at every commit.
- Checks before every commit: `bin/sync-shared --check`, `python3 -m unittest discover -s test`, `bun test service core web`.
- Needs-you kinds: `asks` (agent status "blocked": permission, plan, question box, signed out), `question` (flagged with `ask`). Nothing else, except the no-Assistant fallback.
- Aside kinds (board section "working", Assistant told): `idle`, `stopped`, `attention`, `provider`.
- Every Needs-you kind outranks every aside kind.
- `BG_BUSY_MS = 150_000` (rule), `NEWS_BG_GRACE_MS = 10 * 60000` (news).
- Never run herdr-app or herdr-task against the real home for a try. Tests use mocks and tempfile (AGENTS.md).
- No README change. No release. Merges are local.

## Review Focus

1. A task whose space has no Assistant must show Needs you for every aside kind. Covered in Task 1 cases and Task 4 `test_no_assistant_stamps_and_falls_back`.
2. A question asked while the agent is mid-turn must stay up after that turn ends, and clear only on the next turn. Covered in Task 1 cases `question_survives_its_own_turn_end`.
3. The person's own dev server or shell in a task's folder must never make it look busy. Covered in Task 3 `test_person_shell_in_folder_not_busy`.
4. Upgrading must not replay a burst of old news or silence a real Needs you. Covered in Task 4 `test_upgrade_first_pass_tells_nothing`.
5. Saved automations and Autopilot listening for "needs-you" or "failed" must keep firing for the cases that still use those names. Covered in Task 4 `test_failed_event_kept_for_stopped`.

## Data on the task record

| Field | Set by | Shape |
|---|---|---|
| `question` | `herdr-task ask` | `{"text": str, "at": ms, "turns": {address: int}}` |
| `bg_busy` | tick `bg_pass()`, Ranger's watcher | ms timestamp |
| `no_assistant` | `news_pass()` | `true` when the task's space has no live Assistant, else absent |

---

### Task 1: The status rule, both copies

**Files:**
- Create: `core/task-status.cases.json`
- Modify: `core/tasks.js:66-103` (`place()`), `core/needs.js` (`REASONS`), `mods/tasks/bin/herdr_task/agents.py:58-100` (`task_status()`), `mods/tasks/bin/herdr_task/output.py:14-30` (`view()`)
- Test: `core/tasks.test.js`, `test/test_herdr_task.py` (new class `TaskStatusCases`)

**Interfaces:**
- Produces (Python): `task_status(task, live) -> (status, needs, why)`, unchanged shape. New `status_aside(task, live) -> (status, needs, why, aside)`, where `aside` is one of `"idle" | "stopped" | "attention" | "provider" | None`. `task_status` returns its first three. `question_answered(task, live) -> bool`. `BG_BUSY_MS = 150_000`.
- Produces (JS): `place()` result gains `aside` (same values, `null` when none). Exports `questionAnswered(task, live)` and `BG_BUSY_MS`.
- Produces: `view()` dict gains `"aside"`. For `aside == "idle"`, `v["why"]` is the agent's last words, computed as for `reply` today (`output.py:26-28`).
- Produces: `REASONS.flagged`, the default text when a question has none: "Question for you".

- [ ] **Step 1: Write the cases file.** Each case is `{name, task, live, expect: {section, needs, aside}}`, with `now` at top level. Required cases (task fields beyond `id` and `state: "running"` shown):
  - `blocked_needs_you`: live `[{t1, blocked}]` → `needs/asks/null`
  - `blocked_outranks_attention`: `attention: "Checks failing"`, live blocked → `needs/asks/null`
  - `flagged_question`: `question: {text: "Ship to prod?", at: now-1000, turns: {t1: 3}}`, live `[{t1, idle, turn 3}]` → `needs/question/null`
  - `question_survives_its_own_turn_end`: question turns `{t1: 3}`, live `[{t1, idle, turn 3}]` → `needs/question` (the asking turn ended; no reply yet)
  - `question_answered`: question turns `{t1: 3}`, live `[{t1, working, turn 3}]` → `working/null/null`
  - `idle_goes_aside`: live `[{t1, idle}]`, started long ago → `working/null/idle`
  - `stopped_goes_aside`: no live, not starting → `working/null/stopped`
  - `attention_goes_aside`: `attention: "It conflicts with the base branch."`, live idle → `working/null/attention`
  - `provider_over_goes_aside`: `retry: {address: t1, over: true, reason: "Out of allowance"}`, live idle → `working/null/provider`
  - `signed_out_needs_you`: `retry: {address: t1, over: true, reason: "Signed out"}`, live idle → `needs/provider/null`
  - `bg_busy_working`: `bg_busy: now-60000`, live idle → `working/null/null`
  - `bg_busy_stale`: `bg_busy: now-200000`, live idle → `working/null/idle`
  - `no_assistant_idle`: `no_assistant: true`, live idle → `needs/reply/null`
  - `no_assistant_stopped`: `no_assistant: true`, no live → `needs/stopped/null`
  - `no_assistant_attention`: `no_assistant: true`, attention set, live idle → `needs/attention/null`
  - `no_assistant_provider`: `no_assistant: true`, retry over → `needs/provider/null`
  - `ready_stays_ready`: `state: "ready"`, live idle → `ready/null/null`
  - `flagged_on_ready`: `state: "ready"`, question with turns `{t1: 5}`, live `[{t1, idle, turn 5}]` → `needs/question/null`

- [ ] **Step 2: Load the cases in both test files and run them.** JS: a new `describe("shared task-status cases")` that loops the file through `at()` and checks `toMatchObject(expect)`. Python: `TaskStatusCases.test_cases` loops it through `status_aside()` with `agents.now` patched to the file's `now`. Update existing tests that assert `needs: "reply"` or `"stopped"` without `no_assistant` (core/tasks.test.js test "an idle live agent waits for a reply...", the attention/provider test) to the new results.

Run: `bun test core/tasks.test.js` then `python3 -m unittest discover -s test -p test_herdr_task.py`
Expected: FAIL on the new cases.

- [ ] **Step 3: Implement the order in both rules.** One decision list, top wins:
  1. `restart_paused` → queued (as now)
  2. not running/ready → its state (as now)
  3. any live agent `blocked` → `needs/asks`, why = flagged question text if set, else `task.waits`, else `REASONS.question`
  4. `question` set and not `question_answered` → `needs/question`, why = `fit(question.text)` or `REASONS.flagged`
  5. `attention` → aside `attention`, why = the attention text
  6. retry over with reason `REASONS.signedOut` ("Signed out", `provider.py:40`) → `needs/provider`; other retry over → aside `provider`, why = retry reason; retry not over → working, `retryLine` (as now)
  7. `busyAgain` → working "Working again" (as now)
  8. state ready → ready/merging (as now)
  9. any agent not idle/done → working; `starting()` → working (as now)
  10. live and `now - bg_busy < BG_BUSY_MS` → working, why "Waiting on a background run"
  11. live → aside `idle`, why `null` on the board
  12. no live → aside `stopped`, why `REASONS.stopped`

  An aside with `task.no_assistant` true becomes Needs you with today's kind instead: idle→`reply`, stopped→`stopped`, attention→`attention`, provider→`provider`. Its `why` follows the same rules as today.

  `question_answered(task, live)`: true when any non-reviewer live agent has status `working` and `turn >= question.turns[address]`. This mirrors `busy_again()`. The `ask` command stores turns with `ready_turns()`, so the asking turn itself never counts.

- [ ] **Step 4: `view()` passes `aside` through, and fills `why` for idle with the last words.**
- [ ] **Step 5: Run `bin/sync-shared`, then all three checks.** Expected: all pass, and `--check` exits 0.
- [ ] **Step 6: Commit.** `feat(tasks): Needs you only for what the person must do; asides for the Assistant`

### Task 2: The ask command

**Files:**
- Modify: `mods/tasks/bin/herdr_task/cli.py` (beside `status`, line ~224), `mods/tasks/bin/herdr_task/commands.py` (new `cmd_ask` beside `cmd_status:456`; `cmd_ready:274` clears `question`), `mods/tasks/bin/herdr_task/tick.py` (`tick_store()`: drop an answered question)
- Test: `test/test_herdr_task.py`, new class `AskCommand`

**Interfaces:**
- Consumes: `ready_turns(live)`, `question_answered(task, live)` (Task 1), `live_agents`, `detail`, `agent_running`.
- Produces: `herdr-task ask <id> "<text>"` and `herdr-task ask <id> --clear`. With `--json` it prints `{"ok": true, "task": ref, "question": text|null}`.

- [ ] **Step 1: Write the failing tests.**
  - `test_ask_sets_question`: on a running task with live `[{t1, working, turn 4}]`, the task gets `question == {"text": "Ship to prod?", "at": <clock>, "turns": {"t1": 5}}`.
  - `test_ask_refused_unless_running_or_ready`: queued → error exit, no field written.
  - `test_ask_clear_removes`: `--clear` pops `question`.
  - `test_ready_clears_question`: `cmd_ready` on a flagged task leaves no `question`.
  - `test_tick_drops_answered_question`: `question.turns {t1: 5}`, live `[{t1, working, turn 5}]`, one tick → no `question`.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement `cmd_ask(args)`** in the `cmd_status` pattern (`open_store`, `s.find`, state check, `s.dirty = True`). Text is required unless `--clear`. Help: "the task's agent (or its Assistant) has a question only the person can answer: ask 4 \"Ship to prod?\"".
- [ ] **Step 4: Run all three checks.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(herdr-task): ask flags a question for the person`

### Task 3: Background runs stamp bg_busy

**Files:**
- Modify: `mods/tasks/bin/herdr_task/tick.py` (port `proc_table`, `is_agent`, `worktree_busy`, `bg_pass` from `git diff main xbmx-local -- mods/tasks/bin/herdr_task/tick.py`, then change as below)
- Test: `test/test_herdr_task.py`, new class `BackgroundRuns`

**Interfaces:**
- Consumes: `SHELLS` (`base.py:19`), live agent pid at `detail(k)["foreground"]["pid"]`.
- Produces: `proc_table() -> {pid: (ppid, name, cwd)}`. `run_busy(agent_pids: set[int], root: str | None, table) -> bool`. `bg_pass(s, t, table)` sets `t["bg_busy"] = now()` and `s.dirty` when busy.

- [ ] **Step 1: Write the failing tests** against hand-built tables:
  - `test_shell_under_agent_busy`: agent 100 (claude) → bash 101 → `true`
  - `test_program_under_agent_shell_busy`: 100 → bash 101 → pytest 102 → `true`
  - `test_agent_helper_not_busy`: 100 → node 103 (MCP server, no shell between) → `false`
  - `test_detached_in_worktree_busy`: ppid 1, cwd inside root → `true`
  - `test_detached_outside_worktree_not_busy`: ppid 1, cwd elsewhere → `false`
  - `test_person_shell_in_folder_not_busy`: root `None`, a bash and a vite under the person's own login shell (not under 100) with cwd in the folder → `false`
  - `test_no_worktree_uses_descendants_only`: root `None`, 100 → bash 101 → `true`
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement `run_busy`.** A process counts when it is a shell whose parent is an agent pid, or it descends from such a shell. A detached process also counts when `root` is set, its cwd is under `root`, and its parent chain reaches pid 1 or a `systemd` user manager without passing an agent. `tick_store` calls `bg_pass` for running tasks with a live agent. It reads `proc_table()` at most once per pass, and only on Linux (`/proc` exists).
- [ ] **Step 4: Run all three checks.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(tick): an agent's background run keeps its task Working`

### Task 4: News for the Assistant, told once

**Files:**
- Modify: `mods/tasks/bin/herdr_task/news.py` (`news_state`, `news_line`, `news_pass`), `core/autopilot.js:28` (event list; sync to its copies), `core/chat-view.js:185,224` (event styling), `mods/tasks/bin/herdr_task/automations.py:38-39,366-370` (event names), `service/compat.ts:79`
- Test: `test/test_herdr_task.py`, new class `BoardNews` (reuse `RestartPause`'s mocks: fake clock, `news_send`, `coordinator_in`)

**Interfaces:**
- Consumes: `view()["aside"]` (Task 1), `coordinator_in(space)` (`launch.py:484`).
- Produces: events. `needs-you` covers `asks`, `question` and every no-Assistant fallback. `failed` covers stopped, provider over, and "Couldn't start". New `idle` and `attention` events. Line texts: `"{ref} went idle: {why} ({title})"` and `"{ref} needs a look: {why} ({title})"`.

- [ ] **Step 1: Write the failing tests.**
  - `test_idle_tells_assistant_not_person`: idle aside → one `idle` line, the task never shows Needs you.
  - `test_failed_event_kept_for_stopped`: stopped aside → one `failed` line.
  - `test_bg_grace_silences_idle`: idle with `bg_busy` 5 min old → no line; 11 min old → one `idle` line.
  - `test_told_once`: the same reason over 5 passes → one line. After ready, then the same reason → one more line.
  - `test_no_assistant_stamps_and_falls_back`: `coordinator_in` returns `None` → `no_assistant` is True on the task and the status is Needs you. The Assistant comes back → the field is removed on the next pass.
  - `test_upgrade_first_pass_tells_nothing`: a `.news.json` without `"v": 2` → the first pass sends nothing and writes `"v": 2`.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement.** Port the installed override's "told" logic and bg grace (the hunks at installed news.py lines 37, 142-146, 159-164 and 167-168). The installed file is at `~/.config/herdr-app/mods/tasks/bin/herdr_task/news.py`; read it, never write it. Look up `coordinator_in` once per space per pass. Stamp or pop `no_assistant` on each running or ready task (`s.write` only). Add `idle` and `attention` wherever `needs-you` and `failed` are listed as events.
- [ ] **Step 4: Run `bin/sync-shared`, then all three checks.** Expected: PASS.
- [ ] **Step 5: Commit.** `feat(news): asides go to the Assistant, each reason told once`

### Task 5: Role templates and screens

**Files:**
- Modify: `templates/worker.md:9`, `templates/assistant.md` (lines 37, 66, 71 and the news section), `lib/inbox.js:204-239,302` (source, then sync), `mods/tasks/main.js:630-634`, `service/compat.ts:369,391-394`
- Test: `test/test_repo.py` (template text checks), `core/tasks.test.js` or the inbox's existing tests

**Interfaces:**
- Consumes: the `ask` command (Task 2), the event names (Task 4), `aside` (Task 1).

- [ ] **Step 1: Write the failing tests.**
  - `test_worker_template_names_ask`: worker.md mentions `herdr-task ask`.
  - `test_assistant_template_handles_asides`: assistant.md names the `idle`, `failed` and `attention` events and the `ask` command.
  - An inbox test: a task with `aside: "idle"` and section working adds no inbox row and no Needs-you count.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Edit the templates.**
  - worker.md: when the question is for the person, run `herdr-task ask` too. needs-ben is optional.
  - assistant.md, on `idle`: read its last words, then answer or nudge it. If only the person can answer, run `herdr-task ask`.
  - assistant.md, on `failed` and `attention`: fix what you can. For what only the person can fix (billing, sign-in, a decision), run `herdr-task ask`. The CLAUDE.md needs-ben rule still applies.
- [ ] **Step 4: Check every Needs-you counter.** Grep for the needs kinds and `section === "needs"` across `lib/`, `mods/`, `service/` and `web/`. Confirm that aside tasks are never counted, and that the fallback kinds still are. List what you checked in the commit message.
- [ ] **Step 5: Run `bin/sync-shared`, then all three checks.** Expected: PASS.
- [ ] **Step 6: Commit.** `feat(templates,inbox): agents ask with herdr-task ask; asides never count as Needs you`

### After Task 5 (coordinator, not a builder)

- Whole-branch review.
- Merge into main locally. Rebase xbmx-local, dropping its bg_busy and news-grace hunks.
- Install on xbmx and copy the changed window files to the Mac.
- Run the spec's live check with throwaway agents: idle mid-task, ask, background run, permission prompt.
