# Restart Button Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One button winds every agent on this box down safely, reboots, and resumes each agent in its own terminal.

**Architecture:** A new `herdr_task/restart.py` module owns the run: state on disk, the wind-down, the reboot and the
resume. `herdr-task restart <verb>` exposes it. A systemd user unit runs `herdr-task restart daemon` so the run
carries on across the reboot. The window (coordinator mod) and the phone (a web plugin) only call those verbs.

**Tech Stack:** Python 3 stdlib (herdr-task), `hc` CLI, systemd user units, gpui-kit JS mods, React web plugins (bun).

**Spec:** `docs/superpowers/specs/2026-11-06-restart-button-design.md`

## Global Constraints

- Never force-kill an agent's work unless Ben pressed "Restart now anyway".
- Never `hc send --force`. A refused send means the agent is on a dialog.
- Agents only: terminals whose `hc ls` `agent` is one of `claude-code`, `codex`, `muse`, `opencode`. Never plain
  shells, never the terminal named `herdr-automations`.
- This machine only. No `--on` remote runs.
- Run state lives under `~/.herdr/restart/<run-id>/`, never `/tmp`.
- Never run herdr-app or herdr-task with a changed `HOME` or `HERDR_APP_HOME`. Tests patch paths, not HOME.
- Try installs with `./install.sh --root <scratch>` only.
- Phone messages go through the Telegram bot (token `TELEGRAM_BOT_TOKEN` in `~/.claude/channels/telegram/.env`,
  chat `allowFrom[0]` in `~/.claude/channels/telegram/access.json`), never the `needs-ben` command.
