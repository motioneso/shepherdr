# Restart button fixes

Fix round after the final whole-branch review of the restart button.

- Spec: `docs/superpowers/specs/2026-11-06-restart-button-design.md`
- Plan it fixes: `docs/superpowers/plans/2026-11-06-restart-button.md`
- Branch: every task starts from and lands on `restart-button`

## Global constraints

- Tests: `python3 -m unittest discover -s test` and `bin/sync-shared --check` must pass. Web tasks also run `bunx tsc` and the web tests (see `docs/develop.md`).
- New tests go in `test/test_restart.py` (Python) or beside the web code.
- Never start a real restart, never run `herdr-task restart start` against live agents, never reboot. Tests only.
- Never run herdr-app or herdr-task with a changed `HOME` or `HERDR_APP_HOME`.
- Shared modules in `lib/` have one source: edit it, run `bin/sync-shared`.
- Messages to agents and screen copy stay in the spec's plain words.

## Task 1: Resume and typing fixes

Fixes three review findings in `mods/tasks/bin/herdr_task/restart.py`.

### 1a. A fresh start must not replay the first prompt
- Today `resume_argv` returns the argv unchanged when there is no session id. The agent then starts its original task again, is busy, `resume_one` times out after 120 s, and the resume note is never sent.
- Change: on the no-session path, drop positional words (the old prompt or subcommand) the same way the session path does, keeping flags and their values.
- Test: extend `test_missing_session_starts_fresh_with_note` with an argv that ends in a prompt, such as `["claude", "--model", "m1", "-n", "card-1", "Do the task X"]`. Expect `["claude", "--model", "m1", "-n", "card-1"]`, and expect the resume note to be sent once the agent is idle.

### 1b. Never type over Ben's half-written input
- `hc send` pastes and presses Enter even when the input line holds Ben's draft. The restart types in three places: `ask` (wind-down message), cancel, and `resume_one` (resume message).
- The spec section "How stopped is decided" says an agent with half-typed input gets no typed message and is treated like a question for Ben.
- `news.typing(address)` already detects this and returns "chat", "input" or None. Use it before each of the three sends.
- When it returns a value:
  - `ask`: do not send. Mark the agent the way a question for Ben is marked, so the waiting screen shows it as waiting on Ben.
  - cancel: do not send. The agent was not stopped by anything typed, so leaving it is safe.
  - resume: hold the resume message and try again on a later pass. Do not mark it failed while Ben is typing.
- Tests: one per send site, each with `news.typing` mocked to return "input", asserting no `hc send` for that address and the state above.

### 1c. This machine only
- `agent_terms` keeps addresses like `vm-a/t3` from `hc ls`. The rest of herdr-task drops them (see `tick.py`, `launch.py`, `backups.py` for the existing check).
- Change: `agent_terms` drops any address that names another machine. Apply the same rule in both agent counts, `lib/coordinator.js` `restartCounts` and `web/service/restart.ts`.
- Tests: an `hc ls` listing with `t1` and `vm-a/t3` finds only `t1`, in Python and in the JS count.

## Task 2: Stopped means really stopped

Fixes the review finding that a working agent can count as stopped, so the reboot could cut a turn.

- Today "stopped" means the stopped command ran, the note exists, and the agent has no child process. An agent thinking or editing between tool calls also has no child process.
- Change 1: also require the agent's hc status to be `idle` or `done` before counting it stopped. Any other status keeps it in its current state for this pass.
- Change 2: while a restart run is active (phases winding-down, rebooting, resuming), these senders must not message agents:
  - GitHub pull request news to resting Ready-task agents (`ghnews.py`, called from `tick_store` before the restart guard in `tick.py`)
  - the provider "carry on" nudge (`tick.py`)
  - held messages (`news.py`)
- Agents messaging each other with `hc send` cannot be blocked from here. Change 1 covers that case, because a woken agent is working, so it no longer counts as stopped.
- When the run ends (done or cancelled), the paused senders carry on as before. Nothing they skipped needs replaying, except held messages, which stay held and go out on the first pass after the run ends.
- Tests: an agent that ran stopped with a note and no child, but whose hc status is `working`, is not stopped. Each of the three senders sends nothing while a run is winding down and sends again once it is done.

## Task 3: Recover a crash or manual reboot during wind-down

Fixes the review finding that a box freeze during wind-down is never recovered.

- Today the winding-down branch of `step` never compares the boot time with the run's `started_ms`. After a crash the restored terminals are plain shells, agents that had not stopped show "Not answering", tasks stay paused, and nobody is relaunched.
- Change: in winding-down, when `boot_ms()` is later than `started_ms`, mark the run forced (the same marker "Restart now anyway" sets) and go to resuming. Agents that had stopped resume with the normal message. Agents that had not stopped resume with the forced message, which names the work they were running.
- `busy_runs` must not run against pids from before the boot, because they may now belong to unrelated processes. Skip it once the boot is later than `started_ms`.
- The dry reboot counts too: a run with `dry_boot_ms` set is already handled by `_booted`, so keep the new check behind the same `_booted(run)` helper and make it also see a boot later than `started_ms`.
- Tests: a winding-down run with one stopped and one asked agent and `boot_ms` past `started_ms` goes to resuming, is marked forced, and the asked agent gets the forced message. `busy_runs` is not called on that pass.

## Task 4: Phone waiting sheet

Fixes the review finding that one stray tap or Escape on the phone cancels the whole restart.

- Today, in `web/plugins/restart/client.tsx`, the waiting sheet's close handler runs cancel while winding down or after a failed reboot. `web/src/rowmenu.tsx` calls that handler on a tap on the dimmed area and on Escape. The screen re-opens the sheet every 5 s while a run exists.
- The window app gets this right. Escape closes the screen, and only the Cancel button cancels.
- Change: a tap on the dimmed area or Escape closes the sheet and marks it dismissed, so the 5 s refresh does not reopen it. Only the explicit Cancel button cancels. The restart button at the foot of the sidebar opens the waiting sheet again when a run exists.
- Tests: closing the sheet by the dimmed area or by Escape does not call cancel, and the sheet stays closed across a refresh. Pressing Cancel still cancels. The foot button reopens the sheet during a run.
