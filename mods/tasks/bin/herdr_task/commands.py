"""The task commands: add, start, status, ready, accept, merge and the rest."""

import argparse
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import time

from .base import Fail, git, guard, now, run, STORE, VERSION
from .settings import (
    agent_argv, agent_key, argv_model, bare, merge_policy, review_limits, set_opts, settings_block, settings_for, space_base,
    task_settings, worker_argv, worktrees_on,
)
from .agents import (
    agent_running, busy_again, detail, fit, LINE_MAX, live_agents, ready_turns, STATUSES, SUMMARY_MAX, WORKING_AGAIN,
)
from .sessions import refresh_sessions
from .github import finish, gh, github, merged_here, own_work, pr_adopt, pr_open, pr_pending, pr_problem, pr_view, update_main, watch_main
from .launch import (
    base_ref, brief, caller_labels, caller_space, coordinator_in, current_base, default_space, folder_for, handoff,
    launch, live_parent, name_tabs, own_path, parent_for, resume_argv, retag_tabs, tab_title, task_tabs,
)
from .store import is_task_list, locate, open_store, prefixes_in_use, read_list, Store, store_files
from .queues import after_refs, listed, move_todo, parse_after, queue_reason, set_after
from .archive import unarchive
from .output import line, minutes, say, view
from .scheduler import ensure_scheduler
from .proof import evidence, find_proof


# ---- commands -------------------------------------------------------------------------------

def cmd_where(args):
    loc = locate(args.folder)
    with Store(loc) as st:  # makes ~/.herdr/tasks and moves old lists in
        pass
    slug, path = st.slug, st.path
    say(args, {**loc, "slug": slug, "store": path, "prefix": st.prefix, "version": VERSION}, f"{loc['folder']}\n{path}")


def cmd_list(args):
    if args.all:
        folders = [d["folder"] for d in map(read_list, store_files()) if is_task_list(d)]
    else:
        folders = [locate(args.folder)["folder"]]
    groups = []
    for folder in folders:
        if not os.path.isdir(folder):
            continue
        with Store(locate(folder)) as s:
            out = []
            archived = sum(1 for t in s.data["tasks"] if t.get("archived"))
            for t in listed(s.data["tasks"]):
                if bool(t.get("archived")) != args.archived:
                    continue
                mine = live_agents(s.key(t)) if t["state"] in ("running", "ready") else []
                if mine:
                    refresh_sessions(s, t, mine)
                v = view(s, t, [detail(k) for k in mine] if mine else [])
                if t["state"] == "queued":
                    v["reason"] = queue_reason(s, t)
                out.append(v)
            if args.archived:
                out.sort(key=lambda v: -(v.get("archived") or 0))
            groups.append({"folder": s.loc["folder"], "name": s.loc["name"], "kind": s.loc["kind"], "tasks": out,
                           **({} if args.archived else {"archived": archived})})
    if args.json:
        print(json.dumps(groups if args.all else groups[0]))
        return
    for g in groups:
        if args.all:
            print(f"{g['name']}  {g['folder']}")
        for v in g["tasks"]:
            if v["state"] != "done" or args.all or args.archived:
                print(("  " if args.all else "") + line(v))
        hidden = sum(1 for v in g["tasks"] if v["state"] == "done") if not args.archived else 0
        more = [f"{hidden} done"] if hidden and not args.all else []
        if g.get("archived") and not args.all:
            more.append(f"{g['archived']} archived: --archived lists them")
        if more:
            print(f"({'; '.join(more)})")
        elif not g["tasks"] and not args.all:
            print("No archived tasks." if args.archived else "No tasks.")


def cmd_add(args):
    prompt = args.prompt or ""
    if args.prompt_file:
        with open(args.prompt_file) as f:
            prompt = f.read()
    with open_store(args) as s:
        repo = s.loc["kind"] == "repo"
        if args.worktree and not repo:
            raise Fail("Worktrees need a git repo; this folder isn't one.")
        # The person's setting wins: worktrees off for this repo means in the folder, --worktree or not.
        mode = "here" if args.here or not worktrees_on(s) else "worktree"
        t = s.new(args.title.strip(), prompt, mode)
        set_opts(t, args)
        space = bare(args.space) if args.space else caller_space()
        set_base(s, t, args.base, space, new=True)
        set_notes(t, args)
        if args.after:
            set_after(s, t, *parse_after(s, args.after))
        if args.order is not None:
            move_todo(s, t, position=args.order)
        say(args, view(s, t), s.ref(t))


def set_base(s, t, base, space=None, new=False):
    """--base: the branch a worktree task branches from and merges into (its pull request's base).
    Without it a new task takes its space's base branch (Shepherdr settings > Tasks > Base branch,
    as Shepherdr's space.base: captured when added, so a later change only touches new tasks);
    unset, the folder's current branch, kept unmarked. "" goes back to the folder's."""
    if base is None:
        own = space_base(s, space) if new and t.get("mode") == "worktree" else ""
        main = s.loc["folder"]
        if own and own != current_base(main):
            try:
                base_ref(main, own)
            except Fail as e:
                raise Fail(f"This space's base branch is {own} (Shepherdr settings > Tasks > Base branch), but: {e} "
                           "Change the setting, or pass --base.")
            t["base"], t["base_set"], t["base_by"] = own, True, "space"
        return
    t.pop("base_by", None)
    base = base.strip()
    if t.get("worktree"):
        raise Fail(f"{s.ref(t)} already has its worktree from {t.get('base')}; its base can't change now.")
    if not base:
        t.pop("base", None)
        t.pop("base_set", None)
        return
    if t.get("mode") != "worktree":
        raise Fail("--base is for tasks in a worktree; this one works in the folder itself.")
    main = s.loc["folder"]
    base_ref(main, base)
    if base == current_base(main):
        t.pop("base", None)
        t.pop("base_set", None)
    else:
        t["base"], t["base_set"] = base, True


def set_notes(t, args):
    """--start-notes / --finish-notes: this task's own, replacing its folder's ("" goes back to the folder's)."""
    for which in ("start", "finish"):
        v = getattr(args, f"{which}_notes", None)
        if v is not None and v.strip():
            t[f"{which}_notes"] = v.strip()
        elif v is not None:
            t.pop(f"{which}_notes", None)


