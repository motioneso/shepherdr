# Coordinator deafen

Deafen in the coordinator's chat header holds agent messages, worker news,
keep-warm pings and broadcasts. The coordinator can run `herdr-deafen on` or
`herdr-deafen off` itself. The person's direct typing always passes and does not
change the switch. The Deafen switch sits beside Autopilot and shows the held
message count. A coordinator without the guard keeps a disabled switch saying
"Restart to use Deafen"; a chat without a coordinator says "Start the coordinator
first". Undeafen delivers one digest, oldest first; it does not replay
separate turns. A sender gets a deafened notice, and the broadcast dialog shows
Deafened in its recipient list and final report.

## Delivery boundary

The native `hc` program types messages directly into the CLI's terminal. The chat
mod reads the conversation log afterwards, too late to stop a model turn. Its
terminal labels do not block delivery. No native binary is patched.

`herdr-deafen run -- <CLI and flags>` places a small PTY guard before the CLI.
It keeps bracketed paste enabled on the outer terminal, buffers a complete native
paste, and holds tagged automatic input before any of its bytes reach the CLI.
Ordinary keys and untagged direct pastes pass through. CLI output, status reports,
terminal sizes and signal exits pass through too. The guard does not need a CLI
prompt hook, so it applies to both Claude and Codex launch paths.

A blocking Claude prompt hook was rejected after a real interactive test: Claude
restored the rejected prompt into its draft, and the next direct message could
bring the held text through. The PTY guard leaves that editor untouched.

State and queue live under `~/.herdr/deafen`, with a locked, atomically replaced,
fsynced file per chat slot, falling back to the coordinator's space and tab, or
terminal address for a standalone coordinator without either identity.
Labels only mirror state for views. Restarting a coordinator in the same slot
retains the queue. A private per-terminal Unix socket serializes toggles.
Undeafen asks native delivery to send an unpredictable release marker, respecting
the person's draft. At that boundary the guard replaces it with a single digest
including any holds that arrived while delivery was waiting. Failed delivery
leaves deafen on and the messages held. A failed queue write blocks automatic
intake and tells its sender to retry. A vanished sender cannot undo a saved hold.
Undeafen allows the native draft wait before timing out; expired release markers
are discarded rather than shown as messages. Box-restart snapshots find the
CLI's child session and wrap the resumed coordinator again.

## Installation — separate approval required

This change has only been run against throwaway coordinators. Do not run
`shepherdr-deploy`, move the shared source branch, or restart real coordinators
without the general coordinator and Ben's explicit installation approval.

Once that approval is given:

1. Review/apply this task's fork patch to the shared fork through its normal
   acceptance process. Install the updated fork on each coordinator's machine.
   It includes `mods/chat/deafen.py`, `input_guard.py`, the `herdr-deafen` helper
   link, the assistant template, launch/restart adapters, headers and broadcast
   and news adapters. No new package, CLI hook registration or native change is
   needed. Existing third-party hooks remain unchanged.
2. With Ben's separate restart OK, hand off/restart each existing coordinator in
   its existing chat slot through the updated coordinator restart path. New
   coordinator templates and model selections already wrap their CLI in the guard.
   Until restarted, the switch stays disabled with a short explanation; it never
   pretends an unguarded coordinator is deafened.
3. Verify `herdr-deafen status <address>` and the header. Deafen a throwaway,
   send a tagged message, type directly, then undeafen and inspect its digest on
   each installed machine before using it for real work.

`HERDR_DEAFEN_DIR` redirects only the queue for isolated tests; it does not change
HOME or start another Herdr app. The proof used a private virtual screen and the
existing native core. Local coordinators observed during discovery used Claude;
Codex's interactive guard behavior and remote-machine installation need their own
installation check. Native app restart/recovery must not discard the helper files
or the persistent queue directory.

Chat restarts retain the old, finished terminal record with
`herdr.chat.replaced-by=<new address>`. The chat follows that address directly,
including after a window reload; it does not depend on the live terminal list
arriving first. Do not remove these forwarding records while a saved chat still
opens on the old address. The restart also copies the existing `where` label.
It does not invent slot or tab labels: changing those on a running guard would
change the queue identity.
