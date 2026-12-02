# Remote sessions

A tab that shows claude.ai/code, so a Claude Remote Control session can be picked and typed into from Herdr.

## How it opens

- New-tab menu, "Remote sessions" (from any space; on another machine the viewer runs there, from that machine's own
  herdr-app folder). It opens a tab running `bin/herdr-remote-view`, or selects the one already open.
- The browser is camofox, the stealth browser run as the user service `camofox-browser` (127.0.0.1:5185). claude.ai
  does not show its "prove you're not a bot" check to it. The viewer talks to camofox's HTTP API: a screenshot for each
  picture, `/click` with page coordinates, `/type` (keyboard mode), `/press`, `/mouse-wheel`, `/viewport`.
- Camofox must run on the computer where the viewer runs. A computer without it shows a note saying so.

## Sign-in and the camofox user

- camofox keeps one browser for every client and tells clients apart by a user name. The viewer's user is a random
  name (`herdr-remote-` and 36 hex digits) made on the first run and kept in `~/.herdr/browser/remote.camofox`
  (mode 600). Only `bin/herdr-remote-view` reads it. It never prints it, passes it in argv or logs it.
- camofox saves that user's cookies and storage under `~/.camofox/profiles/` when its session is closed and restores
  them when the session is made again, so the person signs in once.
- Agents reach camofox through its MCP tools, and each of those uses a user name of its own (`mcp-<uuid>` by
  default). No agent is given this one, so nothing selects the sign-in by accident.
- Limits. camofox has no login. The name is in `remote.camofox`, in `~/.camofox/profiles/<hash>/meta.json` (beside the
  saved cookies) and in camofox's request log (`journalctl --user -u camofox-browser`), once per picture request. Any other camofox client that knows the name can also read its cookies and saved state. Any process running as the same
  user that goes looking can find it and drive or read the sign-in. This stops slips, not that.
- `bin/herdr-browser` still refuses the name `remote` (exit 4) for agent-browser, so an agent cannot make a Chrome
  profile by that name.

## Memory

- The camofox page exists only while the tab is on screen. `tabs-tasks` touches `~/.herdr/browser/remote.view` (on the
  space's machine when the space is on another) every 3 s while the tab is the shown tab of the shown space and the
  window is visible.
- The viewer closes its camofox session (the page, after camofox saves the sign-in) once that file is 20 s stale
  ("Paused"), opens it again when the file turns fresh, and closes it when the tab ends.
- camofox's own browser stays up for 5 minutes after its last session closes, then stops itself. Agents share that
  browser, so the number after closing depends on what they are doing.

## Drawing

- Screenshots are asked for every 120 ms for 3 s after a change or input, else every 700 ms. A picture is drawn only
  when its bytes differ from the one on screen, so a still page writes nothing to the terminal.
- A new picture goes up as a second Kitty image and the old one is deleted after, so nothing blanks between
  them. The screen is cleared only when the state changes or the size does.
- The page is sized to the terminal's pixel area (at most 1600 x 1000), so text is the size the page drew it.

## Keys and mouse

- Click, wheel and keys are sent in order through one queue. Typed characters are sent together. A new line in pasted
  text is sent as Shift+Enter, so a paste never sends the message. Ctrl+V pastes the desktop clipboard (wl-paste).
- Not supported: dragging, double-click, right-click, hover.