def cmd_show(args):
    snapshot = getattr(args, "snapshot", False)
    if snapshot:
        with open_store(args, lock=False) as s0:
            # An old list with no id prefix yet gets it from a locked read (the Store tidies it up there).
            snapshot = bool(s0.data.get("prefix"))
    # --snapshot: the task as stored, read without its list's lock and without asking hc about its agents, so it
    # answers at once however busy the list is (the Accept card's first look). Nothing is written.
    with open_store(args, lock=not snapshot) as s:
        t = s.find(args.id)
        if snapshot:
            live = None
        else:
            live = [detail(k) for k in live_agents(s.key(t))]
            refresh_sessions(s, t, live)
            # Back at work since it said ready: saved at once, so the Accept card (which reads this)
            # says it's Working, not Ready.
            if busy_again(t, live):
                back_to_work(s, t, "its agent is at work again")
        v = view(s, t, live)
        if t["state"] == "queued" and not snapshot:
            v["reason"] = queue_reason(s, t)
        v["settings"] = task_settings(s, t)
        on, rounds = review_limits(s, t)
        if on:
            v["review_rounds"] = {"used": rounds_used(t), "of": rounds, "added": int(t.get("review_rounds_added") or 0)}
        v["after_refs"] = after_refs(s, t)
        block = settings_block(s, t)
    if getattr(args, "evidence", False):
        # What the Accept card shows: commits, files, checks and the proof (proof.py). After the list's lock is
        # let go: Git and GitHub can be slow, and nobody else should wait for them.
        v["evidence"] = evidence(s, t)
    text = [line(v), f"folder: {v['folder']}"]
    if v.get("worktree"):
        text.append(f"worktree: {v['worktree']} (branch {v['branch']}, base {v.get('base')})")
    if v.get("base_set"):
        text.append(f"merges into: {v['base']} (" + ("its space's base branch" if v.get("base_by") == "space" else "set for this task") + ")")
    if v.get("after_refs"):
        text.append("comes after: " + ", ".join(v["after_refs"]))
    if v.get("review_rounds"):
        r = v["review_rounds"]
        text.append(f"review rounds: {r['used']} of {r['of']} used" + (f" ({r['added']} added by the coordinator)" if r["added"] else "")
                    + (" (ready refused: out of rounds)" if v.get("review_out") else ""))
    if v.get("agents_md"):
        text.append(f"for AGENTS.md: {v['agents_md']}")
    if v.get("pr"):
        text.append(f"pull request: #{v['pr']['number']} {v['pr']['url']}")
    if v.get("why") and v["status"] == "needs":
        text.append(f"needs the person: {v['why']}")
    if v.get("proof"):
        text.append(f"proof: {v['proof']['title']} ({v['proof']['id']})")
    if v.get("hold_why") and v.get("on_hold"):
        text.append(f"on hold because: {v['hold_why']}")
    if v.get("archived"):
        text.append(f"archived: {time.strftime('%Y-%m-%d %H:%M', time.localtime(v['archived'] / 1000))} (still kept; writing to it brings it back)")
    for k in v["live"]:
        text.append(f"agent: {k['address']} {k['status'] or ''}")
    if v.get("prompt"):
        text.append("\n" + v["prompt"].strip())
    if v.get("notes"):
        text.append("\nNotes:")
        for n in v["notes"]:
            text.append(f"- {time.strftime('%Y-%m-%d %H:%M', time.localtime(n['at'] / 1000))} {n.get('by') or 'person'}: {n['text']}")
    text.append("\n" + block)
    say(args, v, "\n".join(text))


def begin(s, t, argv, space, parent=None):
    """Starts the task's first agent. Returns its record."""
    t["state"], t["started"] = "running", now()
    # Its brief teaches `reviewed`: ready waits for a review of its final commit (review_refusal).
    t["review_gate"] = True
    for k in ("queue", "queued_at", "attention", "held"):
        t.pop(k, None)
    if t.get("mode") == "worktree" and not t.get("worktree") and not worktrees_on(s, space):
        t["mode"] = "here"
    folder_for(s, t)
    parent = parent_for(parent, space)
    rec = launch(s, t, argv, space, brief(s, t, parent, space, argv), parent=parent)
    if space:
        try:
            from .launch import coordinator_in
            from .news import wake_coordinator_async
            coord = coordinator_in(space)
            if coord:
                wake_coordinator_async(coord)
        except Exception:
            pass
    return rec


def cmd_start(args):
    with open_store(args) as s:
        t = s.find(args.id)
        live = [k for k in map(detail, live_agents(s.key(t))) if agent_running(k)]
        if live:
            raise Fail(f"{s.ref(t)} is already running ({live[0]['address']}). Use switch or resume.")
        if t["state"] == "done":
            raise Fail(f"{s.ref(t)} is done. Reopen it first.")
        if t.get("on_hold"):
            raise Fail(f"{s.ref(t)} is on hold, so it won't start. Take it off hold first: herdr-task unhold {s.ref(t)}")
        if args.here:
            t["mode"] = "here"
        elif args.worktree and worktrees_on(s):
            t["mode"] = "worktree"
        q = t.get("queue") or {}
        space = bare(args.space) if args.space else (q.get("space") or default_space())
        argv = agent_argv(None, args.argv) if args.argv else worker_argv(s, t, space, args.agent, launch=True) if args.agent else \
            (q.get("argv") or worker_argv(s, t, space, launch=True))
        parent = args.parent or q.get("parent")
        # A queued task started again goes now; otherwise it waits its turn.
        reason = None if (t["state"] == "queued" or args.now) else queue_reason(s, t)
        if reason:
            t["state"], t["queued_at"] = "queued", now()
            t["queue"] = {"argv": argv, "space": space, "parent": parent, **({"custom": True} if args.argv else {})}
            s.dirty = True
            v = view(s, t)
        else:
            a = begin(s, t, argv, space, parent)
            v = view(s, t)
    # The scheduler starts queued tasks and tells the Coordinator its tasks' news.
    try:
        ensure_scheduler(quiet=True)
    except Exception:
        pass
    if reason:
        say(args, {**v, "queued": True, "reason": reason}, f"{s.ref(t)} is queued ({reason}). It starts by itself when it can.")
        return
    out = {**v, "terminal": a["address"], "space": space, "parent": a.get("parent")}
    say(args, out, f"{s.ref(t)} started: {a['address']} in {folder_desc(t, s)}")


def folder_desc(t, s):
    return f"{t['worktree']} ({t['branch']})" if t.get("worktree") else s.loc["folder"]


def ready_words(args):
    """The ready summary in one line, refused past SUMMARY_MAX (as Shepherdr's) before anything
    changes; --details, any length, as written."""
    said = " ".join(str(args.summary or "").split())
    if len(said) > SUMMARY_MAX:
        raise Fail(f"That summary is {len(said)} characters: write a shorter one, {SUMMARY_MAX} at most, in plain words on "
                   f"what the person now sees or can do (no file names, flags or jargon). Put the detail in --details \"…\" "
                   f"(a few short bullets in plain words, folded in the Accept card) or in your proof, then run ready again.")
    return said, str(args.details or "").strip()


def cmd_ready(args):
    said, details = ready_words(args)
    with open_store(args) as s:
        t = s.find(args.id)
        me = os.environ.get("HC_TERMINAL_ID")
        if me and any(a["address"] == me for a in t["agents"]):
            refresh_sessions(s, t, [k for k in live_agents(s.key(t)) if k["address"] == me])
        if t["state"] == "done":
            raise Fail(f"{s.ref(t)} is already done.")
        wt = t.get("worktree") if t.get("mode") == "worktree" else None
        if wt and os.path.isdir(wt):
            if git(wt, "status", "--porcelain", "--untracked-files=no")[1]:
                raise Fail(f"{wt} has uncommitted changes. Commit them, then run ready again.")
            t["head"] = git(wt, "rev-parse", "HEAD")[1]
            own_work(s, t)
        refused = review_refusal(s, t, wt)
        if refused:
            # Kept (the task's line says why it waits); refused after the store is saved.
            s.dirty = True
        else:
            if said:
                t["summary"] = said
                # A new summary brings its own details (or none): an older one's would be stale.
                if details:
                    t["details"] = details
                else:
                    t.pop("details", None)
            elif details:
                t["details"] = details
            # Its proof artifact (--proof <id>, else its newest one titled "... · Proof"), linked from
            # the person's Accept card.
            proof = find_proof(s, t, getattr(args, "proof", None))
            if proof:
                t["proof"] = proof
            else:
                t.pop("proof", None)
            asked = next((x["value"] for x in task_settings(s, t) if x["label"] == "Proof"), False)
            note = " ".join(str(args.agents_md or "").split())
            if note:
                # "For AGENTS.md": what the next agent would need about setting up or testing this
                # repo; the Coordinator decides whether it goes into the repo's AGENTS.md.
                t["agents_md"] = note[:300]
            for k in ("attention", "fix_requested", "progress", "retry", "review_out", "back", "question"):
                t.pop(k, None)
            # Its agents' turns now: a later turn of theirs takes it back to work (busy_again()).
            t["ready_turns"] = ready_turns(live_agents(s.key(t)))
            s.dirty = True
    if refused:
        raise Fail(refused)
    with open_store(args) as s:
        t = s.find(args.id)
        # Its review is the agent's own, as its brief's Settings block says (herdr-task starts no
        # reviewers). A worktree branch with nothing beyond its base (none of its own, or only its
        # base caught up with): nothing to merge, so done at once with its summary (as Shepherdr);
        # no Accept needed. Tasks in the folder itself still land in Ready.
        if wt and t.get("start") and in_base(s, t) and not merged_here(s, t):
            t["nothing_to_merge"] = True
            finish(s, t, even_if_busy=True)
            v = view(s, t)
            say(args, v, f"{s.ref(t)}: nothing to merge (no commits beyond its base); done.")
            return
        msg = finalize(s, t)
        if proof:
            msg += f" Proof: {proof['title']}."
        elif asked:
            msg += (" No proof artifact found, and your Settings block asks for one: publish it (herdr-artifact), "
                    "then run ready again with --proof <its id>.")
        v = view(s, t)
    say(args, v, msg)


