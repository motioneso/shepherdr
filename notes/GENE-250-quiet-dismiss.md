# GENE-250: quiet dismiss

Branch task/250-quiet-dismiss, off task/158-fork-matches-live. Not deployed; live shepherdr.service untouched.

- core/asks.js: DISMISSED is now "Question closed." (still a deny, since a waiting permission or question hook needs a reply to unblock). The "Dismissed on the web" card line is unchanged.
- core/secrets.js: dismissedLine is now `Question closed: NAME.`. The agent still gets one line, because a secret ask ends the agent's turn and it waits on a reply.
- Every dismiss path (service, chat card x, web) goes through these two, so no other code changed. Mod copies synced; sync-shared --check passes.
- Tests: core/asks.test.js, service/asks.test.ts, service/secrets.test.ts.
- mods/chat/ask-deliver.py: the line the agent gets for a dismissed question card is now `Question closed: NAME.` (review found it still matched the old wording). Tests in test/test_ask_hook.py.
