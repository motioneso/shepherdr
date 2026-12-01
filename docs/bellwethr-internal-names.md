# Bellwethr: internal names still called Shepherdr

GENE-55 renamed only what people see (window title, headings, messages, web app name, icons). The names below are
unchanged on purpose. Each row says what breaks if it is renamed alone.

| Name | Where | What breaks if renamed alone |
|---|---|---|
| Repo `~/code/shepherdr-fork`, GitHub `motioneso/shepherdr` | disk, `origin` | devices.json `repo` path, every task worktree under `~/general/.scratch/*/fork`, installer's recorded source path, links to the repo |
| `shepherdr-deploy` command, `~/.config/shepherdr-deploy/`, `~/.local/share/shepherdr-src/` | server | the deployer runs from `shepherdr-src/current`; state.json, devices.json, the units below and the Mac's copy all use these paths |
| User units `shepherdr.service`, `shepherdr-deploy.service/.timer/.path`, `shepherdr-restart.service`; Mac `dev.shepherdr.service.plist` | systemd, launchd | enabled symlinks and linger boot start; deploy `setup` writes these names; a rename needs stop, remove, re-enable on both machines |
| `shepherdr` installer command (`bin/shepherdr`, `install.sh`), its `doctor/web/whisper` subcommands | `~/.local/bin`, docs, messages that say "run `shepherdr doctor`" | every message and doc that quotes it, other machines' `INSTALL_THERE` hand-off |
| `~/.herdr/shepherdr/` (token, web.json) | all machines | the service and the settings mod read the token here; the web link and QR go missing |
| `~/.herdr/shepherdr.json` (+ `.bak-*`) | all machines | every setting (herdr-task and settings window) reads this file; a rename resets settings |
| `~/.local/share/shepherdr/` | service install | the service unit points here; web build lives here |
| Web path `/shepherdr/` (tailscale serve, `service/main.ts`, `live.ts`), `/shepherdr-settings/...` URLs | tailnet | phones' saved links and home-screen apps break; push subscriptions are tied to the origin path |
| Mod folders `shepherdr-settings`, `workspace-chrome-shepherdr`; `mod.json` names | `mods/`, `lib/addons.json`, `lib/COPIES` | mod names key each mod's saved state under `data/<mod>`; AGENTS.md says change with care |
| Layout `shepherdr.json`, `shepherdr-here.json`, key context `layout:shepherdr` (`keys.json`) | `layouts/`, `~/.config/herdr-app/layouts`, shared.json `layout`, deploy `CORE_LAYOUTS` | the active layout choice on every machine, the layout sync in shepherdr-deploy, key bindings |
| Layout node id `shepherdr-settings`, JS names `readShepherdr`, `shepherdrFor`, `SHEPHERDR_FILE`, class `ShepherdrSettings` | code | internal only; safe to rename together with the file and mod renames above |
| `HERDR_*` / Herdr names (`herdr-task`, `herdr-app`, `hc`) | not ours | Herdr's own; stay |
| Mac `Herdr.app` (bundle name, `Herdr.icns`) | `/Applications` | a signed bundle replaced by Herdr's own updates; see the notes on what was changed there |
| Docs, comments, CHANGELOG, README, RECIPE.md, test fixtures, `assets/buttons/install-shepherdr.svg`, CLI/installer messages | repo | none at run time; README is the human's (AGENTS.md) so it needs Ben's yes |

## Proposed follow-up, in order

1. Docs, comments, installer and CLI messages: prose only, no behaviour change. README only with Ben's yes.
2. Add `bellwethr` as an alias beside each command (`bellwethr`, `bellwethr-deploy`) that runs the old one. Nothing moves.
3. Web path: serve both `/bellwethr/` and `/shepherdr/` (redirect the old one), then update phone links.
4. Data folders: the service reads the new folder first and falls back to the old one; copy on first run; keep the old one for one release.
5. Units and the deploy: one machine at a time (server first, then the Mac): new unit names, enable, stop old, check a deploy.
6. Mod, layout and key-context names last, with a migration of saved state (`data/<mod>`, shared.json `layout`, keys).
7. Rename the repo and GitHub remote after everything stops pointing at the old path; fix devices.json and task worktrees.
