"""The command line, and running herdr-task on another machine (--on)."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys

from .base import bundle, Fail, guard, now, run, STORE, sync_held, VERSION
from . import restart
from .agents import LINE_MAX, SUMMARY_MAX
from .launch import cmd_allow, name_tabs
from .commands import (
    cmd_accept, cmd_add, cmd_alert, cmd_ask, cmd_comment, cmd_config, cmd_edit, cmd_fix, cmd_list, cmd_merge, cmd_order,
    cmd_ready, cmd_reject, cmd_resume, cmd_review, cmd_review_more, cmd_reviewed, cmd_rm, cmd_show, cmd_start, cmd_state,
    cmd_note, cmd_status, cmd_switch, cmd_unarchive, cmd_where, cmd_hold,
)
from .tick import cmd_tick
from .backups import cmd_backup, cmd_restore_spaces
from .automations import auto_list, cmd_auto, cmd_scheduler, cmd_track, EVENTS, HOW
from .machines import cmd_assistants, cmd_machines, cmd_sync_auto, cmd_tell
from .autopilot import cmd_autopilot, cmd_complete, cmd_progress
from .home import cmd_home
from .warm_context import cmd_warm_context


# ---- another machine ------------------------------------------------------------------------

def install_secret(machine):
    """herdr-secret goes along to another machine (its `install --on`: no values, only the
    command), so agents there can ask for and use secrets. Best effort, again when it changed."""
    path = shutil.which("herdr-secret")
    if not path or sync_held():
        return
    with open(os.path.realpath(path), "rb") as f:
        digest = hashlib.sha1(f.read()).hexdigest()
    mark = os.path.join(STORE, ".remote", f"{machine}.secret")
    try:
        with open(mark) as f:
            if f.read().strip() == digest:
                return
    except OSError:
        pass
    r = subprocess.run([path, "install", "--on", machine], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode == 0:
        os.makedirs(os.path.dirname(mark), exist_ok=True)
        with open(mark, "w") as f:
            f.write(digest)


# Run on the other machine in one hc exec: prints "own" (else "plain") when its herdr-task is a link or it holds a
# Shepherdr install (its entry script under ~/.config/herdr-app), so a zipapp never replaces that.
OWN_INSTALL = ('if [ -L "$HOME/.local/bin/herdr-task" ] || '
               '[ -e "$HOME/.config/herdr-app/mods/tasks/bin/herdr-task" ]; then echo own; else echo plain; fi')


def remote(machine, argv):
    """Runs herdr-task on the machine that holds the folder (installing it there first), then
    names a new tab from here, where the window is."""
    body = bundle()
    digest = hashlib.sha1(body).hexdigest()
    mark = os.path.join(STORE, ".remote", machine)
    target = ".local/bin/herdr-task"
    try:
        with open(mark) as f:
            installed = f.read().strip() == digest
    except OSError:
        installed = False

    warned = []

    def install():
        held = sync_held()
        if held:
            raise Fail(f"herdr-task isn't current on {machine}, and copies to other machines wait: {held}. "
                       "Run `shepherdr doctor` once the install is whole.")
        guard(["hc"])
        probe = run(["hc", "exec", "--on", machine, "--", "sh", "-c", OWN_INSTALL])
        answer = probe.stdout.strip() if probe.returncode == 0 else ""
        if answer != "plain":
            # Its own install, or no clear answer: nothing is written, the copy there runs.
            if answer == "own" and not warned:
                warned.append(1)
                sys.stderr.write(f"herdr-task: {machine} runs its own Shepherdr install; update it there\n")
                os.makedirs(os.path.dirname(mark), exist_ok=True)
                with open(mark, "w") as f:
                    f.write(digest)
            return
        r = subprocess.run(["hc", "file", "write", "--on", machine, target], input=body, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if r.returncode != 0:
            raise Fail(f"Couldn't install herdr-task on {machine}: {r.stderr.decode().strip()}")
        run(["hc", "exec", "--on", machine, "--", "chmod", "+x", target], check=True)
        os.makedirs(os.path.dirname(mark), exist_ok=True)
        with open(mark, "w") as f:
            f.write(digest)

    # Held (base.sync_held): no copy goes; the copy already there runs.
    if not installed and not sync_held():
        install()
    install_secret(machine)
    if argv[:1] == ["tick"]:
        # Its start limits live in Settings here, where the window is (HERD-40).
        from .settings import machine_limits
        argv = [*argv, "--machine", machine, "--hold", json.dumps(machine_limits(machine))]
    call = ["hc", "exec", "--on", machine, "--", "sh", "-c", 'exec "$HOME/.local/bin/herdr-task" "$@"', "herdr-task", *argv]
    r = run(call)
    if r.returncode == 127 or "not found" in r.stderr and not r.stdout:
        install()
        r = run(call)
    sys.stderr.write(r.stderr)
    out = r.stdout
    if r.returncode == 0 and "--json" in argv:
        try:
            d = json.loads(out)
        except ValueError:
            d = None
        if isinstance(d, dict):
            left = name_tabs([(f"{machine}/{x['tab']}", x["name"]) for x in d.get("rename") or []])
            if d.get("rename"):
                d["rename"], d["named"] = left, not left
            for k in ("tab", "terminal"):
                if isinstance(d.get(k), str) and "/" not in d[k]:
                    d[k] = f"{machine}/{d[k]}"
            out = json.dumps(d) + "\n"
    sys.stdout.write(out)
    return r.returncode


# ---- cli ------------------------------------------------------------------------------------

def cmd_restart(args):
    if args.restart == "start":
        only = [address.strip() for address in (args.only or "").split(",") if address.strip()]
        result = restart.start(now(), only=only or None, dry_reboot=args.dry_reboot, power_off=args.shutdown)
    elif args.restart == "status":
        result = restart.active_run()
        if result is not None:
            stopped = sum(rec.get("status") == "stopped" for rec in result["agents"].values())
            total = len(result["agents"])
            result = {**result, "stopped": stopped, "total": total,
                      "ready": result["phase"] == "winding-down" and stopped == total}
    elif args.restart == "stopped":
        restart.mark_stopped(args.address)
        result = None
    else:
        {"cancel": restart.cancel, "force": restart.force, "retry": restart.retry, "daemon": restart.daemon}[args.restart]()
        result = None
    if args.json:
        print(json.dumps(result or {}))
    elif result:
        print(result["phase"])
        if "total" in result:
            print(f"{result['stopped']} of {result['total']} stopped")
    elif args.restart == "status":
        print("No restart is running")


def main():
    argv = sys.argv[1:]
    if argv[:1] == ["--on"] and len(argv) > 1:
        if argv[2:3] == ["restart"]:
            print("herdr-task: Restart commands run on this machine only", file=sys.stderr)
            return 1
        return remote(argv[1], argv[2:])
    if argv[:1] == ["--version"]:
        print(VERSION)
        return 0

    p = argparse.ArgumentParser(prog="herdr-task", description="Herdr's tasks: add, start and finish work for a folder.",
                                epilog="Run on another machine's folder: herdr-task --on <machine> <command> ...")
    sub = p.add_subparsers(dest="cmd")

    def cmd(name, fn, help, id=True):
        c = sub.add_parser(name, help=help)
        if id:
            c.add_argument("id", help="task id (4, #4 or its key)")
        c.add_argument("--folder", help="the task folder (default: here)")
        c.add_argument("--json", action="store_true")
        c.set_defaults(fn=fn)
        return c

    def notes_opts(c):
        c.add_argument("--start-notes", help="this task's own \"When a task starts\" notes, replacing the folder's (\"\": the folder's)")
        c.add_argument("--finish-notes", help="this task's own \"When a task finishes\" notes, replacing the folder's (\"\": the folder's)")

    def task_opts(c):
        c.add_argument("--type", dest="task_type", help="llm-pick task type (build, build-quick, build-hard, debug, plan, review, review-final, cad, 3d, research, image, ui, long-run, bulk)")
        c.add_argument("--agent", help="the CLI its agent runs (claude, agy, codex, opencode, muse, auto; default: Settings' Workers)")
        c.add_argument("--model", help="its agent's model, an id or alias (default: Settings'; \"default\": the CLI's own)")
        c.add_argument("--effort", help="its agent's effort: low, medium, high, xhigh, max... (default: Settings')")
        c.add_argument("--reviewer", help="the CLI its agent's review uses (default: Settings' Reviewer, else the other CLI)")
        c.add_argument("--reviewer-model", help="the reviewer's model")
        c.add_argument("--reviewer-effort", help="the reviewer's effort")
        c.add_argument("--set", action="append", metavar="KEY=VALUE",
                       help="one task's setting, a line of its brief's Settings block: review=on|off, review.rounds=1..10, "
                            "review.mustFix=blocker|major|minor, proof=on|off, merge=\"on its own\"|\"after checks\"|\"ask me first\" (\"\": Settings' again)")
        c.add_argument("--base", help="the branch its worktree branches from and merges into (default: its space's Base branch "
                                      "setting, else the folder's current branch)")

    def agent_opts(c):
        c.add_argument("--agent", help="agent key (claude, codex, ...)")
        c.add_argument("--argv", help="how to start it, as a JSON list (default from --agent)")

    cmd("where", cmd_where, "the task folder and store for a folder", id=False)
    c = cmd("list", cmd_list, "list tasks", id=False)
    c.add_argument("--all", action="store_true", help="every folder's tasks on this machine")
    c.add_argument("--archived", action="store_true", help="the archived tasks instead (Done ones archive themselves after a week), latest first")
    c = cmd("add", cmd_add, "add a task; prints its id", id=False)
    c.add_argument("title")
    c.add_argument("--prompt")
    c.add_argument("--prompt-file")
    task_opts(c)
    notes_opts(c)
    g = c.add_mutually_exclusive_group()
    g.add_argument("--here", action="store_true", help="work in the folder itself")
    g.add_argument("--worktree", action="store_true", help="work in a git worktree (default in repos)")
    c.add_argument("--after", help="start only once these tasks are done: 3,5; another folder's by its id (WEB-2), another "
                                   "machine's with the machine first (vm-b:HAT-12)")
    c.add_argument("--space", help="the space it's for, whose settings it takes (default: yours)")
    c.add_argument("--order", type=int, metavar="N", help="its place in To do: 1 is the top (default: after the ordered tasks)")
    c = cmd("show", cmd_show, "one task")
    c.add_argument("--evidence", action="store_true", help="with what its Accept card shows: commits, changed files, checks and its proof")
    c.add_argument("--snapshot", action="store_true", help="as stored, at once: no waiting for the list's lock, no asking its agents (nothing is written)")
    c = cmd("start", cmd_start, "start a task's agent (no tab: an hc child of the space's coordinator)")
    agent_opts(c)
    c.add_argument("--space")
    c.add_argument("--parent", help="a coordinator's terminal: the agent's hc parent (default: the space's coordinator)")
    c.add_argument("--now", action="store_true", help="skip the queue")
    g = c.add_mutually_exclusive_group()
    g.add_argument("--here", action="store_true")
    g.add_argument("--worktree", action="store_true")
    c = cmd("ready", cmd_ready, "a worker's task is finished (worktree tasks: committed): it waits in Ready for the person's Accept (opens a pull request on GitHub)")
    c.add_argument("--summary", help=f"what the person now sees or can do, in plain words, at most {SUMMARY_MAX} characters "
                                     "(no file names, flags or jargon); longer is refused")
    c.add_argument("--details", help="optional: a few short bullets in plain words (one \"- \" per line): what changed for the "
                                     "person first, then how it was checked; file names only where they help; never one dense "
                                     "paragraph. Folded under Details in the Accept card")
    c.add_argument("--proof", help="its proof artifact's id (herdr-artifact publish prints it); default: its newest artifact titled \"... · Proof\"")
    c.add_argument("--agents-md", help="\"For AGENTS.md\": one line about setting up or testing this repo that the next agent "
                                       "would need and AGENTS.md lacks; the Coordinator decides whether to add it")
    c = cmd("reviewed", cmd_reviewed, "a task's agent records one review round of its current commit (Review: on): ready then "
                                      "accepts that commit; uses one of its Review rounds")
    c.add_argument("--report", help="the round's findings in a line (levels, what was fixed)")
    cmd("review-more", cmd_review_more, "the Coordinator gives a task one more review round, once all are used (never its own agent)")
    c = cmd("status", cmd_status, "a task's agent says what it's doing now, at the start and each natural step: status 4 \"Fixing the two failing tests\" --done 40 --left 5m")
    c.add_argument("text", help=f"what it is doing, at most {LINE_MAX} characters (longer is cut at a word)")
    c.add_argument("--done", type=int, help="how far through the whole task, 0-100 (%%)")
    c.add_argument("--left", help="your best guess of how long is left: 5m, 90s, 1h30m; on every status, the first too (a rough guess beats none)")
    c = cmd("ask", cmd_ask, "the task's agent (or its Coordinator) has a question only the person can answer: ask 4 \"Ship to prod?\"; --clear takes it back")
    c.add_argument("text", nargs="?", help="the question, in plain words (not needed with --clear)")
    c.add_argument("--clear", action="store_true", help="remove the flagged question")
    c = cmd("alert", cmd_alert, "tell the person something that can't wait: a toast and a sound (a Coordinator's follow its space's Notify): alert \"Deploy is down\" --body \"why\"", id=False)
    c.add_argument("title", help="what can't wait, a few words")
    c.add_argument("--body", help="why, a line or two")
    c.add_argument("--task", help="the task it's about (a Coordinator's alert about one of its tasks always reaches the person)")
    cmd("done", lambda a: cmd_state(a, "done"), "mark done (the person's call: only when they ask; agents finish with ready)")
    c = cmd("accept", cmd_accept, "the person's Accept on a Ready task: merges first when there is something to merge, then done")
    agent_opts(c)
    c.add_argument("--space")
    c.add_argument("--comment", help="optional comment sent to the space's Coordinator after accepting")
    c = cmd("comment", cmd_comment, "send the person's comment on a Ready task to the space's Coordinator (keeps the task Ready)")
    c.add_argument("text", help="the comment to send to the Coordinator")
    c = cmd("reject", cmd_reject, "reject a Ready task: moves it back to Working and tells the space's Coordinator changes are required")
    c.add_argument("reason", nargs="?", help="optional comment explaining what changes are required")
    cmd("reopen", lambda a: cmd_state(a, "reopen"), "undo done or ready; a queued task goes back to to do")
    c = cmd("note", cmd_note, "add a short note to a task in any state (kept with the time and who added it; shown in show and the task view): note RG-643 \"On hold until the terrain fix lands\"")
    c.add_argument("text", help="the note, in plain words")
    c.add_argument("--by", help="who is adding it (default: the caller's role, else the person)")
    c = cmd("hold", cmd_hold, "put a task on hold: no stopped, needs-you or failed alerts, and nothing starts, nudges or restarts it, until unhold")
    c.add_argument("--why", help="the reason: saved as a note and shown on the hold marker")
    cmd("unhold", lambda a: cmd_hold(a, False), "take a task off hold: it returns to how it was, and alerts resume from then on")
    cmd("unarchive", cmd_unarchive, "bring an archived task back into its list (only when the person asks; writing to it does too)")
    c = cmd("edit", cmd_edit, "change a task")
    c.add_argument("--title")
    c.add_argument("--prompt")
    c.add_argument("--prompt-file")
    task_opts(c)
    notes_opts(c)
    c.add_argument("--after", help="start only once these tasks are done: 3,5, WEB-2, vm-b:HAT-12 (\"\" clears)")
    g = c.add_mutually_exclusive_group()
    g.add_argument("--here", action="store_true")
    g.add_argument("--worktree", action="store_true")
    c.add_argument("--order", type=int, metavar="N", help="move it to place N in To do (1 is the top)")
    c = cmd("order", cmd_order, "set a To do task's place in the To do list: order HAT-4 2, or --first, --last, --before HAT-3, --after HAT-3, --clear")
    c.add_argument("position", nargs="?", type=int, help="its place, 1 is the top (past the end: last)")
    g = c.add_mutually_exclusive_group()
    g.add_argument("--first", action="store_true", help="the top of To do")
    g.add_argument("--last", action="store_true", help="the bottom of To do")
    g.add_argument("--before", metavar="ID", help="just above this To do task")
    g.add_argument("--after", metavar="ID", help="just below this To do task")
    g.add_argument("--clear", action="store_true", help="no place of its own: after the ordered tasks")
    cmd("rm", cmd_rm, "remove a task")
    c = cmd("config", cmd_config, "this folder's settings", id=False)
    c.add_argument("--prefix", help="task ids' prefix, 2 to 5 letters (HAT -> HAT-4); unique on this machine")
    c = cmd("tick", cmd_tick, "start queued tasks that can go; mark merged ones done (Herdr runs this)", id=False)
    c.add_argument("--machine", help=argparse.SUPPRESS)  # this machine's name, from Herdr's window (HERD-40)
    c.add_argument("--hold", help=argparse.SUPPRESS)  # its start limits as JSON, from Settings > Machines
    c = sub.add_parser("review")  # reviewers herdr-task started before agents reviewed their own work
    c.add_argument("id")
    c.add_argument("--folder")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_review)
    c.add_argument("--pass", dest="passed", action="store_true", help="nothing that must be fixed")
    c.add_argument("--changes", help="what must be fixed, for the worker")
    c.add_argument("--changes-file")
    c.add_argument("--notes", help="suggestions with a pass")
    c = cmd("scheduler", cmd_scheduler, "run automations and the queue (herdr-core keeps one as herdr-automations)", id=False)
    c.add_argument("--ensure", action="store_true", help="start it if automations need it and it isn't running")
    c.add_argument("--once", action="store_true", help="one round, then exit")
    cmd("backup", cmd_backup, "save a backup of every connected machine's spaces and the sidebar now (the scheduler does every 10 minutes)", id=False)
    c = cmd("restore-spaces", cmd_restore_spaces, "dry run: what a backup would recreate (no backup: list them)", id=False)
    c.add_argument("backup", nargs="?", help="a backup's name or folder, or latest")
    au = sub.add_parser("auto", help="automations: a saved task that a time or an event adds again").add_subparsers(dest="auto")

    def auto_cmd(name, help, id=True, fields=False):
        c = au.add_parser(name, help=help)
        if id:
            c.add_argument("id", help="automation id (HAT-A1, A1 or 1)")
        c.add_argument("--folder")
        c.add_argument("--json", action="store_true")
        c.set_defaults(fn=cmd_auto)
        if fields:
            c.add_argument("--prompt")
            c.add_argument("--prompt-file")
            c.add_argument("--every", help=HOW)
            c.add_argument("--on", help="events, comma-separated: " + ", ".join(EVENTS))
            c.add_argument("--match", help="only tasks whose title has these words, or branch:<glob>")
            c.add_argument("--agent")
            c.add_argument("--space", help="the space its tasks start in (default: yours)")
            c.add_argument("--parent", help="its tasks' agents' parent (default: you)")
            g = c.add_mutually_exclusive_group()
            g.add_argument("--here", action="store_true")
            g.add_argument("--worktree", action="store_true")
        return c
    c = auto_cmd("add", "add an automation", id=False, fields=True)
    c.add_argument("title")
    c = auto_cmd("edit", "change an automation", fields=True)
    c.add_argument("--title")
    c = auto_cmd("list", "this folder's automations", id=False)
    c.add_argument("--all", action="store_true", help="every folder's on this machine")
    c.set_defaults(fn=auto_list)
    auto_cmd("show", "one automation")
    auto_cmd("pause", "stop it firing")
    auto_cmd("resume", "let it fire again")
    ap = sub.add_parser("autopilot", help="a space's Coordinator woken on a schedule or by events, with the heartbeat "
                        "(one schedule, events and heartbeat for every space; each space switches it on)").add_subparsers(dest="autopilot")

    def ap_cmd(name, help, space=True, everywhere=False):
        c = ap.add_parser(name, help=help)
        if space:
            c.add_argument("--space", help="the space (default: the Coordinator's own)")
        if everywhere:
            c.add_argument("--everywhere", action="store_true", help="the schedule and events every space works from")
        c.add_argument("--json", action="store_true")
        c.set_defaults(fn=cmd_autopilot)
        return c
    ap_cmd("show", "this space's Autopilot (or --everywhere: the one schedule and events): when it wakes, next and last wake, progress", everywhere=True)
    c = ap.add_parser("list", help="the schedule and events every space works from, and each space's Autopilot on this machine")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_autopilot)
    ap_cmd("on", "turn it on in this space (makes the heartbeat file)")
    ap_cmd("off", "turn it off in this space")
    c = ap_cmd("set", "when every space on Autopilot wakes (the same in every space: --everywhere; --space refuses)", everywhere=True)
    c.add_argument("--every", help=HOW + ' "" or off: no schedule.')
    c.add_argument("--on", help="task events that wake it, comma-separated (\"\": none): " + ", ".join(EVENTS))
    c.add_argument("--idle-limit", type=int, help="empty wakes in a row (progress --idle) after which a space's Autopilot turns off (default 3)")
    ap_cmd("run-now", "wake its Coordinator now (queued until it is idle)")
    c = ap_cmd("heartbeat", "the heartbeat file every space works from (made with a starter when missing)", everywhere=True)
    c.add_argument("--text", help="replace the heartbeat's words")
    c.add_argument("--read", action="store_true", help="include the heartbeat's words in the answer")
    c = sub.add_parser("progress", help="a Coordinator on Autopilot saves its progress and next step: progress \"Started HAT-4; next: check its review\"")
    c.add_argument("text")
    c.add_argument("--idle", action="store_true", help="this wake found nothing to do: empty wakes in a row turn Autopilot off")
    c.add_argument("--space")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_progress)
    c = sub.add_parser("complete", help="a Coordinator on Autopilot proved its heartbeat's stopping goal: turns Autopilot off")
    c.add_argument("evidence")
    c.add_argument("--space")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_complete)
    auto_cmd("rm", "remove it")
    auto_cmd("run-now", "add and start its task now")
    ma = sub.add_parser("machines", help="other machines: keep the task tools in step there (sync), and what each machine reaches (reach)").add_subparsers(dest="machines")
    c = ma.add_parser("sync", help="install or update herdr-task, its helpers and the role templates on every connected machine (current ones are skipped)")
    c.add_argument("machine", nargs="*", help="only these machines (default: every connected one)")
    c.add_argument("--check", action="store_true", help="only report each machine: current, out of date (and what), or can't reach; exits 1 unless all are current")
    c.add_argument("--force", action="store_true", help="also replace a template someone changed there, or a newer copy")
    c.add_argument("--auto", action="store_true", help=argparse.SUPPRESS)
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=lambda a: cmd_sync_auto(a.machine) if a.auto else cmd_machines(a))
    c = ma.add_parser("reach", help="the reach map: the machines this one reaches (herdr-core links, ssh, Tailscale), and through each, what that one reaches")
    c.add_argument("--refresh", action="store_true", help="check every link now (default: the scheduler's map, at most 10 minutes old)")
    c.add_argument("--quiet", action="store_true", help=argparse.SUPPRESS)
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_machines)
    ho = sub.add_parser("home", help="a machine's home Coordinator: show (default) says whether you are one and how the machine is now")
    ho.set_defaults(fn=cmd_home, home=None, json=False)
    hs = ho.add_subparsers(dest="home")
    c = hs.add_parser("show", help="whether you are this machine's home Coordinator (or the main machine's), its health, stuck processes and leftover worktrees")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_home)
    c = hs.add_parser("report")  # the main machine's round reads another machine with it
    c.add_argument("--spaces")
    c.add_argument("--since", type=int)
    c.add_argument("--news-only", action="store_true")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_home)
    c = hs.add_parser("pass", help="one home round now (the scheduler runs one every minute)")
    c.add_argument("--only", help="just this machine (local or its name)")
    c.add_argument("--to", help="send everything to this Coordinator instead (a test's own)")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_home)
    c = sub.add_parser("assistants", help="every live Coordinator on every machine reachable from here: its address (machine/terminal), space and folder")
    c.add_argument("--refresh", action="store_true", help="look again now")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_assistants)
    c = sub.add_parser("tell-assistant", help="message another Coordinator, here or on a machine reachable from here: tell-assistant vm-demo/t3 \"...\" (or its space)")
    c.add_argument("target", help="its address as `assistants` lists it (t3, vm-demo/t3, laptop>vm-x/t3), or its space's name or id")
    c.add_argument("text")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_tell)
    c = cmd("fix", cmd_fix, "ask the task's agent to fix what keeps its pull request from merging")
    agent_opts(c)
    c.add_argument("--space")
    c.add_argument("--reason", help="what to fix (default: what Herdr found)")
    c = cmd("merge", cmd_merge, "ask the task's agent to merge it (the Merge button)")
    agent_opts(c)
    c.add_argument("--space")
    c = cmd("resume", cmd_resume, "continue a stopped task")
    agent_opts(c)
    c.add_argument("--space")
    c.add_argument("--parent")
    c = cmd("switch", cmd_switch, "replace the task's agent (no --agent: restart it)")
    agent_opts(c)
    c.add_argument("--space")
    c.add_argument("--parent")
    c.add_argument("--keep", action="store_true", help="add the agent beside the old one")
    c = cmd("restart", cmd_restart, "wind down this machine's agents, restart the box and resume them", id=False)
    c.add_argument("restart", choices=("start", "status", "stopped", "cancel", "force", "retry", "daemon"))
    c.add_argument("address", nargs="?", help="the agent terminal for stopped")
    c.add_argument("--only", help="start: wind down only these terminals (comma list), for a check; needs --dry-reboot")
    c.add_argument("--dry-reboot", action="store_true",
                   help="start: quit the --only agents instead of restarting the box, then resume them")
    c.add_argument("--shutdown", action="store_true",
                   help="start: power the box off after the wind-down, not restart it. It stays off until someone turns it on")
    wc = sub.add_parser("warm-context", help="keep idle Coordinators' prompt cache warm and hand off large idle task agents before expiry")
    wc.set_defaults(fn=cmd_warm_context, warm=None, json=False)
    wcs = wc.add_subparsers(dest="warm")
    c = wcs.add_parser("show", help="show warm-context settings and logged totals")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_warm_context)
    c = wcs.add_parser("on", help="turn warm-context pings and handoffs on")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_warm_context)
    c = wcs.add_parser("off", help="turn warm-context pings and handoffs off")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_warm_context)
    c = wcs.add_parser("set", help="change warm-context settings")
    c.add_argument("--quiet", help="local quiet hours as HH:MM-HH:MM (empty string disables)")
    c.add_argument("--ping", choices=("on", "off"), help="enable or disable coordinator keep-warm pings")
    c.add_argument("--handoff", choices=("on", "off"), help="enable or disable task warm handoffs")
    c.add_argument("--ping-interval", type=int, help="minutes idle before pinging a coordinator (default 55)")
    c.add_argument("--max-idle-hours", type=float, help="stop pinging after this many hours of no real activity (default 3)")
    c.add_argument("--ping-min-tokens", type=int, help="skip coordinator sessions smaller than this many tokens (default 20000)")
    c.add_argument("--handoff-idle", type=int, help="minutes idle before asking a task agent to write a handoff (default 50)")
    c.add_argument("--handoff-min-tokens", type=int, help="skip task agents smaller than this many tokens (default 100000)")
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_warm_context)
    c = wcs.add_parser("log", help="show recent logged pings and handoffs with token costs")
    c.add_argument("--limit", type=int, default=30)
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_warm_context)
    c = wcs.add_parser("pass", help="run one warm-context pass now")
    c.add_argument("--only", help="limit to these terminal addresses (comma list), for testing")
    c.add_argument("--folder", help="limit task handoff scan to one folder")
    c.add_argument("--force-idle-min", type=float, help=argparse.SUPPRESS)
    c.add_argument("--force-min-tokens", type=int, help=argparse.SUPPRESS)
    c.add_argument("--force-ttl-min", type=float, help=argparse.SUPPRESS)
    c.add_argument("--ignore-quiet", action="store_true", help=argparse.SUPPRESS)
    c.add_argument("--allow-5m", action="store_true", help=argparse.SUPPRESS)
    c.add_argument("--json", action="store_true")
    c.set_defaults(fn=cmd_warm_context)
    c = sub.add_parser("_allow")  # Codex's PermissionRequest hook (own_argv)
    c.add_argument("--command", required=True)
    c.set_defaults(fn=cmd_allow, json=False)
    c = sub.add_parser("_track")
    c.add_argument("id")
    c.add_argument("address")
    c.add_argument("--folder")
    c.set_defaults(fn=cmd_track, json=False)

    args = p.parse_args(argv)
    if args.cmd == "restart" and (args.restart == "stopped") != bool(args.address):
        p.error("restart stopped needs an address; other restart commands take no address")
    if args.cmd == "restart" and args.restart != "start" and (args.only or args.dry_reboot or args.shutdown):
        p.error("--only, --dry-reboot and --shutdown go with restart start")
    if not getattr(args, "fn", None):
        p.print_help()
        return 1
    try:
        args.fn(args)
    except Fail as e:
        if getattr(args, "json", False):
            print(json.dumps({"error": str(e)}))
        else:
            print(f"herdr-task: {e}", file=sys.stderr)
        return 1
    return 0