REVIEWED = ("report", "pass", "changes")  # a recorded review round (report: the agent's own reviewed)


def rounds_used(t):
    return sum(1 for r in t.get("reviews") or [] if r.get("result") in REVIEWED)


def review_refusal(s, t, wt):
    """Why ready is refused for review (as Shepherdr's: `ready` waits for a review of the final
    commit), or None. Only tasks whose brief taught `reviewed` (review_gate) and whose Settings
    block says Review: on. A worktree task's final commit must be one a round was recorded on; a
    task in the folder itself needs a round recorded since it started. Out of rounds, only the
    Coordinator adds one (review-more): the task then waits, saying so (review_out)."""
    on, rounds = review_limits(s, t)
    if not on or not t.get("review_gate"):
        return None
    if wt and t.get("start") and t.get("head") == t["start"]:
        return None  # no commits of its own: nothing to review (nothing to merge)
    revs = [r for r in t.get("reviews") or [] if r.get("result") in REVIEWED and (r.get("at") or 0) >= (t.get("started") or 0)]
    head = t.get("head") if wt else None
    if (any(r.get("head") == head for r in revs) if wt else bool(revs)):
        return None
    ref, ht, folder = s.ref(t), own_path(), shlex.quote(s.loc["folder"])
    what = f"your final commit {head[:7]}" if head else "this task's work"
    if rounds_used(t) >= rounds:
        t["review_out"] = now()
        return (f"All {rounds} review rounds are used and {what} isn't reviewed. Say why in your chat, set your status line to "
                f"it, and end your turn: only your Coordinator can add a round (herdr-task review-more {ref}).")
    return (f"Review is on and {what} isn't reviewed. Have it reviewed as your brief says, fix what must be fixed, record the "
            f"round with `{ht} reviewed {ref} --folder {folder} --report \"<findings, a line>\"` (on the commit you'd say "
            f"ready at), then run ready again. {rounds - rounds_used(t)} of {rounds} rounds left.")


def cmd_reviewed(args):
    """A task's agent records one review round of its current commit (its own review: a subagent
    or a headless CLI, as its brief says). Uses one of its Review rounds; `ready` then accepts that
    commit. Out of rounds it is refused: only the Coordinator adds one (review-more)."""
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] not in ("running", "ready"):
            raise Fail(f"{s.ref(t)} isn't being worked on ({STATUSES.get(t['state'], t['state'])}).")
        on, rounds = review_limits(s, t)
        if not on:
            raise Fail(f"Review is off for {s.ref(t)}: there is no round to record.")
        used = rounds_used(t)
        if used >= rounds:
            raise Fail(f"All {rounds} review rounds of {s.ref(t)} are used. Say why in your chat and end your turn: only your "
                       f"Coordinator can add a round (herdr-task review-more {s.ref(t)}).")
        wt = t.get("worktree") if t.get("mode") == "worktree" else None
        head = None
        if wt and os.path.isdir(wt):
            if git(wt, "status", "--porcelain", "--untracked-files=no")[1]:
                raise Fail(f"{wt} has uncommitted changes: a review is of a commit. Commit first, then review it.")
            head = git(wt, "rev-parse", "HEAD")[1]
        elif s.loc["kind"] == "repo":
            head = git(s.loc["folder"], "rev-parse", "HEAD")[1] or None
        text = " ".join(str(args.report or "").split())[:2000]
        t.setdefault("reviews", []).append({"round": used + 1, "result": "report", "text": text, "at": now(), "head": head,
                                            "by": os.environ.get("HC_TERMINAL_ID")})
        t.pop("review_out", None)
        s.dirty = True
        v = view(s, t)
    on_what = f" for commit {head[:7]}" if head else ""
    say(args, {**v, "round": used + 1, "rounds": rounds}, f"{s.ref(t)}: review round {used + 1} of {rounds} recorded{on_what}.")


def cmd_review_more(args):
    """The Coordinator gives a task exactly one more review round (as Shepherdr's `task review-more`):
    only once all its rounds are used. The limit stops an agent reviewing for ever, so the task's
    own agent can never raise it. Its agent is told."""
    labels = caller_labels()
    with open_store(args) as s:
        t = s.find(args.id)
        if labels.get("herdr.task") == s.key(t) or labels.get("herdr.role") == "reviewer":
            raise Fail("A task's own agent can't add review rounds: say why in your chat and end your turn; your Coordinator decides.")
        on, rounds = review_limits(s, t)
        if not on:
            raise Fail(f"Review is off for {s.ref(t)}.")
        if t["state"] == "done":
            raise Fail(f"{s.ref(t)} is already done; it needs no more review.")
        used = rounds_used(t)
        if used < rounds:
            raise Fail(f"{s.ref(t)} has used {used} of {rounds} review rounds; add one only when they are all used.")
        t["review_rounds_added"] = int(t.get("review_rounds_added") or 0) + 1
        t.pop("review_out", None)
        s.dirty = True
        live = workers(s, t)
        told = None
        if live:
            ht, folder = own_path(), shlex.quote(s.loc["folder"])
            from .news import send_or_hold
            r = send_or_hold(live[-1]["address"],
                     f"Your Coordinator added one review round to {s.ref(t)}: {rounds + 1} in all. Have your final commit reviewed, "
                     f"record it with `{ht} reviewed {s.ref(t)} --folder {folder} --report \"<findings, a line>\"`, then run ready again.")
            told = live[-1]["address"] if r else None
        v = view(s, t)
    say(args, {**v, "rounds": rounds + 1, "told": told},
        f"{s.ref(t)} may now use {rounds + 1} review rounds" + (f"; told {told}." if told else "; no agent is running to tell."))


def parse_left(text):
    """Time left as an agent writes it: 5m, 90s, 1h, 1h30m, 2 (minutes); in ms."""
    t = str(text).strip().lower().replace(" ", "")
    if re.fullmatch(r"\d+(?:\.\d+)?", t):
        return int(float(t) * 60000)
    parts = re.findall(r"(\d+(?:\.\d+)?)(h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)", t)
    if not parts or "".join(a + b for a, b in parts) != t:
        raise Fail(f"--left takes a time like 5m, 90s or 1h30m, not \"{text}\".")
    return int(sum(float(n) * {"h": 3600000, "m": 60000, "s": 1000}[u[0]] for n, u in parts))


