# Remote sessions

A tab that shows claude.ai/code, so a Claude Remote Control session can be picked and typed into from Herdr.

## How it opens

- New-tab menu, "Remote sessions" (from any space; on another machine the viewer runs there, from that machine's own herdr-app folder). It opens a tab running `bin/herdr-browser-view --remote`,
  or selects the one already open.
- The viewer is the Task Browser's (`docs/parity/tasks.md`) pointed at the profile `remote`.

## Profile and sign-in

- Profile folder `~/.herdr/browser/remote`, session `herdr-remote`. The person signs in once in the tab; the profile keeps it.
- `bin/herdr-browser` refuses the name `remote` for every caller except the viewer (exit 4), including `snapshot`,
  `screenshot`, `get` and `--name`. The viewer passes `--own` and `HERDR_BROWSER_VIEWER=remote`.
- The guard stops ordinary use and slips. An agent runs as the same user, so it could still read the folder or call agent-browser directly; the guard does not stop that.
- Nothing copies or reads the profile's cookies or storage.

## Memory

- Chrome runs only while the tab is on screen. `tabs-tasks` touches `~/.herdr/browser/remote.view` (on the space's machine when the space is on another) every 3 s while the tab is
  the shown tab of the shown space and the window is visible.
- The viewer closes the browser once that file is 20 s stale ("Paused") and opens it again when it turns fresh.
- The viewer closes the browser when it ends (tab closed).
