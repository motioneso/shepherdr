"""A task's proof and what its Accept card shows (as Shepherdr's merge card): the proof artifact
its agent made, and the evidence from Git, GitHub and that artifact, never the agent's own words
(only its summary)."""

import hashlib
import json
import os
import re

import time

from .base import Fail, HOME, git, timed_out
from .github import BAD, PENDING, pr_view

ARTIFACTS = os.path.join(HOME, ".herdr", "artifacts")
# Files named on the card, and commits.
FEW = 3
# What reading the Git and GitHub evidence may take in all (seconds). A big repo under disk load can be slow; the card then
# says what it couldn't read in time (evidence["slow"]) rather than wait for it.
BUDGET = 20


def artifacts_of(folder):
    """This folder's artifacts, newest first (herdr-artifact's list for it; the same slug rule)."""
    rel = os.path.relpath(folder, HOME) if folder == HOME or folder.startswith(HOME + "/") else folder
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", "home" if rel == "." else rel.strip("/")).strip("-") or "root"
    for name in (slug, f"{slug}-{hashlib.sha1(folder.encode()).hexdigest()[:6]}"):
        try:
            with open(os.path.join(ARTIFACTS, name + ".json")) as f:
                d = json.load(f)
        except (OSError, ValueError):
            continue
        if d.get("folder") in (None, folder):
            return d.get("artifacts") or []
    return []


def find_proof(s, t, given=None):
    """The task's proof artifact, {id, title}: the one given (ready --proof <id>), else its newest
    artifact titled as a proof ("HAT-2: ... · Proof") since it started. None: it made none. A proof
    is always a recipe (the person accepts from their phone too): a custom panel is refused."""
    arts = artifacts_of(s.loc["folder"])
    if given:
        a = next((a for a in arts if a.get("id") == given.strip()), None)
        if not a:
            raise Fail(f"No artifact {given} in {s.loc['folder']} (herdr-artifact list shows them).")
    else:
        ref, since = s.ref(t).upper(), t.get("started") or 0
        mine = [a for a in arts if (a.get("task") or "").upper() == ref and re.search(r"\bproof\b", a.get("title") or "", re.I)
                and (a.get("at") or 0) >= since]
        a = mine[0] if mine else None
    if not a:
        return None
    files = a.get("files") or []
    if "main.js" in files or "recipe.json" not in files:
        raise Fail(f"Your proof {a['id']} is a custom panel, which the person can't open on their phone. Make it a recipe "
                   f"(recipe.json; `herdr-artifact guide`, A task's proof), `herdr-artifact update {a['id']} <dir>`, then run ready again.")
    return {"id": a["id"], "title": a.get("title") or a["id"]}


TLDR = re.compile(r"^\s*tl\s*;?\s*dr\b", re.I)


def tldr_of(recipe):
    """The TL;DR a proof recipe opens with, as markdown: a callout titled TL;DR (its md), or a heading
    titled TL;DR (its text, callout and list blocks up to the next heading or other block, as markdown). None: it has none (or it is empty)."""
    blocks = recipe.get("blocks") if isinstance(recipe, dict) else None
    blocks = blocks if isinstance(blocks, list) else []
    for i, b in enumerate(blocks[:6]):
        if not isinstance(b, dict):
            continue
        if b.get("type") == "callout" and TLDR.match(str(b.get("title") or "")):
            md = str(b.get("md") or "").strip()
            if md:
                return md
        if b.get("type") == "heading" and TLDR.match(str(b.get("text") or "")):
            parts = []
            for n in blocks[i + 1:]:
                if not isinstance(n, dict) or n.get("type") == "heading":
                    break
                if n.get("type") in ("text", "callout"):
                    parts.append(str(n.get("md") or "").strip())
                elif n.get("type") == "list" and isinstance(n.get("items"), list):
                    mark = (lambda k: f"{k + 1}.") if n.get("ordered") else (lambda k: "-")
                    parts.append("\n".join(f"{mark(k)} {x}" for k, x in enumerate(n["items"])))
                else:
                    break
            md = "\n\n".join(x for x in parts if x)
            if md:
                return md
    return None


def proof_tldr(s, proof):
    """The TL;DR of a proof {id, ...}, read from its newest kept version's recipe.json; None when it has none."""
    if not proof:
        return None
    a = next((a for a in artifacts_of(s.loc["folder"]) if a.get("id") == proof.get("id")), None)
    v = (a or {}).get("version")
    if not v:
        return None
    try:
        with open(os.path.join(ARTIFACTS, "files", proof["id"], f"v{v}", "recipe.json")) as f:
            return tldr_of(json.load(f))
    except (OSError, ValueError):
        return None


def numstat(out, files):
    """git --numstat lines added into files {path: [added, removed]} (binary files count 0)."""
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) == 3:
            a, r, path = parts
            cur = files.setdefault(path, [0, 0])
            cur[0] += int(a) if a.isdigit() else 0
            cur[1] += int(r) if r.isdigit() else 0