def cmd_status(args):
    """A task agent says what it's doing, how far along it is and the time left, at the start and
    at each natural step (as Shepherdr's `shepherdr status`). Herdr guesses nothing: it shows
    what the agent said and counts the minutes down while it works."""
    text = " ".join(str(args.text or "").split())
    if not text:
        raise Fail("Say what you're doing: herdr-task status <id> \"Fixing the two failing tests\" --done 40 --left 5m")
    if args.done is not None and not 0 <= args.done <= 100:
        raise Fail("--done is a percentage, 0 to 100.")
    left = parse_left(args.left) if args.left else None
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] not in ("running", "ready"):
            raise Fail(f"{s.ref(t)} isn't being worked on ({STATUSES.get(t['state'], t['state'])}); nothing to report.")
        shown = fit(text)
        # set: when it was said ("at" moves on while it waits, for the minutes left).
        t["progress"] = {"text": shown, "at": now(), "set": now(), **({"done": args.done} if args.done is not None else {}),
                         **({"left": left} if left is not None else {})}
        s.dirty = True
        v = view(s, t, [detail(k) for k in live_agents(s.key(t))])
    note = f" Cut to {LINE_MAX} characters: \"{shown}\". Keep it shorter next time." if shown != text else ""
    # Every status gives the time left, a rough guess beats none (SHEP-13): one without it asks for it.
    if left is None:
        note += " Add --left with your best guess of the time left (like 20m) to every status."
    say(args, {**v, "cut": shown != text}, f"{s.ref(t)}: {shown}" + (f" · {args.done}%" if args.done is not None else "")
        + (f" · ~{minutes(round(left / 60000))} left" if left is not None else "") + "." + note)


def cmd_ask(args):
    """A task's agent (or its Coordinator) flags a question only the person can answer. The task
    then shows Needs you with that text, until the agent works a later turn, ready is said, or
    --clear. Stores the turn after the asking one per agent (ready_turns), so the asking turn's
    own end never answers it (question_answered())."""
    text = " ".join(str(args.text or "").split())
    if not args.clear and not text:
        raise Fail("Say what only the person can answer: herdr-task ask <id> \"Ship to prod?\" (or --clear).")
    with open_store(args) as s:
        t = s.find(args.id)
        if args.clear:
            if t.pop("question", None) is not None:
                s.dirty = True
        else:
            if t["state"] not in ("running", "ready"):
                raise Fail(f"{s.ref(t)} isn't being worked on ({STATUSES.get(t['state'], t['state'])}); nothing to ask.")
            t["question"] = {"text": text, "at": now(), "turns": ready_turns([detail(k) for k in live_agents(s.key(t))])}
            s.dirty = True
        v = view(s, t, [detail(k) for k in live_agents(s.key(t))])
    q = t.get("question")
    say(args, {**v, "ok": True, "task": s.ref(t), "question": q["text"] if q else None},
        f"{s.ref(t)}: asked the person: {q['text']}" if q else f"{s.ref(t)}: question cleared.")


ALERT = "herdr.alert"


def cmd_alert(args):
    """An agent tells the person something that can't wait (as Shepherdr's `shepherdr alert`): a
    toast and a sound in every Herdr window. Never asks permission. A task's agent (or an alert
    --task names) always reaches the person; a Coordinator's follows its space's Notify (Off:
    nothing). It sets the core label herdr.alert on the caller's own terminal, which every Herdr
    client sees at once, here or on another machine; Herdr shows each new one once (inbox.js)."""
    title, body = " ".join(str(args.title or "").split()), " ".join(str(args.body or "").split())
    if not title:
        raise Fail("Say what can't wait: herdr-task alert \"Deploy is down\" --body \"Checks fail on main since 12:40\"")
    if len(title) > 240 or len(body) > 4000:
        raise Fail("Keep an alert short: a title and a line or two of why.")
    me = os.environ.get("HC_TERMINAL_ID")
    if not me:
        raise Fail("Run it from an agent's own terminal (there's no HC_TERMINAL_ID here).")
    labels = caller_labels()
    if labels.get("herdr.hold"):
        say(args, {"held": True}, "Its task is on hold, so no alert was sent.")
        return
    ref = None
    if args.task:
        with open_store(argparse.Namespace(folder=args.folder, id=args.task), write=False) as s:
            t = s.find(args.task)
            if t.get("on_hold"):
                say(args, {"held": True}, f"{s.ref(t)} is on hold, so no alert was sent.")
                return
            ref = s.ref(t)
    elif labels.get("herdr.task"):
        # Its own task: "<slug>#<n>" -> HERD-44, from that list's prefix.
        slug, _, n = labels["herdr.task"].rpartition("#")
        try:
            with open(os.path.join(STORE, f"{slug}.json")) as f:
                data = json.load(f)
            pre = data.get("prefix")
        except (OSError, ValueError):
            data, pre = {}, None
        if any(str(x.get("id")) == n and x.get("on_hold") for x in data.get("tasks") or []):
            say(args, {"held": True}, "Its task is on hold, so no alert was sent.")
            return
        ref = f"{pre}-{n}" if pre else None
    # The label holds what a toast shows (inbox.js cuts it again to fit).
    alert = {"id": secrets.token_hex(4), "at": now(), "title": title[:120], "body": body[:300],
             **({"task": ref} if ref else {}), **({"about": True} if args.task else {})}
    r = run(["hc", "label", me, f"{ALERT}={json.dumps(alert, ensure_ascii=False, separators=(',', ':'))}"])
    if r.returncode != 0:
        raise Fail((r.stderr or r.stdout).strip() or "hc label failed")
    say(args, alert, "Alert sent.")


def back_to_work(s, t, why, said=WORKING_AGAIN):
    """A Ready task taken back to work (herdr-task fix or resume, or its agent at work again):
    Working, its status line saying so until its agent reports, and no Accept until its next
    ready. why: what took it back, for its Coordinator's news ("SHEP-7 is working again: why")."""
    if t["state"] != "ready":
        return False
    t["state"] = "running"
    for k in ("ready_turns", "merge_requested"):
        t.pop(k, None)
    t["back"] = {"at": now(), "why": why}
    t["progress"] = {"text": fit(said), "at": now(), "set": now()}
    s.dirty = True
    return True


def finalize(s, t):
    """Ready: on GitHub its pull request opens; then the merge policy in Settings decides who
    merges: auto (now), checks (once its checks pass) or ask (the person). Returns what to say."""
    t["state"], t["ready_at"] = "ready", now()
    for k in ("attention", "merge_requested", "review"):
        t.pop(k, None)
    s.dirty = True
    wt = t.get("worktree")
    msg = f"{s.ref(t)} is ready."
    if t.get("mode") != "worktree" or not wt:
        # Nothing to merge: it waits in Ready for the person's Accept, whatever the merge setting.
        t.pop("auto_merge", None)
        return msg + " The person accepts it in the Tasks panel."
    repo = github(s) if wt and os.path.isdir(wt) else None
    if repo:
        try:
            pr = pr_open(s, t, repo, t.get("summary"))
            pr["checked"] = 0
            msg = f"{s.ref(t)} is ready: pull request #{pr['number']}, {pr['url']}."
        except Fail as e:
            t["attention"] = str(e)
            return f"{s.ref(t)} is ready, but: {e} Tell the person."
    policy = merge_policy(s, t)
    if policy in ("auto", "checks"):
        t["auto_merge"] = policy
        if t.get("pr"):
            if policy == "auto":
                err = merge_now(s, t)
                return msg + (f" Merging it waits: {err}" if err else " Merged; done.")
            return msg + " It merges by itself once its checks pass."
        try:
            sent, started = tell(s, t, local_merge_msg(s, t), None)
            t["merge_requested"] = now()
            return msg + " Settings say merge it right away: the next message says how."
        except Fail as e:
            t["attention"] = f"Couldn't ask for the merge: {e}"
    else:
        t.pop("auto_merge", None)
    return msg + " The person accepts it in the Tasks panel, which merges it."


