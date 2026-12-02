# GENE-87 change log (secrets redacted)

## ~/.claude/settings.json (backup: backups/settings.json.bak)
```diff
-    "mattpocock-skills:domain-modeling": "off"
+    "mattpocock-skills:domain-modeling": "off",
+    "brief": "name-only",
+    "caveman": "name-only",
+    "cli-anything-cc5": "name-only",
+    "codebase-memory": "name-only",
+    "collab": "name-only",
+    "for-Katherine": "name-only",
+    "git-guardrails-claude-code": "name-only",
+    "grill-me-codex": "name-only",
+    "hallmark": "name-only",
+    "huashu-design": "name-only",
+    "migrate-to-shoehorn": "name-only",
+    "scaffold-exercises": "name-only",
+    "screen-callout": "name-only",
+    "setup-pre-commit": "name-only",
+    "terminal-browser": "name-only",
+    "webwright": "name-only",
+    "codex:rescue": "name-only",
+    "webwright:craft": "name-only",
+    "webwright:run": "name-only",
+    "diagram-design:doctor": "name-only",
+    "diagram-design:export-diagram": "name-only",
+    "diagram-design:import-drawio": "name-only",
+    "diagram-design:import-mermaid": "name-only",
+    "diagram-design:profile": "name-only",
+    "codex:codex-cli-runtime": "name-only",
+    "codex:codex-result-handling": "name-only",
+    "codex:gpt-5-4-prompting": "name-only",
+    "last30days:last30days": "name-only",
+    "webwright:webwright": "name-only",
+    "diagram-design:diagram-design": "name-only",
+    "mattpocock-skills:diagnosing-bugs": "name-only",
+    "mattpocock-skills:prototype": "name-only",
+    "mattpocock-skills:code-review": "name-only",
+    "mattpocock-skills:pr": "name-only",
+    "mattpocock-skills:wizard": "name-only",
+    "mattpocock-skills:writing-for-agents": "name-only",
+    "research-topic:research-topic": "name-only",
+    "design:accessibility-review": "name-only",
+    "design:design-critique": "name-only",
+    "design:design-handoff": "name-only",
+    "design:design-system": "name-only",
+    "design:research-synthesis": "name-only",
+    "design:user-research": "name-only",
+    "design:ux-copy": "name-only",
+    "engineering:architecture": "name-only",
+    "engineering:code-review": "name-only",
+    "engineering:debug": "name-only",
+    "engineering:deploy-checklist": "name-only",
+    "engineering:documentation": "name-only",
+    "engineering:incident-response": "name-only",
+    "engineering:standup": "name-only",
+    "engineering:system-design": "name-only",
+    "engineering:tech-debt": "name-only",
+    "engineering:testing-strategy": "name-only",
+    "productivity:memory-management": "name-only",
+    "productivity:start": "name-only",
+    "productivity:task-management": "name-only",
+    "productivity:update": "name-only",
+    "cowork-plugin-management:cowork-plugin-customizer": "name-only",
+    "cowork-plugin-management:create-cowork-plugin": "name-only",
+    "dataviz": "name-only",
+    "keybindings-help": "name-only",
+    "simplify": "name-only",
+    "ship-local": "name-only",
+    "steward": "name-only",
+    "fewer-permission-prompts": "name-only",
+    "claude-approvals": "name-only",
+    "loop": "name-only",
+    "schedule": "name-only",
+    "run": "name-only",
+    "plugin-authoring": "name-only",
+    "init": "name-only",
+    "security-review": "name-only",
+    "anthropic-skills:artifact-emulator": "name-only",
+    "anthropic-skills:built-in-browser": "name-only",
+    "anthropic-skills:chrome-browser": "name-only",
+    "anthropic-skills:computer-use": "name-only",
+    "anthropic-skills:deep-research": "name-only",
+    "anthropic-skills:docs": "name-only",
+    "anthropic-skills:docx": "name-only",
+    "anthropic-skills:google-workspace": "name-only",
+    "anthropic-skills:import-memory": "name-only",
+    "anthropic-skills:morning": "name-only",
+    "anthropic-skills:pdf": "name-only",
+    "anthropic-skills:pptx": "name-only",
+    "anthropic-skills:skill-creator": "name-only",
+    "anthropic-skills:xlsx": "name-only"
-        "matcher": "Grep|Glob",
-        "hooks": [
-          {
-            "type": "command",
-            "command": "~/.claude/hooks/cbm-code-discovery-gate",
-            "timeout": 5
-          }
-        ]
-      },
-      {
-        "matcher": "(AskUserQuestion|ask_user|ask_question|ask_followup_question|request_user_input(_async)?|question)$",
-        "hooks": [
-          {
-            "type": "command",
-            "command": "python3 /home/ben/.agents/hooks/research-before-question.py common PreToolUse",
-            "timeout": 2
-          }
-        ]
-      },
-      {
-        "hooks": [
-          {
-            "type": "command",
-            "command": "python3 /home/ben/.agents/hooks/research-before-question.py common SessionStart",
-            "timeout": 2
-          }
-        ]
-      },
-      {
-            "command": "python3 /home/ben/.agents/hooks/research-before-question.py common SubagentStart",
-            "timeout": 2
-          }
-        ]
-      },
-      {
-        "hooks": [
-          {
-            "type": "command",
-    "superpowers@claude-plugins-official": true,
+    "superpowers@claude-plugins-official": false,
-    "context7@claude-plugins-official": true,
+    "context7@claude-plugins-official": false,
```

## ~/.claude.json (backup: backups/claude.json.bak); server entries only, no env or headers
- user servers before: hindsight, build123d, vikunja, wm-kit, cc5, camofox, codebase-memory-mcp, agentmail
- user servers after: hindsight, vikunja, camofox
- cc5, wm-kit: moved to project /mnt/unity-nvme/projects/ranger-game (applies to its worktrees, tested)
- agentmail: moved to project /home/ben/general
- build123d: entry removed; venv /home/ben/.local/share/build123d-venv left in place
- codebase-memory-mcp: entry removed; ~/.codex/config.toml untouched
- claudeInChromeDefaultEnabled: true -> false (t29h adds --chrome to its own launch)

## ~/AGENTS.md (backup: backups/AGENTS.md.bak)
- Look-up-answers section removed; file now empty. Codex still gets it via ~/.codex/hooks.json.

## ~/.claude/CLAUDE.md (backup: backups/CLAUDE.md.bak)
```diff
-1. Look in the current conversation, then the relevant code, settings, and project docs. Prefer the codebase graph for code discovery; use bounded text searches when needed.
+1. Look in the current conversation, then the relevant code, settings, and project docs. Use bounded grep and file reads for code discovery.
```

## Why
- superpowers plugin off: Ben's decision 7 (2026-12-02).
- context7 plugin off: decision 2, an unused account sign-in stub.
- CLAUDE.md wording: the general coordinator (t29h) asked for it when codebase-memory was retired for Claude.
- cc5 and wm-kit in a worktree: tested by a real run in the task-643 Ranger worktree (both loaded).
- ~/.codex/config.toml was not touched by this task.
