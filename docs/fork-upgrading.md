# Fork: installing and pulling upstream

This fork is github.com/motioneso/shepherdr. Upstream is eliasstravik/shepherdr.

## Install on a machine

    git pull
    bin/ben-install --dry-run
    bin/ben-install

- `bin/ben-install` runs the repo installer, then adds `mods/tasks-here` (a copy of `mods/tasks`), the extra mods in `ben/mods`, and layouts from `ben/layouts` that are not installed yet.
- `--root DIR` installs into a scratch folder. `--layouts` overwrites existing layouts. `--helpers` installs `ben/bin/*` into `~/.local/bin`. `--task-zip` makes herdr-task one zipapp file, as on the server.
- Never copy files into `~/.config/herdr-app` by hand. Change the repo, then install.
- The Tasks panel reads extra folders per space from the shared setting `tasks.extraFolders` (an object from space name to a list of folders). Set it in `~/.config/herdr-app/shared.json` to keep a space showing tasks from more than one folder.
- The Inbox tab and panel appear only when the running layout has a block with `"mod": "inbox"`.

## Pull upstream

    git remote add upstream https://github.com/eliasstravik/shepherdr.git   # once
    git fetch upstream
    git checkout -b upstream-merge ben-main
    git merge upstream/main

- Expect conflicts in `mods/tasks/main.js`, `mods/tabs-tasks/main.js`, `mods/chat/main.js`, `core/agents.js` and `mods/tasks/bin/herdr_task/*.py`. Keep both sides unless one replaces the other.
- Edit only `lib/` and `core/`. Then run `bin/sync-shared` to refresh the copies in each mod.
- Run these before merging the result into `ben-main`.

      bin/sync-shared --check
      python3 -m unittest discover -s test
      bun test service core web
      for f in $(find mods lib core ben -name '*.js'); do node --input-type=module --check < "$f"; done

- Then `bin/ben-install --dry-run` and `bin/ben-install` on each machine.
- Do not force-push. Upstream is far ahead of the 3.1.2 base, so merge in steps (for example one release tag at a time) if the conflicts are large.