def cmd_review(args):
    """A reviewer's verdict: --pass (on to merging) or --changes (back to the worker). Only for
    reviewers herdr-task started before task agents ran their own review: kept so they finish."""
    if bool(args.passed) == bool(args.changes or args.changes_file):
        raise Fail("Say --pass, or --changes with what must be fixed.")
    text = args.changes or ""
    if args.changes_file:
        with open(args.changes_file) as f:
            text = f.read()
    with open_store(args) as s:
        t = s.find(args.id)
        rv = t.pop("review", None) or {}
        cfg = settings_for(s, t.get("space"))["tasks"]
        of = rv.get("of") or int(cfg.get("review_rounds") or 1)
        n = rv.get("round") or len(t.get("reviews") or []) + 1
        rec = {"round": n, "result": "pass" if args.passed else "changes", "text": (text or args.notes or "").strip(),
               "at": now(), "head": t.get("head"), "by": os.environ.get("HC_TERMINAL_ID")}
        t.setdefault("reviews", []).append(rec)
        s.dirty = True
        if args.passed:
            msg = f"{s.ref(t)}: review round {n} passed. " + finalize(s, t)
        else:
            last = n >= of
            if t["state"] == "ready":
                t["state"] = "running"
            sent, _ = tell(s, t, (f"Review round {n} of {of} for {s.ref(t)} found what must be fixed before it can merge:\n{text.strip()}\n\n"
                                     f"Fix these, commit, then run `herdr-task ready {s.ref(t)} --folder {shlex.quote(s.loc['folder'])}` again"
                                     + (" (that was the last review round)." if last else " for the next round.")), None)
            msg = f"{s.ref(t)}: findings sent to {sent}."
        v = view(s, t)
    # This reviewer is finished: it ends a moment after this command returns.
    me = os.environ.get("HC_TERMINAL_ID")
    if me and rv.get("reviewer") == me:
        guard(["hc"])
        subprocess.Popen(["sh", "-c", 'sleep 4; hc kill "$1" >/dev/null 2>&1; sleep 2; hc rm "$1" >/dev/null 2>&1', "x", me],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    say(args, v, msg)


def cmd_state(args, state):
    with open_store(args) as s:
        t = s.find(args.id)
        if state == "reopen":
            state = "running" if t.get("started") and t["state"] != "queued" else "todo"
            for k in ("reviews", "review", "auto_merge", "merged", "nothing_to_merge", "accepted_at"):
                t.pop(k, None)
        if state == "done" and t.get("worktree") and merged_here(s, t):
            t["merged"] = True
        t["state"] = state
        t[{"done": "done_at", "running": "reopened_at", "todo": "reopened_at"}[state]] = now()
        if state != "done":
            unarchive(s, t)
        for k in ("merge_requested", "attention", "queue", "queued_at", "progress", "retry") if state != "running" else ("attention",):
            t.pop(k, None)
        s.dirty = True
        v = view(s, t)
    say(args, v, f"{s.ref(t)} is done." if state == "done" else f"{s.ref(t)} is {state}.")


HOLD_LABEL = "herdr.hold"


def label_agents(s, t, on):
    """Marks a task's live agent terminals as on hold (label herdr.hold) so our window and web service keep
    their toasts and sounds quiet; unmarks them off hold. Returns the addresses it could not label."""
    failed = []
    for k in live_agents(s.key(t)):
        if k.get("address"):
            r = run(["hc", "label", k["address"], f"{HOLD_LABEL}={'1' if on else ''}"])
            if getattr(r, "returncode", 0):
                failed.append(k["address"])
    return failed


def cmd_hold(args, on=True):
    """The person's hold: a held task sends no stopped, needs-you or failed alerts and nothing starts, nudges
    or restarts it, until it is taken off hold. It keeps its state, so off hold it is as it was."""
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] == "done" or t.get("archived"):
            raise Fail(f"{s.ref(t)} is done: there is nothing to hold.")
        was = bool(t.get("on_hold"))
        why = " ".join(str(getattr(args, "why", None) or "").split())[:NOTE_MAX]
        if on and not was:
            t["on_hold"] = now()
            # Old reasons and lines waiting to be told are dropped; the held task tells nothing meanwhile.
            for k in ("retry",):
                t.pop(k, None)
            s.dirty = True
        elif not on and was:
            t.pop("on_hold")
            t.pop("hold_why", None)
            s.dirty = True
        if on and why and t.get("hold_why") != why:
            t["hold_why"] = why
            add_note(s, t, f"On hold: {why}", args)
        # Always re-apply the labels, so a repeat of the command repairs a half-done one.
        failed = label_agents(s, t, on)
        v = view(s, t)
    word = "on hold" if on else "off hold"
    text = f"{s.ref(t)} is {word}." if on != was else f"{s.ref(t)} was already {word}."
    if failed:
        text += f" Could not mark {', '.join(failed)}, so its toasts and sounds may still come. Run the command again to retry."
    say(args, v, text)


NOTE_MAX = 1000


def note_author(args):
    """Who is adding a note: --by, else the caller's role (a coordinator, a task's agent), else the person."""
    by = " ".join(str(getattr(args, "by", None) or "").split())
    if by:
        return by[:60]
    try:
        labels = caller_labels()
    except Exception:
        labels = {}
    role = labels.get("herdr.role")
    if role == "coordinator" or labels.get("herdr.coordinator.space"):
        return "coordinator"
    if role == "reviewer":
        return "reviewer"
    if role == "worker" or labels.get("herdr.task.space"):
        return "task agent"
    return "person"


def add_note(s, t, text, args):
    t.setdefault("notes", []).append({"at": now(), "by": note_author(args), "text": text})
    s.dirty = True


def keep_comment(s, t, label, text, args):
    """Keeps what the person told the Coordinator about a task (a comment, a rejection's reason, an accept's
    comment) as a note on it, so the window's Description and the web app's Comments list it afterwards."""
    text = " ".join(str(text or "").split())
    if text:
        add_note(s, t, f"{label}: {text}"[:NOTE_MAX], args)


def cmd_note(args):
    """Adds a short note to a task in any state: kept on the task with the time and who added it."""
    text = " ".join(str(args.text or "").split())[:NOTE_MAX]
    if not text:
        raise Fail("Write the note: herdr-task note <id> \"On hold until the terrain fix lands\"")
    with open_store(args) as s:
        t = s.find(args.id)
        add_note(s, t, text, args)
        v = view(s, t)
    say(args, {**v, "noted": True}, f"{s.ref(t)}: note added ({len(t['notes'])} on it).")


def cmd_unarchive(args):
    with open_store(args) as s:
        t = s.find(args.id)
        was = bool(t.get("archived"))
        unarchive(s, t)
        v = view(s, t)
    say(args, v, f"{s.ref(t)} is back in its list." if was else f"{s.ref(t)} isn't archived.")


def cmd_edit(args):
    with open_store(args) as s:
        t = s.find(args.id)
        old = t["title"]
        if args.title is not None:
            t["title"] = args.title.strip() or t["title"]
        if args.prompt is not None:
            t["prompt"] = args.prompt
        if args.prompt_file:
            with open(args.prompt_file) as f:
                t["prompt"] = f.read()
        pick = [t.get(k) for k in ("agent", "model", "effort")]
        set_opts(t, args)
        if [t.get(k) for k in ("agent", "model", "effort")] != pick:
            # The next agent started for it runs on the new choice (start_again), a queued one too.
            t["pick_at"] = now()
            q = t.get("queue") or {}
            if q.get("argv") and not q.get("custom"):
                q["argv"] = worker_argv(s, t, q.get("space"), launch=True)
        set_base(s, t, args.base)
        set_notes(t, args)
        if args.after is not None:
            set_after(s, t, *parse_after(s, args.after))
        if args.order is not None:
            move_todo(s, t, position=args.order)
        if args.here or args.worktree:
            if t["state"] not in ("todo", "queued"):
                raise Fail("Where a task works can only change before it starts.")
            if args.worktree and s.loc["kind"] != "repo":
                raise Fail("Worktrees need a git repo.")
            t["mode"] = "here" if args.here else "worktree"
        s.dirty = True
        tabs = task_tabs(s, t) if t["title"] != old else []
        v = view(s, t)
    left = name_tabs([(tab, tab_title(s, t)) for tab in tabs])
    say(args, {**v, "rename": left}, f"{s.ref(t)} saved.")


