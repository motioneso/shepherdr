# Restart button: wind every agent down, reboot, resume

Date: 2026-11-06. Status: design, awaiting Ben's approval.

## Why

- Rebooting the box today means stopping each agent by hand, in every space.
- Ben's two worries: losing work, and wasting usage on agents that restart cold or redo work.
- Background runs (tests, Unity proofs, builds) die if the box reboots under them.
- Ben wants to press one button, walk away, and get told when everything is back.

## Ben's words

> if I could hit the button and it queues up all agents to pause and record their state, including finishing any
> tests, background jobs, etc, then it auto restarts, then logs back in and resumes the agents that would be perfect

## Goals

- One button restarts the box with no lost agent work.
- Every agent finishes what it already has running before it stops. Nothing is force-killed unless Ben forces.
- Every agent writes down where it is and what comes next before it stops.
- Ben sees, live, who is still busy, on what, and for how long.
- The box reboots by itself once every agent has stopped.
- After the reboot every agent resumes in its own terminal, from its own notes.
- Ben gets a phone notification when the box is back and the agents are working again.

## Non-goals

- Anything not run by an agent (Ben, 2026-11-06). Hand-run programs, editors and plain shells are neither listed
  nor waited on. Services already come back by themselves.
- Other machines. The window's restart button belongs to the machine of the focused space when pressed:
  `xbmx/spranger` means `xbmx`; a plain space id means this machine. Pin that machine for the whole run,
  including waiting, force, after and header polling, even if focus moves. Every window restart helper
  executes on that machine; counts run `hc ls --json` there and keep the existing local-address filter.
  The confirm title adds the remote machine name (for example, "Restart xbmx?"); all other screen copy
  stays the same. Failed reads while the machine reboots are nothing new and are retried. If status fails
  with "invalid choice: 'restart'", the confirm screen refuses plainly (for example, "xbmx does not have
  the restart button installed yet") and nothing starts.
  The phone follows the same rule for the space it shows when Restart is pressed: the prefix before `/`
  names the machine; a plain space id means the service's own machine. Pin it through confirmation,
  waiting, force, after, and background polling, including across page reloads. A fresh press of Restart chooses the space currently shown; merely
  switching spaces or dismissing a sheet does not retarget its polling. The remote confirm title
  and missing-command refusal use the window's words. Reuse the service's existing `machine.exec`
  route for commands, counts and saved-run reads; failed reads during reboot keep the last screen and
  retry the same machine. If that route is unavailable, hide Restart for another machine's space.
  (My call.)
- Picking which agents restart. It is all agents on the box or none.
- Fixing why the box freezes.

## Anti-goals (a failure even if it works)

- An agent's background run is killed without Ben pressing "Restart now anyway".
- An agent comes back as a plain shell and nobody notices.
- An agent comes back and redoes work it had already finished, or starts work it was not doing.
- An agent that was waiting on Ben before the restart starts doing something on its own afterwards.
- The board fills with false "Needs you", "Agent stopped" or failed news during the restart.
- A scheduler, Autopilot or an Assistant starts new work while the box is winding down.
- A stray click starts a wind-down.

## The flow

1. Ben presses Restart. A confirm dialog says how many agents in how many spaces will be asked to stop, and that the
   box restarts by itself, logs back in and wakes them. Buttons: "Not now", "Start wind-down".
2. New work stops. The task scheduler and Autopilot launch nothing new. Assistants are told not to start helpers.
3. Every agent gets a wind-down message. It must:
   - finish or wait out anything it already has running (tests, background shells, builds); start nothing new;
   - commit work in progress on its branch where its project allows;
   - write a resume note (path below): what it was doing, what is done, what is next, what it was waiting on;
   - run `herdr-restart stopped` (or the name the builder picks) to record that it has stopped. A command, not chat
     text, so the service never reads screens to find a reply. (My call.)
4. The waiting screen lists every agent, grouped by space, with one of:
   - Still running X, for N min
   - Writing notes
   - Stopped
   - Not answering (no reply after a while; see below)
   - Header: "N of M stopped". Buttons: "Cancel", "Restart now anyway".
5. When every agent has stopped, the box reboots without asking again.
6. The box logs itself in (LightDM auto-login for ben is already set) and herdr-core starts as a user service.
   Each agent terminal comes back as a plain shell in its last folder, at the same address.
7. The restart service relaunches each agent in its own terminal, resuming its own conversation where the CLI
   supports it, and hands it its resume note.
8. A phone notification says the box is back and lists any agent that did not come back.
9. Herdr shows an "After the restart" screen: restart and back-up times, and each agent's state.

Mockup Ben saw and confirmed: `/mnt/unity-nvme/scratch/mod-scout/.superpowers/brainstorm/*/content/restart-flow.html`.

## Decided by Ben

| Question | Answer |
|---|---|
| Confirm before starting | Yes. A dialog, so a stray click does nothing. |
| Reboot once all are stopped | Automatic. Ben can walk away. |
| Cancel while waiting | Every agent carries on where it stopped. New work is allowed again. |
| Restart now anyway | Forces the whole box, not one agent. First shows what would be lost. |
| Survives the reboot | Runs as a background user service. |
| Scope | Agents only. |
| Phone screens | The same screens show on the phone. |
| Phone notification when back | Yes. |

## Parts

- Restart service: a systemd user service (`Restart=always`, `WantedBy=default.target`; linger is on). It owns the
  run from button press to "back up" and keeps its state on disk so it picks up after the reboot.
- Run state: `~/.herdr/restart/<run-id>/`, holding:
  - `run.json`: phase (`winding-down`, `rebooting`, `resuming`, `done`, `cancelled`), times, forced or not;
  - one record per agent: address, space, tab, labels, CLI, argv, cwd, session id, task key, status, note path.
- Resume note: `~/.herdr/restart/<run-id>/notes/<address>.md`, written by the agent itself.
- Button, confirm dialog, waiting screen and after screen: in the coordinator mod (closest patterns are the close
  dialog in `mods/coordinator/main.js` and the live list in `mods/coordinator/live.js`). Placement is the builder's
  call; next to machine health is my suggestion. The phone shows the same screens.

## What counts as an agent

- A live terminal whose foreground program is an agent CLI (Claude Code, Codex, Muse, OpenCode, and any CLI the
  coordinator's agent list knows).
- Assistants, task agents and helpers alike.
- Not plain shells and not the automations terminal.

## How "stopped" is decided

- The agent has written its resume note and run the stopped command.
- AND the service sees no run still going in its terminal: no child process of the agent still running, and the
  terminal does not show "N shell(s) still running". (Same signals the board uses for "Waiting on a background
  run".)
- An agent that was idle at an empty prompt before the press (done, ready to accept) still gets the message and
  writes a short note; it stops at once.
- An agent sitting on a question for Ben (a permission prompt, a choice, half-typed input) gets no typed message,
  because typed text could answer the question. The service saves its last screen lines as its note and counts it
  as stopped. On resume it is told what it was asking and asks again. Ben can walk away, so this never blocks the
  reboot. (My call.)
- The agent list is re-read until the reboot, so a helper started just before the press is included.

## Not answering

- An agent with no reply and no screen change for a while is shown "Not answering". The time limit is the builder's
  call (my suggestion: 10 minutes after its last activity).
- It is only shown, never killed. It blocks the automatic reboot until Ben forces or cancels.
- If the wind-down is still blocked after 60 minutes, the phone gets one message naming who is holding it up.
  (My call.)

## Cancel

- Every agent gets a "restart cancelled, carry on" message, including its note path in case it was mid-stop.
- The scheduler, Autopilot and Assistants may start work again.
- The run is marked `cancelled`.

## Restart now anyway

- Shows what would be lost first: each agent still busy and what it is running.
- After a second confirm it reboots straight away.
- On resume, an agent that was still busy is told the restart was forced and what was interrupted, so it re-checks
  that work rather than trusting it finished.

## Resuming

- Relaunch in the same terminal (same address, so its pane, tab and task link stay).
- Resume the CLI's own conversation where it supports it. The coordinator's `argvFor` already builds `claude
  --resume <session>` and `codex resume <session>`. Muse has `muse resume <session-ref>`; add it. Check OpenCode.
  A CLI with no resume starts fresh.
- Either way, the first message is the resume note, plus: "You were stopped for a box restart. Carry on from this
  note. If you were waiting on Ben, keep waiting."
- An agent that fails to relaunch is listed in the phone message and on the after screen.
- Relaunch a few at a time, not all at once, to avoid a burst of usage and rate limits. (My call; batch size is the
  builder's.)
- After all agents are relaunched, the scheduler, Autopilot and Assistants may start work again.

## Where it runs after the reboot

- The Herdr window does not start at login, and Ben is often away from the box. The service relaunches agents with
  herdr-core alone (`hc`), with no window open.
- The board's paused state is a marker on disk that both copies of the task status rule read (the panel JS and
  herdr-task's Python, which sends the news).
- The after screen shows whenever Ben next opens Herdr or the phone app.

## Recovery

- On start the service reads `run.json` and the boot time.
- Phase `rebooting` and the box booted after the reboot was asked for: resume.
- Phase `rebooting` and no reboot happened (refused, or blocked by another program): show "Reboot didn't happen"
  with "Try again" and "Cancel", and send one phone message.
- Phase `winding-down` after a service restart with no reboot: carry on waiting.
- Phase `resuming`: relaunch only the agents not yet back.

## Board and news during a restart

- Tasks whose agent is part of the run show as paused for a restart, not "Needs you", "Agent stopped" or failed.
- No news line goes to an Assistant for an event caused by the restart.
- After resume, tasks go back to their normal status rule.

## Phone notification

- "Box back up at HH:MM. N of M agents working again." plus any that did not come back.
- Sent from the restart service. Use the same Telegram bot needs-ben uses, but not the `needs-ben` command, because
  that is for blockers only. Shepherdr's own web push is fine instead if a script can send through it. (My call.)

## Constraints

- Never force-kill an agent's work unless Ben pressed "Restart now anyway".
- Never run herdr-app or herdr-task with a changed `HOME` or `HERDR_APP_HOME`, never start a second herdr-app window.
- Try installs with `./install.sh --root <scratch>`, never the real `~/.config/herdr-app`.
- A new mod goes in an add-on in `lib/addons.json`.
- State lives on disk, not in `/tmp` (emptied at boot).
- Rebooting needs no password (logind `CanReboot` is `yes` for ben). Auto-login is LightDM `autologin-user=ben`,
  `autologin-user-timeout=0`.

## Existing pieces to build on

- `mods/coordinator/restart.sh`: restarts one agent with a handoff. It does not ask the agent to stop first and kills
  it straight away, so it is a source of the relaunch steps, not the wind-down.
- `mods/coordinator/core/agents.js` `argvFor`: rebuilds an agent's argv with its resume flag.
- `herdr-task resume`: resumes a stopped task.
- `~/.claude/docs/compaction-checkpoints.md`: Claude-only handoff and wake-up on self-clear. Not used here; this run
  works for every CLI.
- Board signals for a background run: `bg_busy` (tasks status rule), `tick.py`, the "shell(s) still running" text.

## Left to the builder

- Where the button sits.
- The not-answering time limit.
- How the service learns of the press (a command the mod runs, a file, or a socket).
- How to pause the scheduler and Autopilot.
- Exact wording of the wind-down and resume messages.
- How to run the whole flow end to end without rebooting the real box (a fake reboot step in tests, and one real
  reboot with Ben's say-so as the final check).