- User-facing copy is plain English (Ben's chat rule). Code comments stay technical and short.
- Quick checks: `python3 -m unittest discover -s test`, `bin/sync-shared --check`, the `node --check` loop in
  `docs/develop.md`, `bun test service core web`.

## Review Focus

1. A long-lived helper of the agent CLI (MCP server, language server) looks like a background run, so the agent
   never counts as stopped. Helpers started within 120 s of the CLI itself are ignored (Task 2 test).
2. An agent on a permission prompt gets typed text and answers it. Sends never use `--force`, and a refused send
   saves the screen as the note (Task 3 test).
3. The service restarts mid-run, or the reboot is refused. The run resumes in the right phase, and a refused
   reboot shows "Reboot didn't happen" (Task 5 test).
4. An agent whose session id cannot be found. It starts fresh with its note and does not crash the resume
   (Task 6 test).
5. Restart pressed twice, from the window and the phone. The second start fails with "A restart is already
   running" (Task 1 test).

---

### Task 1: Run state and the agent snapshot

**Files:**
- Create: `mods/tasks/bin/herdr_task/restart.py`
- Test: `test/test_restart.py` (new; reuse the `never` patch pattern from `test/test_herdr_task.py:43` `Autopilot`)

**Interfaces:**
- Produces:
  - `RESTART_DIR: Path` = `~/.herdr/restart` (module constant; tests patch it to a tempdir)
  - `AGENTS = {"claude-code", "codex", "muse", "opencode"}`
  - `PHASES = ("winding-down", "rebooting", "resuming", "done", "cancelled")`
  - `active_run() -> dict | None`: the newest `run.json` whose phase is not `done`/`cancelled`
  - `new_run(now_ms: int) -> dict`: makes `<run-id>/` (`run-id` = `time.strftime("%Y%m%d-%H%M%S")`), writes
    `run.json` `{id, phase: "winding-down", started_ms, forced: false, agents: {}}`; raises
    `Fail("A restart is already running")` if `active_run()` is set
  - `save_run(run: dict) -> None` (atomic write: temp file + `os.replace`)
  - `agent_terms(ls: list[dict]) -> list[dict]`: filters `hc ls --json` terminals to agents (see Global Constraints)
  - `record_for(term: dict, get: dict) -> dict`: `{address, where, agent, argv, cwd, pid, started_ms, labels,
    session, task, status: "asked", note}`; `task` from label `herdr.task`; `note` =
    `<run-dir>/notes/<address>.md`
  - `session_of(agent: str, pid: int, cwd: str, started_ms: int) -> str | None`
- Consumes: `base.Fail`, `base.hc`

- [ ] **Step 1: Write failing tests**

```python
def test_agent_terms_keeps_only_agents(self):
    ls = [{"address": "t1", "agent": "claude-code"}, {"address": "t2", "agent": "bash"},
          {"address": "t3", "agent": "python3", "name": "herdr-automations"}, {"address": "t4", "agent": "codex"}]
    self.assertEqual([t["address"] for t in restart.agent_terms(ls)], ["t1", "t4"])

def test_second_start_refused(self):
    restart.new_run(1000)
    with self.assertRaises(base.Fail) as e:
        restart.new_run(2000)
    self.assertEqual(str(e.exception), "A restart is already running")

def test_claude_session_from_pid_file(self):
    # ~/.claude/sessions/<pid>.json {"sessionId": "abc"} under a patched home dir
    self.assertEqual(restart.session_of("claude-code", 42, "/x", 0), "abc")

def test_missing_session_is_none(self):
    self.assertIsNone(restart.session_of("codex", 42, "/nowhere", 0))
```

- [ ] **Step 2: Run** `python3 -m unittest discover -s test -p test_restart.py` and expect FAIL (no module).
- [ ] **Step 3: Implement the interfaces above.** `session_of`: Claude reads `~/.claude/sessions/<pid>.json`
  `sessionId` (as `mods/coordinator/restart.sh:33`). Codex and Muse take the newest session log under their own
  session folder whose recorded cwd equals `cwd` and whose mtime is after `started_ms`, as the fallback in
  `restart.sh:36-40`; the id is the log's file stem, as `sessionOf` in `mods/coordinator/core/agents.js:266`.
  OpenCode returns `None` unless its CLI has a resume-by-id flag (check `opencode --help`).
- [ ] **Step 4: Run the tests** and expect PASS.
- [ ] **Step 5: Commit** `restart: run state and agent snapshot`.

### Task 2: Background-run detection

**Files:**
- Modify: `mods/tasks/bin/herdr_task/restart.py`
- Test: `test/test_restart.py`

**Interfaces:**
- Produces: `busy_runs(pid: int, cli_started_s: float, procs: list[dict] | None = None) -> list[str]`. Returns a
  short label per descendant of `pid` that is still running and started more than 120 s after `cli_started_s`
  (e.g. `"pytest -q"`, `"bash -c unity-proof.sh"`). `procs` items are `{pid, ppid, start_s, argv}`; when `None`,
  read them from `ps -eo pid,ppid,lstart,args` (the way `home.processes()` at `home.py:70` reads ps).

- [ ] **Step 1: Write failing tests**

```python
def test_helper_started_with_cli_is_ignored(self):
    procs = [{"pid": 10, "ppid": 1, "start_s": 1000, "argv": ["claude"]},
             {"pid": 11, "ppid": 10, "start_s": 1005, "argv": ["node", "mcp-server"]},
             {"pid": 12, "ppid": 10, "start_s": 2000, "argv": ["bash", "-c", "pytest -q"]},
             {"pid": 13, "ppid": 12, "start_s": 2001, "argv": ["python3", "-m", "pytest", "-q"]}]
    self.assertEqual(restart.busy_runs(10, 1000, procs), ["bash -c pytest -q"])

def test_no_descendants_is_idle(self):
    self.assertEqual(restart.busy_runs(10, 1000, [{"pid": 10, "ppid": 1, "start_s": 1000, "argv": ["codex"]}]), [])
```

Only the top-most busy descendant of each subtree is listed.

- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement `busy_runs`.**
- [ ] **Step 4: Run** and expect PASS.
- [ ] **Step 5: Commit** `restart: detect background runs`.

### Task 3: Wind-down, the stopped command and the waiting poll

**Files:**
- Modify: `mods/tasks/bin/herdr_task/restart.py`
- Test: `test/test_restart.py`

**Interfaces:**
- Consumes: Task 1 and Task 2 functions; `hc send`, `hc read --lines 400 --json`, `hc get --json`.
- Produces:
  - `WIND_DOWN: str` (message template with `{address}` and `{note}`)
  - `start(now_ms: int) -> dict`: `new_run`, snapshot every agent, set `restart_paused: <run-id>` on each task whose
    agent is in the run (through `store.py`), send each agent the wind-down message
  - `phone(text: str) -> None`: Telegram `sendMessage` (see Global Constraints); logs and returns on any error
  - `ask(run: dict, rec: dict) -> None`: `hc send <address> <text>` without `--force`; on a refused send, write the
    last 400 screen lines to `rec["note"]` under a heading `Waiting on Ben when the restart began`, set
    `status = "stopped"`, `blocked = True`
  - `mark_stopped(address: str) -> None`: the agent's own command; sets `stopped_ms`; does not set `status`
  - `poll(run: dict, now_ms: int) -> dict`: re-reads `hc ls`, asks agents that are new since the snapshot, and sets
    each record's `status` to one of `asked`, `running` (with `runs: [...]` and `since_ms`), `writing`,
    `stopped`, `silent`. `stopped` needs `stopped_ms` set, the note file present, and `busy_runs(...) == []`.
    `silent` = not stopped and no screen change for 600 s. Returns `{stopped: n, total: m, ready: bool}`.
  - `holdout_ping(run: dict, now_ms: int) -> str | None`: once per run, 60 min after `started_ms` while not ready,
    the phone text naming who is holding it up. Task 5's `step` sends it with `phone()`.

`WIND_DOWN` copy (exact):

```
The box is about to restart. Please stop safely:
1. Let anything already running finish (tests, background shells, builds). Start nothing new.
2. Commit work in progress on your branch if your project allows it.
3. Write a resume note to {note}: what you were doing, what is done, what is next, and what you were waiting on.
4. Then run: herdr-task restart stopped {address}
```

- [ ] **Step 1: Write failing tests**

```python
def test_refused_send_saves_screen_and_counts_stopped(self):
    # hc send returns non-zero ("blocked"); hc read returns "Allow this command? [y/n]"
    rec = ...  # after restart.ask(run, rec)
    self.assertEqual(rec["status"], "stopped")
    self.assertTrue(rec["blocked"])
    self.assertIn("Allow this command?", Path(rec["note"]).read_text())
    self.assertNotIn("--force", sent_args[0])

def test_stopped_needs_note_and_no_runs(self):
    # mark_stopped done, note missing -> "writing"; note present + busy_runs ["pytest -q"] -> "running";
    # note present + no runs -> "stopped"

def test_new_agent_after_snapshot_is_asked(self):
    # second poll sees t9 in hc ls that the snapshot lacked -> t9 recorded and sent WIND_DOWN

def test_silent_after_ten_minutes(self):
    # unchanged screen for 600 s and not stopped -> "silent"; ready stays False

def test_holdout_ping_once_after_an_hour(self):
    # at started+59 min -> None; at +61 min -> text naming the busy agents; at +62 min -> None
```

- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement.** Screen change is detected by hashing the `hc read` text each poll.
- [ ] **Step 4: Run** and expect PASS.
- [ ] **Step 5: Commit** `restart: wind-down and waiting poll`.

### Task 4: No new work and no false news during a run

**Files:**
- Modify: `mods/tasks/bin/herdr_task/launch.py` (`launch()` at line 421)
- Modify: `mods/tasks/bin/herdr_task/tick.py` (before `begin` at line 125)
- Modify: `mods/tasks/bin/herdr_task/autopilot.py` (`deliver()` at line 281)
- Modify: `mods/tasks/bin/herdr_task/news.py` (`news_pass` at line 99)
- Modify: `mods/tasks/bin/herdr_task/agents.py` (`task_status` after line 64)
- Modify: `mods/tasks/core/tasks.js` (`place` after line 79)
- Modify: `mods/tasks/core/needs.js` (`REASONS`)
- Test: `test/test_herdr_task.py`

**Interfaces:**
- Consumes: `restart.active_run()`.
- Produces:
  - Task field `restart_paused: <run-id>`, set by Task 3's `start` on every task whose agent is in the run, removed
    by Task 6's resume.
  - Status for such a task: section `queued`, reason `PAUSED = "Paused for a box restart"`, in both `agents.py`
    and `needs.js` `REASONS`.

- [ ] **Step 1: Write failing tests**

```python
def test_launch_refused_during_restart(self):
    # active_run() returns a run -> launch(...) raises Fail("The box is restarting. Try again after it is back.")

def test_scheduler_starts_nothing_during_restart(self):
    # queued task + active run -> tick_store does not call begin

def test_autopilot_quiet_during_restart(self):
    # active run -> deliver sends nothing

def test_paused_task_status(self):
    self.assertEqual(agents.task_status({"restart_paused": "r1", ...}, live=[])[:2], ("queued", agents.PAUSED))

def test_no_news_for_paused_task_or_on_resume(self):
    # paused task changes state -> news_pass sends nothing for it;
    # after restart_paused is removed, the first pass records the current state as the baseline and sends nothing
```

- [ ] **Step 2: Run** `python3 -m unittest discover -s test -p test_herdr_task.py` and expect the new tests to FAIL.
- [ ] **Step 3: Implement.** Python first; then mirror the paused check in `place()` with the same section and
  reason. Keep the JS and Python rules in the same order.
- [ ] **Step 4: Run** the Python tests and the `node --check` loop; expect PASS and no syntax errors.
- [ ] **Step 5: Commit** `restart: pause new work and news during a restart`.

### Task 5: The daemon, cancel, force, reboot and recovery

**Files:**
- Modify: `mods/tasks/bin/herdr_task/restart.py`
- Test: `test/test_restart.py`

**Interfaces:**
- Consumes: Tasks 1 and 3 (`poll`, `holdout_ping`, `phone`).
- Produces:
  - `REBOOT = ["systemctl", "reboot"]` (tests patch `reboot()`)
  - `boot_ms() -> int` from `/proc/uptime`
  - `step(run: dict, now_ms: int) -> dict`: one daemon pass:
    - `winding-down`: `poll`; when `ready`, set `phase = "rebooting"`, `reboot_ms = now`, save, `reboot()`.
    - `rebooting` and `boot_ms() > reboot_ms`: set `phase = "resuming"` and hand to Task 6's `resume_pass`.
    - `rebooting` and no reboot 120 s after `reboot_ms`: set `reboot_failed = True`, send one phone message
      "The box did not restart. Open Herdr to try again or cancel."
    - `resuming`: `resume_pass`.
  - `cancel() -> None`: sends every non-blocked agent `CANCEL`, removes `restart_paused` from tasks, sets
    `phase = "cancelled"`.
  - `force() -> None`: sets `forced = True`, `phase = "rebooting"`, `reboot_ms`, saves, `reboot()`.
  - `retry() -> None`: after `reboot_failed`, clears it and calls `reboot()` again.
  - `daemon() -> None`: loops `step(active_run())` every 5 s; idles when there is no active run.

`CANCEL` copy (exact): `The box restart was cancelled. Carry on where you left off. Your note is at {note} if you
had started stopping.`

- [ ] **Step 1: Write failing tests**

```python
def test_ready_reboots_once(self): ...          # reboot() called exactly once; phase "rebooting"
def test_after_boot_moves_to_resuming(self): ... # boot_ms > reboot_ms -> phase "resuming"
def test_refused_reboot_flags_and_pings_once(self): ...
def test_restart_mid_wind_down_keeps_waiting(self): ...  # fresh step() on a saved winding-down run polls again
def test_cancel_messages_and_unpauses(self): ...  # blocked agents get no message; tasks lose restart_paused
def test_force_reboots_without_waiting(self): ... # busy agents left; forced True
```

- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** and expect PASS.
- [ ] **Step 5: Commit** `restart: daemon, cancel, force and recovery`.

### Task 6: Resume after the reboot and the phone message

**Files:**
- Modify: `mods/tasks/bin/herdr_task/restart.py`
- Test: `test/test_restart.py`

**Interfaces:**
- Consumes: run records from Task 1; Task 5's phases.
- Produces:
  - `resume_argv(rec: dict) -> list[str]`: the record's own argv with the resume part swapped in:
    `claude ... --resume <session>`, `codex ... resume <session>`, `muse ... resume <session>`; the plain argv when
    `session` is `None`. Follow `argvFor` in `mods/coordinator/core/agents.js:240-264` for where flags go.
  - `resume_one(rec: dict) -> bool`: `hc send <address> <shell-quoted resume_argv>` into the plain shell the
    terminal came back as, wait up to 120 s (poll `hc get --json` every 2 s) for the agent to be idle, then
    `hc send` the `RESUME` message. Sets `status = "back"` or `"failed"`.
  - `resume_pass(run: dict) -> None`: resumes up to `BATCH = 3` records with `status` not `back`/`failed` per pass;
    when none are left, removes `restart_paused` from tasks, sets `phase = "done"`, `done_ms`, and sends the phone
    message with Task 3's `phone()`.

`RESUME` copy (exact), with the forced line only when `run["forced"]` and the record was not `stopped`:

```
You were stopped for a box restart. Carry on from your note at {note}.
If you were waiting on Ben, keep waiting and ask again.
The restart was forced while you were still running {runs}. Check that work before trusting it finished.
```

Phone copy (exact): `Box back up at {HH:MM}. {n} of {m} agents working again.` plus, when any failed,
` Not back: {where list}.`

- [ ] **Step 1: Write failing tests**

```python
def test_resume_argv_per_cli(self):
    self.assertEqual(restart.resume_argv({"agent": "claude-code", "argv": ["claude", "--model", "sonnet"],
                                          "session": "s1"}), ["claude", "--model", "sonnet", "--resume", "s1"])
    # codex and muse use the subcommand form; session None returns argv unchanged

def test_missing_session_starts_fresh_with_note(self): ...   # Review Focus 4
def test_three_at_a_time(self): ...                           # 7 records -> 3, 3, 1 across passes
def test_forced_line_only_for_interrupted(self): ...
def test_done_sends_phone_and_unpauses(self): ...             # one phone() call with the exact copy
def test_failed_agent_listed_in_phone_text(self): ...
```

- [ ] **Step 2: Run** and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** and expect PASS.
- [ ] **Step 5: Commit** `restart: resume agents and send the phone message`.

### Task 7: Commands and the user service

**Files:**
- Modify: `mods/tasks/bin/herdr_task/cli.py` (subcommands with `cmd()`, pattern at lines 351-354)
- Modify: `bin/shepherdr` (new `restart_unit_text(root) -> tuple[Path, str]` beside `unit_text` at line 321;
  install it beside `install_service` at lines 751 and 842)
- Test: `test/test_herdr_task.py`, `test/test_install.py` (beside the unit test at line 136)

**Interfaces:**
- Produces: `herdr-task restart start|status|stopped <address>|cancel|force|retry|daemon`. `status --json` prints
  `run.json` plus `{stopped, total, ready}`; prints `{}` with no active run. Unit `shepherdr-restart.service`,
  `ExecStart=<herdr-task> restart daemon`, `Restart=always`, `WantedBy=default.target`.

- [ ] **Step 1: Write failing tests** for `status --json` with and without a run, and for the unit text in a
  throwaway `--root` (contains `restart daemon`, `Restart=always`, `WantedBy=default.target`).
- [ ] **Step 2: Run** both test files and expect FAIL.
- [ ] **Step 3: Implement.** The packed `herdr-task` is rebuilt by `bundle()` (`base.py:135`) at install; nothing
  else to change for packing.
- [ ] **Step 4: Run** `python3 -m unittest discover -s test` and expect all PASS.
- [ ] **Step 5: Commit** `restart: commands and user service`.

### Task 8: The window screens

**Files:**
- Modify: `mods/workspace-chrome-shepherdr/main.js` (header button, as the search button at line 54)
- Modify: `mods/coordinator/main.js` (views `restart-confirm`, `restart-wait`, `restart-after`, read like the close
  view at lines 29-34; footers with `dialogFooter` from `lib/ui.js:152`)
- Modify: `mods/coordinator/coordinator.js` (open them with `openOverlay({ mod, kind: "dialog", ... })` as at
  line 473)

**Interfaces:**
- Consumes: Task 7's commands through `exec("herdr-task", [...])`.
- Produces: no new names for other tasks.

Screens follow the confirmed mockup (spec, "The flow" steps 1, 4 and 9):
- Confirm: `Restart the box?` / `This asks all {m} agents in {k} spaces to finish what they're running, write down
  where they are, and stop. Nothing gets killed. When every agent has stopped, the box restarts by itself, logs back
  in, and wakes each agent from its notes.` Buttons `Not now`, `Start wind-down`.
- Waiting (refresh `status --json` every 2 s): header `Winding down ({n} of {m} stopped)`, one row per agent with its
  status text (`Waiting on {runs}, {N} min so far`, `Writing notes`, `Stopped`, `Not answering`). Buttons `Cancel`,
  `Restart now anyway`. The force button opens a second confirm listing each busy agent and its runs.
  `reboot_failed` shows `Reboot didn't happen` with `Try again` and `Cancel`.
- After: `Back up at {HH:MM}` / `Restarted at {HH:MM}. {n} agents woke from their notes.` and one row per agent.
  Shows once after a run reaches `done`.

- [ ] **Step 1: Implement the three views and the header button.**
- [ ] **Step 2: Run** the `node --check` loop from `docs/develop.md` and `bin/sync-shared --check`; expect clean.
- [ ] **Step 3: Try it** with `./install.sh --root <scratch>` and a fake run (`run.json` written by hand under a
  patched `RESTART_DIR`); screenshot each view to the scratch folder.
- [ ] **Step 4: Commit** `restart: window screens`.

### Task 9: The phone screens

**Files:**
- Create: `web/plugins/restart/client.tsx` (`definePlugin`, patterned on `web/plugins/needs/client.tsx`)
- Modify: the service route the needs plugin uses for its data, adding restart `status`, `start`, `cancel`,
  `force`, `retry` that run the Task 7 commands
- Test: `service/*.test.ts` beside the route's existing test

**Interfaces:**
- Consumes: Task 7 commands; Task 8's copy (same strings).

- [ ] **Step 1: Write a failing route test** (status with no run returns `{}`; start runs `herdr-task restart start`).
- [ ] **Step 2: Run** `bun test service` and expect FAIL.
- [ ] **Step 3: Implement** the route and the three screens with the Task 8 copy.
- [ ] **Step 4: Run** `bun test service core web` and `bunx tsc`; expect PASS.
- [ ] **Step 5: Commit** `restart: phone screens`.

### Task 10: End-to-end check

**Files:**
- Modify: `mods/tasks/bin/herdr_task/restart.py` (`--dry-reboot` on `start`: `reboot()` sets the phase as if the box
  came back, without rebooting)

- [ ] **Step 1: Dry run** with two throwaway Claude agents in a scratch space, one running `sleep 90` in the
  background. Expect: the sleeper shows `Waiting on sleep 90`, both reach `Stopped`, the dry reboot runs, both get
  their resume message, and the phone message arrives.
- [ ] **Step 2: Cancel run**: start, cancel; both agents get `CANCEL` and nothing is paused afterwards.
- [ ] **Step 3: Ask Ben** before the one real reboot. Only with his yes, run it and record what came back.
- [ ] **Step 4: Commit** `restart: dry-run reboot for checks`.