def cmd_order(args):
    with open_store(args) as s:
        t = s.find(args.id)
        if args.clear:
            if args.position is not None or args.first or args.last or args.before or args.after:
                raise Fail("--clear takes no position.")
            if t.pop("order", None) is not None:
                s.dirty = True
            at = None
        else:
            if sum([args.position is not None, args.first, args.last, bool(args.before), bool(args.after)]) != 1:
                raise Fail("Give exactly one of a position, --first, --last, --before ID or --after ID.")
            at = move_todo(s, t, args.position, args.first, args.last, args.before, args.after)
        v = view(s, t)
    say(args, v, f"{s.ref(t)} is no longer ordered; it comes after the ordered tasks." if at is None else f"{s.ref(t)} is now number {at} in To do.")


def cmd_config(args):
    with open_store(args) as s:
        cfg = s.data.setdefault("config", {})
        tabs = False
        if args.prefix is not None:
            new = args.prefix.strip().upper()
            if not re.fullmatch(r"[A-Z]{2,5}", new):
                raise Fail("A prefix is 2 to 5 letters, like HAT.")
            owner = prefixes_in_use(s.path).get(new)
            if owner:
                raise Fail(f"{new} is taken by {owner}.")
            if new != s.prefix:
                s.data["prefix"] = new
                s.dirty = tabs = True
        out = {"folder": s.loc["folder"], "prefix": s.prefix, "max_running": s.max_running(), "settings": settings_for(s),
               "worktrees": worktrees_on(s)}
    out["rename"] = retag_tabs(s) if tabs else []
    n = out["max_running"]
    where = "a worktree each" if out["worktrees"] else "in the folder itself"
    say(args, out, f"{out['folder']}: tasks {out['prefix']}-n, at most {n} at once, {where}.")


def cmd_rm(args):
    with open_store(args) as s:
        t = s.find(args.id)
        s.data["tasks"].remove(t)
        for o in s.data["tasks"]:
            if t["id"] in (o.get("after") or []):
                o["after"] = [i for i in o["after"] if i != t["id"]]
        s.dirty = True
    note = f" Its worktree {t['worktree']} is still there." if t.get("worktree") and os.path.isdir(t["worktree"]) else ""
    say(args, {"id": t["id"], "removed": True}, f"{s.ref(t)} removed.{note}")


def last_agent(t):
    return t["agents"][-1] if t["agents"] else None


def tell_escalated(t, old, new):
    """A fresh pick replaced an unfinished agent and the new one started: the old pick is told."""
    if not old:
        return
    from . import picker
    m, e = argv_model(old.get("argv") or [])
    if picker.report_outcome(t.get("task_type") or "build", old.get("picker_model") or m, result="escalated",
                             decision_id=old["decision_id"], effort=e, route=old.get("agent"),
                             parent_decision=new.get("decision_id")):
        old["outcome_reported"] = now()


def start_again(s, t, space, key=None, argv_json=None, message=None, parent=None):
    """Starts an agent for the task: the last agent's own session when it's the same kind of agent
    and the session is known; else a fresh one with a handoff. `message` goes after either."""
    unarchive(s, t)
    prev = last_agent(t)
    parent = parent_for(parent or (prev or {}).get("parent"), space)
    # The last agent's argv again, unless the task's agent, model or effort changed since (edit).
    keep = prev and prev.get("argv") and (t.get("pick_at") or 0) <= (prev.get("at") or 0)
    argv = agent_argv(None, argv_json) if argv_json else worker_argv(s, t, space, key, launch=True) if key else \
        (prev["argv"] if keep else worker_argv(s, t, space, launch=True))
    same = prev and agent_key(argv) == prev.get("agent")
    escalate = prev if prev and prev.get("decision_id") and not prev.get("outcome_reported") \
        and (t.get("picker") or {}).get("decision_id") != prev["decision_id"] else None
    wh = t.get("warm_handoff") or {}
    wh_sids = {wh.get("session"), wh.get("cleared_session")} - {None}
    has_warm = bool(wh.get("path") and os.path.isfile(wh["path"]) and not wh.get("consumed_at")
                    and prev and prev.get("session") in wh_sids)
    if has_warm:
        from .warm_context import find_session_log, transcript_stats
        cleared_sid = wh.get("cleared_session")
        if cleared_sid:
            c_log = (prev.get("log") if prev.get("session") == cleared_sid else None) or find_session_log(cleared_sid)
            if c_log and transcript_stats(c_log):
                has_warm = False  # cleared session already woke and ran real turns
        if has_warm and prev.get("session") == wh.get("session"):
            p_log = prev.get("log") or find_session_log(prev.get("session"))
            p_st = transcript_stats(p_log) if p_log else None
            cutoff_s = wh.get("pre_api_ts") or ((wh.get("at") or 0) / 1000.0)
            if p_st and p_st.get("last_real_api_ts") and cutoff_s and p_st["last_real_api_ts"] > cutoff_s:
                has_warm = False  # old session woke and ran real work after the warm handoff
    res = None if has_warm else (resume_argv(argv, prev["session"]) if same and prev.get("session") else None)
    if res:
        a = launch(s, t, argv, space, message, parent=parent, resume=res)
        tell_escalated(t, escalate, a)
        return a, True
    text = handoff(s, t, prev, parent, argv, use_warm=has_warm) + (("\n\n" + message) if message else "")
    if has_warm:
        t["warm_handoff"]["consumed_at"] = now()
        s.dirty = True
    t["review_gate"] = True
    a = launch(s, t, argv, space, text, parent=parent)
    tell_escalated(t, escalate, a)
    return a, False


def cmd_resume(args):
    with open_store(args) as s:
        t = s.find(args.id)
        if t.get("on_hold"):
            raise Fail(f"{s.ref(t)} is on hold, so it won't resume. Take it off hold first: herdr-task unhold {s.ref(t)}")
        live = [k for k in map(detail, live_agents(s.key(t))) if agent_running(k)]
        if live:
            raise Fail(f"{s.ref(t)} still has an agent ({live[0]['address']}). Use switch to replace it.")
        if t["state"] in ("todo", "queued"):
            raise Fail(f"{s.ref(t)} hasn't started. Use start.")
        space = bare(args.space) if args.space else (t.get("space") or default_space())
        if t["state"] == "done":
            t["state"] = "running"
        back_to_work(s, t, "resumed")
        a, resumed = start_again(s, t, space, args.agent, args.argv, parent=args.parent)
        v = view(s, t)
    say(args, {**v, "terminal": a["address"], "space": space, "parent": a.get("parent"), "resumed": resumed},
        f"{s.ref(t)} {'resumed its session' if resumed else 'started with a handoff'}: {a['address']}")


def cmd_switch(args):
    with open_store(args) as s:
        t = s.find(args.id)
        live = [k for k in map(detail, live_agents(s.key(t))) if agent_running(k)]
        refresh_sessions(s, t, live)
        old = live[-1] if live else None
        labels = (old or {}).get("labels") or {}
        space = (labels.get("herdr.task.space") or labels.get("herdr.space") or (bare(args.space) if args.space else None)
                 or t.get("space") or default_space())
        if t["state"] in ("todo", "queued", "done"):
            t["state"] = "running"
            t.setdefault("started", now())
            t.pop("queue", None)
        a, resumed = start_again(s, t, space, args.agent, args.argv, parent=args.parent)
        v = view(s, t)
    ended = []
    if old and not args.keep:
        # The new agent took over: end the old one (its terminal, shell and all).
        run(["hc", "kill", old["address"]])
        ended.append(old["address"])
    say(args, {**v, "terminal": a["address"], "space": space, "parent": a.get("parent"), "resumed": resumed, "ended": ended},
        f"{s.ref(t)}: {a['agent']} {a['address']} {'resumed its session' if resumed else 'took over'}" + (f", {old['address']} ended" if ended else ""))


