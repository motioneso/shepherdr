# Coordinator deafen — draft, not ready to install

The queue, command, header controls and broadcast report are implemented. The
UserPromptSubmit delivery gate is **not sufficient in interactive Claude Code**.
Do not deploy this draft as a working deafen feature.

The real throwaway-session test on Claude Code 2.1.334 held a tagged hc message
and sent its sender a receipt, with no model turn for that message. Claude then
restored the rejected input into its editor. The next direct message was joined
to that rejected text: depending on its position, it was blocked too or brought
the held text into the model. `suppressOriginalPrompt` only hides the original
text in the rejection notice. It does not clear the editor.

The process-mode hook tests did not expose this interactive behavior. A terminal
input guard or a native delivery gate still needs a decision. Do not try to
clear the editor with delayed key presses, which could erase the person's draft.

## Proposed installation, after a working gate is agreed

The installer would copy `mods/chat/deafen.py`, link it as `herdr-deafen`, add a
UserPromptSubmit command for it to both CLI settings, and install the changed
headers, broadcast logic and assistant template. Codex requires hooks enabled
and the new hook definition trusted. No live settings or hook scripts were
edited during this work. Neither CLI currently has a fork-owned prompt hook to
extend in place; third-party hooks must stay intact.

State lives in locked files under `~/.herdr/deafen`, keyed by chat slot (or
terminal address without a slot). Core labels only mirror it for views. Failed
digest delivery keeps both the queue and deafen state. Direct typing does not
disable deafen. Queue tests cover concurrent senders and replacement in a slot.

Claude's project settings watcher picked up new registration in a running
throwaway session. Editing an already registered script also took effect on
the next prompt. Adding registration to an explicit `--settings` file in a
running print-mode session did not load dynamically. Codex supports blocking
UserPromptSubmit hooks, but its interactive draft behavior is not verified.
