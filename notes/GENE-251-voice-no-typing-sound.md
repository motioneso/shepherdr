# GENE-251 voice: typing sound removed

- Branch: task/251-voice-no-typing-sound (worktree /home/ben/.herdr/worktrees/general/task-251-fork), base task/158-fork-matches-live.
- Removed the keyboard typing loop from voice-service/server.py, the typing() generator from voice-service/speech.py, the README Waiting row, and its old test.
- The waiting state message and the reply/interrupt flow are unchanged.
- Not deployed. The live herdr-voice.service was not touched; it needs Ben's approval to restart.
- Tests: python3 -m unittest discover -s test -p "test_*voice*.py" (61 pass).