def workers(s, t):
    """The task's agents at work, reviewers left out (hc get's records, oldest first)."""
    return [k for k in map(detail, live_agents(s.key(t)))
            if agent_running(k) and (k.get("labels") or {}).get("herdr.role") != "reviewer"]


def tell(s, t, msg, args):
    """Sends the task's worker a message, or starts one with it when none is left.
    Returns (terminal, started)."""
    unarchive(s, t)
    live = workers(s, t)
    if live:
        # While the person writes to it, the message waits for them (news.py's held_pass).
        from .news import send_or_hold
        if not send_or_hold(live[-1]["address"], msg):
            raise Fail(f"hc send to {live[-1]['address']} failed")
        return live[-1]["address"], False
    space = bare(args.space) if getattr(args, "space", None) else (t.get("space") or default_space())
    a, _ = start_again(s, t, space, getattr(args, "agent", None), getattr(args, "argv", None), message=msg)
    return a["address"], True


def local_merge_msg(s, t):
    main, wt, br, base = s.loc["folder"], t["worktree"], t["branch"], t.get("base") or "main"
    q = shlex.quote
    return (f"Merge task {s.ref(t)} \"{t['title']}\" now:\n"
            f"1. In {wt}: commit any remaining work, then rebase {br} onto {base} (git rebase {base}) and resolve conflicts.\n"
            f"2. Run the project's checks (tests, build, lint) and fix what fails.\n"
            f"3. Merge into {base}: git -C {q(main)} merge --ff-only {br} when {main} has {base} checked out, else git -C {q(main)} fetch . {br}:{base}. If {main} has uncommitted changes in the way, or another worktree has {base} checked out, stop and tell the person; don't stash or reset their work.\n"
            f"4. Clean up: git -C {q(main)} worktree remove {q(wt)} && git -C {q(main)} branch -d {br}\n"
            f"5. Run: herdr-task done {s.ref(t)} --folder {q(main)}")


MERGE_FAILED = "GitHub didn't merge it"  # a merge that failed: never in the way of the next try


def merge_now(s, t):
    """Merges the task's pull request on GitHub (squash) and tidies up here. Returns why it
    couldn't, or None when it's merged (and the task done)."""
    n, repo = str(t["pr"]["number"]), t["pr"]["repo"]
    v = pr_view(t)
    s.dirty = True
    if not v:
        return f"Couldn't reach pull request #{n} on GitHub."
    if v.get("state") != "MERGED":
        problem = pr_problem(v)
        if problem:
            t["attention"] = problem
            return problem
        if pr_pending(v):
            return "Checks are still running."
        ok, _, err = gh("pr", "merge", n, "--repo", repo, "--squash", "--delete-branch",
                        "--match-head-commit", v.get("headRefOid") or "")
        # A one-off GitHub error can come after the merge went through: asked again.
        again = None if ok else pr_view(t)
        if not ok and (again or {}).get("state") == "MERGED":
            v = again
        elif not ok:
            t["attention"] = f"{MERGE_FAILED}: {err}"
            # The next tick reads the pull request at once (merged by hand meanwhile: done).
            t["pr"]["checked"] = 0
            return t["attention"]
    watch_main(s, t, ((v.get("mergeCommit") or {}).get("oid")) if v.get("state") == "MERGED" else None)
    update_main(s, t)
    t["merged"] = True
    finish(s, t, even_if_busy=True)
    return None


def cmd_merge(args):
    error = None
    with open_store(args) as s:
        t = s.find(args.id)
        if t.get("mode") != "worktree" or not t.get("worktree"):
            raise Fail(f"{s.ref(t)} works in the folder itself; there is nothing to merge.")
        sent, started, how = None, False, "agent"
        if t.get("pr"):
            # On GitHub: Herdr merges the pull request itself (squash), then tidies up here.
            how = "github"
            error = merge_now(s, t)
            if error == "Checks are still running.":
                error += " Merge again when they pass."
        else:
            t["merge_requested"] = now()
            s.dirty = True
            sent, started = tell(s, t, local_merge_msg(s, t), args)
        v = view(s, t)
    if error:
        say(args, {**v, "error": error}, None) if args.json else print(f"herdr-task: {error}", file=sys.stderr)
        sys.exit(1)
    text = f"{s.ref(t)}: pull request #{t['pr']['number']} merged; done." if how == "github" else \
        f"{s.ref(t)}: merge asked of {sent}" + (" (a new agent)" if started else "")
    say(args, {**v, "terminal": sent, "new_agent": started, "merged": how == "github"}, text)


def branch_tip(s, t):
    """The task branch's last commit here (else the one it said ready at), or None."""
    ok, tip, _ = git(s.loc["folder"], "rev-parse", "--verify", "--quiet", f"refs/heads/{t.get('branch')}")
    return (tip if ok and tip else None) or t.get("head") or None


def in_base(s, t):
    """Its branch holds nothing its base branch doesn't: no commits of its own, or it only caught
    up with its base (`git merge --ff-only main`, SHEP-23). Nothing to merge, and never merged."""
    tip = branch_tip(s, t)
    return bool(tip) and (tip == t.get("start") or git(s.loc["folder"], "merge-base", "--is-ancestor", tip, t.get("base") or "main")[0])


def ff_merge(s, t):
    """Lands a task's branch in its base branch here when that is a fast-forward (the base is
    checked out in the main folder and the branch already holds it: exactly the tested work, no
    new combination). Returns whether it did; git refuses to touch uncommitted files."""
    main, br, base = s.loc["folder"], t.get("branch"), t.get("base") or "main"
    ok, cur, _ = git(main, "symbolic-ref", "--short", "HEAD")
    if not (br and git(main, "merge-base", "--is-ancestor", base, br)[0]):
        return False
    if ok and cur == base:
        return git(main, "merge", "--ff-only", br)[0]
    # A base not checked out here (a task's own --base): its branch moves forward to the task's
    # (git refuses unless it's a fast-forward, or when another worktree has it checked out).
    return git(main, "fetch", ".", f"{br}:{base}")[0]


def picker_outcome(s, t):
    """Tells llm-pick how the picked model did, once, when the person accepts: accepted, or
    accepted_with_fixes when it took review rounds or more than one agent. Joined by the launch's
    decision_id when it has one; tokens come from the agents' session logs, none when unknown."""
    pk = t.get("picker") or {}
    if t.get("outcome_reported") or not pk.get("model"):
        return
    from . import picker
    from .warm_context import find_session_log
    agents = t.get("agents") or []
    last = agents[-1] if agents else {}
    model, effort = argv_model(last.get("argv") or [])
    model = last.get("picker_model") or pk.get("model") or model
    effort = effort or pk.get("effort")
    fixed = len([r for r in t.get("reviews") or [] if r.get("result") in REVIEWED]) > 1 or len(agents) > 1
    tokens, known = [0, 0], bool(agents)
    for a in agents:
        got = picker.log_tokens(a.get("log") or find_session_log(a.get("session"))) if a.get("agent") == "claude" else None
        if not got:
            known = False
            break
        tokens = [tokens[0] + got[0], tokens[1] + got[1]]
    if picker.report_outcome(t.get("task_type") or "build", model, result="accepted_with_fixes" if fixed else "accepted",
                             attempts=max(1, len(agents)), tokens=tuple(tokens) if known else None,
                             decision_id=last.get("decision_id") or pk.get("decision_id"), effort=effort,
                             route=last.get("agent")):
        t["outcome_reported"] = now()
        s.dirty = True