def checks_of(t, timeout=None):
    """GitHub's checks on its pull request, in words: {state, text}; failed and running say so,
    so a green one is never assumed."""
    if not t.get("pr"):
        return {"state": "none", "text": "No GitHub checks here"}
    outcome = {}
    v = pr_view(t, timeout=timeout, outcome=outcome)
    if not v:
        # slow: GitHub didn't answer in time, which a retry may fix (not gh missing or signed out).
        return {"state": "unknown", "text": "Couldn't ask GitHub", **({"slow": True} if outcome.get("timed_out") else {})}
    rows = v.get("statusCheckRollup") or []
    word = lambda c: (c.get("conclusion") or c.get("state") or "").upper()
    bad = [c.get("name") or c.get("context") or "a check" for c in rows if word(c) in BAD]
    running = [c for c in rows if (c.get("status") or c.get("state") or "").upper() in PENDING and not c.get("conclusion")]
    if bad:
        return {"state": "failed", "text": f"{len(bad)} failing: " + ", ".join(bad[:FEW])}
    if running:
        return {"state": "running", "text": f"{len(running)} of {len(rows)} still running"}
    if not rows:
        return {"state": "none", "text": "No checks on its pull request"}
    return {"state": "passed", "text": f"All {len(rows)} passed"}


def evidence(s, t, budget=BUDGET):
    """What an Accept card shows: {summary, details, commits: {count, list}, diff: {files, added, removed,
    list} or None, git (False: not a git folder), scope, checks, proof, tldr (its proof's TL;DR, or None),
    slow: what Git or GitHub didn't answer within `budget` seconds, from "changes", "checks"}.
    Reads the task as it was handed over; it holds no lock."""
    main, out = s.loc["folder"], {"summary": t.get("summary"), "details": t.get("details"), "proof": t.get("proof") or find_proof(s, t)}
    out["tldr"] = proof_tldr(s, out["proof"])
    out["slow"] = []
    deadline = time.monotonic() + budget
    left = lambda: max(1.0, deadline - time.monotonic())
    slow = []

    def g(*args):
        ok, text, err = git(main, *args, timeout=left())
        if timed_out(err) and "changes" not in slow:
            slow.append("changes")
        return ok, text, err

    commits, files = [], {}
    fmt = "--format=%h%x09%s"
    if s.loc["kind"] != "repo":
        out.update(git=False, commits={"count": 0, "list": []}, diff=None, checks=checks_of(t, timeout=left()))
        out["slow"] = ["checks"] if out["checks"].get("slow") else []
        return out
    if t.get("mode") == "worktree" and t.get("branch"):
        # Its branch past where it meets its base: exactly what Accept merges.
        ok, tip, _ = g("rev-parse", "--verify", "--quiet", f"refs/heads/{t['branch']}")
        tip = tip if ok and tip else t.get("head")
        base = t.get("base") or "main"
        since = base if g("rev-parse", "--verify", "--quiet", base)[0] else t.get("start")
        if tip and since:
            ok, log, _ = g("log", fmt, f"{since}..{tip}")
            commits = [line.split("\t", 1) for line in log.splitlines() if "\t" in line] if ok else []
            ok, diff, _ = g("diff", "--numstat", f"{since}...{tip}")
            if ok:
                numstat(diff, files)
            else:
                files = None
        out["scope"] = f"{t['branch']} into {base}"
    else:
        # In the folder itself: the commits made here while it worked (other work committed here
        # meanwhile counts too, so the card says "while it worked").
        start, end = (t.get("started") or 0) // 1000, ((t.get("ready_at") or 0) // 1000 + 60) or None
        rng = [f"--since=@{start}"] + ([f"--until=@{end}"] if end else [])
        ok, log, _ = g("log", fmt, *rng)
        commits = [line.split("\t", 1) for line in log.splitlines() if "\t" in line] if ok else []
        ok, diff, _ = g("log", "--numstat", "--format=", *rng)
        if ok:
            numstat(diff, files)
        else:
            files = None
        out["scope"] = "committed here while it worked"
    out["git"] = True
    out["commits"] = {"count": len(commits), "list": [{"sha": c[0], "subject": c[1]} for c in commits[:FEW]]}
    out["diff"] = None if files is None else {
        "files": len(files), "added": sum(v[0] for v in files.values()), "removed": sum(v[1] for v in files.values()),
        "list": [{"path": p, "added": v[0], "removed": v[1]} for p, v in sorted(files.items(), key=lambda x: -(x[1][0] + x[1][1]))[:FEW]]}
    out["checks"] = checks_of(t, timeout=left())
    out["slow"] = slow + (["checks"] if out["checks"].get("slow") else [])
    return out
