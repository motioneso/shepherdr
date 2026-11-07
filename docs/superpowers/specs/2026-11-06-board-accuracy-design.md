# Board accuracy: "Needs you" means only Ben can solve it

Date: 2026-11-06. Approved by: pending. Branch: board-accuracy (from main 1a13cb4d).

## Why

- Ben has stopped trusting "Needs you". Most of the time he goes to the agent and finds it was only idle.
- He wants "Needs you" to mean that something is there only he can solve. That should be rare.
- A task in "Needs you" alerts Ben whatever the Assistant's Notify setting is (core/notify.js), so every false one costs him a look.
- Evidence: Ranger Assistant chat with about 30 identical "RG-36 needs you" lines while its helper waited on a queued Unity run (/home/ben/.local/state/herdr-core/default/files/t73/herdr-paste-1794006139159604000.png). Background in /mnt/unity-nvme/scratch/board/herdr-status-brief.md.

## Goals

- "Needs you" holds a task only when Ben must act (list below).
- Everything else that stops an agent goes to the space's Assistant as news, which deals with it. Ben is not alerted.
- An agent waiting on a background run shows Working, and nobody is told.
- Each news line and each "Needs you" is told once per change of state, never repeated.
- Works for every folder and project, not just Ranger.

## Non-goals

- What happens when the Assistant nudges an agent and it stays stuck. That is the stall-watch job, next on the list.
- Vikunja card sync, several tasks on one terminal, the done-sync miss (Ranger items from the brief).
- A "Ready to playtest" state.
- Changing needs-ben itself. It stays an optional extra that buzzes Ben's phone.

## Anti-goals

- The board guessing from an agent's wording that it asked a question. A throwaway "want me to carry on?" must never reach Ben.
- Ben missing a real permission prompt or a real question because the rule got too quiet.
- Force-stopping or interrupting anything to tidy the board.

## The rule (Ben's decisions)

### Needs you: only these

| Kind today | Shown when | Stays Needs you |
|---|---|---|
| asks (permission) | a permission prompt is on the agent's screen (agent status "blocked") | yes |
| asks (plan) | the agent waits for its plan to be approved | yes |
| asks (question box) | the agent shows its own question box (Claude AskUserQuestion) | yes |
| signedOut | the agent is signed out of its provider | yes |
| question (new) | the agent, or the Assistant, flagged a question for Ben with the new command | yes |

### Goes to the Assistant only (no "Needs you", no alert for Ben)

| Kind today | What the Assistant is told | Board shows |
|---|---|---|
| reply (idle mid-task, no flagged question) | the agent went idle, with its last words | Working |
| stopped (agent process gone) | the agent stopped | Working (builder's call: a plainer line such as "Agent stopped, Assistant told" is fine) |
| attention (failing checks, merge conflict) | what Herdr found | Working, with the reason as its line |
| provider, retries used up | the provider cut it off | Working, with the reason as its line |

- Finished (said ready): Ready, as now. No alert.
- Waiting on a background run: Working, "Waiting on a background run". No news line to anyone.

## Questions for Ben

- New command, run from the agent's terminal: `herdr-task ask <task> "<question>"`. The exact name is the builder's call; it must sit beside `status` and `ready`.
- It moves the task to "Needs you", with the question cut to fit as the reason (core/needs.js fit()).
- The Assistant uses the same command for a task when an idle agent's last words hold a question only Ben can answer.
- It clears once the agent works again after a reply (its next working turn), says ready, or the question is withdrawn. The builder picks the mechanism, following busyAgain()/ready_turns.
- Role templates change:
  - templates/worker.md line 9: when the question is for the person, run the ask command as well as writing it in the chat. needs-ben is optional on top.
  - templates/assistant.md: on a "went idle" line, read the agent's last words. Answer or nudge it yourself when you can. If only Ben can answer, flag it with the ask command. Then the needs-ben rule from Ben's CLAUDE.md applies as usual.

## Background runs

- Bring the local patch on branch xbmx-local (commit ccc1a59a) into the repo properly:
  - tick.py proc_table()/worktree_busy()/bg_pass() stamps bg_busy while the task's folder has a program the agent started still running.
  - Both rules read bg_busy (BG_BUSY_MS 150 s).
- It must work for a task with no worktree too (the task's folder). Builder checks that this doesn't flag a long-lived dev server the person started by hand. Only processes the agent started count.
- Ranger's own screen watcher (tools/board/herdr-needs-sync.py) also stamps bg_busy. It keeps working unchanged.

## News once only

- Bring the local news.py override (installed copy, marked "Local override (2026-11-06)") into the repo:
  - no line for an idle agent with a fresh bg_busy (NEWS_BG_GRACE_MS 10 min);
  - a reason already told is not told again until the task reaches ready, merging or done.
- New event names for the Assistant-only cases (for example "idle", "stopped", "attention") replace "needs-you" and "failed" for them. "needs-you" is kept for the real kinds above.
- A flickering status still tells nothing (existing holds() check).

## Constraints

- The rule lives in two places that must agree: core/tasks.js place() and herdr_task/agents.py task_status(). Change both in the same commit.
- core/needs.js is shared. Edit the source, then run bin/sync-shared.
- The window mods, the service and the web app all read these rules. Every screen that shows "Needs you" or counts it (inbox, sidebar counts, phone) must agree.
- The installed copy on xbmx has local patches (xbmx-local). After this merges, xbmx-local is rebased and the two patches it replaces are dropped from it.
- Ben's Herdr window runs on the Mac. Window-side files that change get copied there (ssh benlove@100.88.50.103), as with the restart button.
- The repo's only remote is read-only for Ben. Merges are local.

## Proof

- Tests in core/tasks.test.js and test/test_herdr_task.py cover each row of both tables, for both rules, using the same cases.
- A replay of the RG-36 case gives no "needs you" line and at most one Assistant line.
- A live check on xbmx before Ben is told it's done:
  - a throwaway agent that goes idle mid-task: Working, Assistant told once, no alert;
  - one that runs the ask command: Needs you;
  - one that waits on a background run: Working, nobody told;
  - one with a permission prompt: Needs you.

## Left to the builder

- Exact command name and flags; where the flagged question is stored on the task.
- Exact event names and the words of each news line.
- How the board words the Assistant-only cases.