def cmd_accept(args):
    """The person's Accept on a Ready task (the one thing they do in the Tasks panel): Done at
    once when there is nothing to merge, else merged first, as the merge settings say how: a pull
    request is squash-merged on GitHub (or merges once its checks pass); a local branch is
    fast-forwarded when it can be, else its agent merges it (rebase, checks) and marks it done."""
    error, how, sent, started, back = None, "done", None, False, False
    comment = str(getattr(args, "comment", None) or "").strip()[:4000]
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] != "ready":
            raise Fail(f"{s.ref(t)} isn't ready ({t['state']}); only a Ready task can be accepted.")
        # Its agent at work again since it said ready: never accepted half done. Working again
        # (saved), and refused after the store is.
        if busy_again(t, [detail(k) for k in live_agents(s.key(t))]):
            back = back_to_work(s, t, "its agent is at work again")
        # One its agent opened itself, which ready couldn't open again ("already exists"): adopted.
        elif (not t.get("pr") and "already exists" in (t.get("attention") or "")
              and (repo := github(s)) and pr_adopt(t, repo)):
            t.pop("attention", None)
            s.dirty = True
        # A pull request's problems are read fresh (merge_now()): one fixed since, or a merge that
        # failed once, doesn't stand in the way. Without one, only a failed try doesn't.
        elif t.get("attention") and not t.get("pr") and not t["attention"].startswith(("Couldn't ask for the merge", MERGE_FAILED)):
            raise Fail(f"{s.ref(t)} needs attention first: {t['attention']}")
    if back:
        raise Fail(f"{s.ref(t)} is working again: its agent took up more work after it said ready. Accept it once it says ready again.")
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] != "ready":
            raise Fail(f"{s.ref(t)} isn't ready ({t['state']}); only a Ready task can be accepted.")
        t.pop("attention", None)
        wt = t.get("worktree") if t.get("mode") == "worktree" else None
        t["accepted_at"] = now()
        s.dirty = True
        if not wt:
            # Worked in the folder itself: nothing to merge.
            finish(s, t)
        elif t.get("pr"):
            how = "github"
            error = merge_now(s, t)
            if error == "Checks are still running.":
                # Accepted: it merges by itself once they pass (Merging).
                t["auto_merge"], how, error = "checks", "checks", None
        elif merged_here(s, t) or in_base(s, t):
            # Its own work already in the base branch, or none of its own: nothing to merge.
            t["merged"] = merged_here(s, t)
            finish(s, t, even_if_busy=True)
        elif ff_merge(s, t):
            how = "merged"
            t["merged"] = True
            finish(s, t, even_if_busy=True)
        else:
            how = "agent"
            t["merge_requested"] = now()
            sent, started = tell(s, t, local_merge_msg(s, t), args)
        if not error:
            picker_outcome(s, t)
            keep_comment(s, t, "Accepted with comment", comment, args)
        v = view(s, t)
    if error:
        say(args, {**v, "error": error}, None) if args.json else print(f"herdr-task: {error}", file=sys.stderr)
        sys.exit(1)
    to, delivery = (None, None)
    if comment:
        to, delivery = tell_coordinator(s, t, f'Accepted {s.ref(t)} ("{t["title"]}") with comment:\n{comment}')
    text = {"done": f"{s.ref(t)} accepted: done.",
            "merged": f"{s.ref(t)} accepted: merged into {t.get('base') or 'main'}; done.",
            "github": f"{s.ref(t)} accepted: pull request #{(t.get('pr') or {}).get('number')} merged; done.",
            "checks": f"{s.ref(t)} accepted: it merges once its checks pass.",
            "agent": f"{s.ref(t)} accepted: merge asked of {sent}" + (" (a new agent)" if started else "")}[how]
    extra = {"coordinator": to, "delivery": delivery} if comment else {}
    say(args, {**v, "accepted": how, "terminal": sent, "new_agent": started, **extra}, text)


def tell_coordinator(s, t, text):
    """Sends a message from the person to the space's Coordinator (coordinator), or the task's
    live parent if no space coordinator is found. Returns (address, delivery) where delivery is
    'sent', 'held', or None."""
    addr = coordinator_in(t.get("space"))
    if not addr:
        prev = last_agent(t)
        addr = live_parent((prev or {}).get("parent"))
    if not addr:
        return None, None
    from .news import send_or_hold
    return addr, send_or_hold(addr, text, how="news")


def cmd_comment(args):
    """Sends the person's comment on a Ready task to its space's Coordinator (coordinator),
    leaving the task in Ready so they can review or discuss before accepting."""
    text = str(args.text or "").strip()[:4000]
    if not text:
        raise Fail("Write a comment to send to the Coordinator.")
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] != "ready":
            raise Fail(f"{s.ref(t)} isn't ready ({t['state']}); only a Ready task can be commented on here. "
                       f"To leave a note on the task in any state, run: herdr-task note {s.ref(t)} \"...\"")
        ref, title = s.ref(t), t["title"]
        to, delivery = tell_coordinator(s, t, f'Comment on Ready task {ref} ("{title}"):\n{text}')
        if not delivery:
            raise Fail("No Coordinator is running in this space to receive the comment.")
        keep_comment(s, t, "Comment", text, args)
        v = view(s, t)
    say(args, {**v, "commented": True, "coordinator": to, "delivery": delivery}, f"{ref}: comment {delivery} to {to}.")


def cmd_reject(args):
    """Rejects a Ready task: moves it out of Ready back to Working ('Changes requested') and
    notifies the space's Coordinator (coordinator) that changes are required."""
    reason = str(args.reason or "").strip()[:4000]
    with open_store(args) as s:
        t = s.find(args.id)
        if t["state"] != "ready":
            raise Fail(f"{s.ref(t)} isn't ready ({t['state']}); only a Ready task can be rejected.")
        ref, title = s.ref(t), t["title"]
        t.pop("auto_merge", None)
        why = f"changes requested: {reason}" if reason else "changes requested"
        back_to_work(s, t, why, "Changes requested")
        msg = (f'Rejected Ready task {ref} ("{title}") — changes required:\n{reason}'
               if reason else f'Rejected Ready task {ref} ("{title}") — changes required. Please follow up with the worker.')
        to, delivery = tell_coordinator(s, t, msg)
        keep_comment(s, t, "Rejected", reason, args)
        v = view(s, t)
    note = f"; told {to}" if delivery else "; no Coordinator is running in this space"
    say(args, {**v, "rejected": True, "coordinator": to, "delivery": delivery}, f"{ref} rejected (changes requested){note}.")


def cmd_fix(args):
    with open_store(args) as s:
        t = s.find(args.id)
        if t.get("mode") != "worktree" or not t.get("worktree"):
            raise Fail(f"{s.ref(t)} works in the folder itself; tell its agent what to fix.")
        problem = args.reason or t.get("attention") or "The pull request can't merge yet."
        main, wt, br, base = s.loc["folder"], t["worktree"], t["branch"], t.get("base") or "main"
        msg = (f"Task {s.ref(t)} \"{t['title']}\" can't merge yet: {problem}\n"
               f"Fix it in {wt}: for conflicts, rebase {br} onto {base}; for failing checks, find out why and fix them. "
               f"Run the checks, commit, then run `herdr-task ready {t['id']} --folder {shlex.quote(main)}` to push the fix.")
        t["fix_requested"] = now()
        s.dirty = True
        sent, started = tell(s, t, msg, args)
        back_to_work(s, t, f"asked to fix: {problem}", f"Fixing: {problem}")
        v = view(s, t)
    say(args, {**v, "terminal": sent, "new_agent": started},
        f"{s.ref(t)}: asked {sent} to fix it" + (" (a new agent)" if started else ""))
