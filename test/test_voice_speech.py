import os
import sys
import asyncio
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice-service"))
from speech import speakable, typing  # noqa: E402
from tidy import tidy  # noqa: E402


class Speakable(unittest.TestCase):
    def test_plain_text_is_read_as_written(self):
        self.assertEqual(speakable("All done. The build passed."), "All done. The build passed.")

    def test_markdown_marks_go(self):
        self.assertEqual(speakable("**Fixed** the `foo` bug, see [the docs](https://x.io/a)."), "Fixed the foo bug, see the docs.")

    def test_code_block_becomes_a_note(self):
        s = speakable("Run this:\n```sh\nls -l\n```\nThen retry.")
        self.assertEqual(s, "Run this:\nThere's a code block on screen.\nThen retry.")

    def test_open_code_block_still_a_note(self):
        self.assertIn("code block on screen", speakable("```py\nprint(1)"))

    def test_table_becomes_one_note(self):
        t = "Results:\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\nDone."
        self.assertEqual(speakable(t), "Results:\nThere's a table on screen.\nDone.")

    def test_lists_and_headings(self):
        self.assertEqual(speakable("## Plan\n- one\n- two\n1. three"), "Plan.\none.\ntwo.\nthree.")

    def test_bare_links_and_images(self):
        self.assertEqual(speakable("See https://example.com/x now ![chart](c.png)"), "See a link now an image.")

    def test_long_text_is_cut(self):
        s = speakable("word " * 5000)
        self.assertTrue(s.endswith("The rest is on screen."))
        self.assertLess(len(s), 6100)

    def test_empty(self):
        self.assertEqual(speakable(""), "")
        self.assertEqual(speakable(None), "")


class Typing(unittest.TestCase):
    def test_typing_is_quiet_sized_and_varies(self):
        t = typing(0)
        self.assertEqual(len(t), int(16000 * 2.5) * 2)
        peak = max(abs(int.from_bytes(t[i:i + 2], "little", signed=True)) for i in range(0, len(t), 2))
        self.assertLess(peak, 32767 * 0.35)
        self.assertGreater(peak, 32767 * 0.1)
        self.assertNotEqual(t, typing(1))


class Tidy(unittest.TestCase):
    def run_tidy(self, ask, text="um so i think we should uh ship it"):
        return asyncio.run(tidy(text, ask))

    def test_uses_the_tidied_text(self):
        async def ask(t):
            return " I think we should ship it. "
        self.assertEqual(self.run_tidy(ask), ("I think we should ship it.", True))

    def test_error_falls_back_to_raw(self):
        async def ask(t):
            raise RuntimeError("down")
        self.assertEqual(self.run_tidy(ask), ("um so i think we should uh ship it", False))

    def test_slow_falls_back_to_raw(self):
        import tidy as tm
        old, tm.TIMEOUT_S = tm.TIMEOUT_S, 0.05
        async def ask(t):
            await asyncio.sleep(1)
            return "late"
        try:
            self.assertEqual(self.run_tidy(ask)[1], False)
        finally:
            tm.TIMEOUT_S = old

    def test_runaway_or_empty_answer_falls_back(self):
        async def long(t):
            return "x" * 500
        async def empty(t):
            return "  "
        self.assertFalse(self.run_tidy(long)[1])
        self.assertFalse(self.run_tidy(empty)[1])


if __name__ == "__main__":
    unittest.main()


class OwnVoice(unittest.TestCase):
    GREETING = "Hi, this is the Ranger coordinator."

    def test_greeting_in_front_of_the_real_message_is_dropped(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Hi, this is the Ranger coordinator. Check the build please.", [self.GREETING]), "Check the build please.")

    def test_only_the_greeting_leaves_nothing(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("This is the Ranger coordinator.", [self.GREETING]), "")

    def test_a_slightly_misheard_echo_still_matches(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Hi this is the ranger coordinater. Run the tests", [self.GREETING]), "Run the tests")

    def test_the_person_saying_go_ahead_alone_in_the_middle_is_kept(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Go ahead and run the tests.", [self.GREETING]), "Go ahead and run the tests.")

    def test_unrelated_words_are_kept(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Check the build please.", [self.GREETING, "The build passed."]), "Check the build please.")

    def test_a_short_answer_that_repeats_the_question_is_kept(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Deploy now.", ["Should I deploy now?"]), "Deploy now.")


class StrayText(unittest.TestCase):
    REPLY = "Hi Ben. You're right, the dots came from the call."
    CURLY = "Yes, I\u2019ve confirmed it from the call log."

    def test_dots_and_filler_have_no_words(self):
        from speech import has_words
        for t in ("...", " . ", "Um.", "uh, hmm...", "?!"):
            self.assertFalse(has_words(t), t)

    def test_real_words_count(self):
        from speech import has_words
        self.assertTrue(has_words("Check the build."))
        self.assertTrue(has_words("Stop."))

    def test_reply_heard_back_with_a_misheard_word_is_own_voice(self):
        from speech import is_own_voice
        self.assertTrue(is_own_voice("Hey Ben. Right.", [self.REPLY]))

    def test_curly_apostrophe_in_the_reply_still_matches(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("I've confirmed it.", [self.CURLY]), "")

    def test_interrupting_words_are_not_own_voice(self):
        from speech import is_own_voice
        self.assertFalse(is_own_voice("Stop, wait a second.", [self.REPLY]))
        self.assertFalse(is_own_voice("Stop.", [self.REPLY]))
        self.assertFalse(is_own_voice("Ben, run the tests.", [self.REPLY]))

    def test_real_words_sharing_wording_with_the_reply_are_kept(self):
        from speech import is_own_voice
        reply = "Done. I deployed it to the staging server and the tests passed."
        for t in ("Deploy it to production", "Tests passed.", "Okay, deployed to staging", "You're right.", "Hi Ben"):
            self.assertFalse(is_own_voice(t, [reply, self.REPLY]), t)

    def test_corrections_over_a_long_reading_are_kept(self):
        from speech import is_own_voice
        reply = "I deployed it to the staging server and the tests all passed."
        for t in ("You deployed it to the staging server and the tests failed", "I deployed it to the production server and the tests all passed",
                  "No, the dots came from the call", "Yes, you're right"):
            self.assertFalse(is_own_voice(t, [reply, self.REPLY]), t)

    REPLY2 = "Go ahead. It's replaying the call now, and then I will summarise it."

    def test_echo_cut_off_mid_word_is_own_voice(self):
        from speech import without_own_voice, is_own_voice
        self.assertEqual(without_own_voice("Go ahead. It's repl-", [self.REPLY2]), "")
        self.assertTrue(is_own_voice("Go ahead. It's repl-", [self.REPLY2]))

    def test_the_first_two_words_of_a_fresh_reading_are_echo(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Go ahead.", [self.REPLY2], opening=[self.REPLY2]), "")
        self.assertEqual(without_own_voice("Go ahead.", [self.REPLY2]), "Go ahead.")

    def test_talk_over_the_echo_keeps_the_persons_words(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Go ahead. It's replaying. Stop, wait.", [self.REPLY2]), "Stop, wait.")
        self.assertEqual(without_own_voice("Stop, wait.", [self.REPLY2], opening=[self.REPLY2]), "Stop, wait.")

    def test_person_talking_over_the_opening_echo_keeps_their_words(self):
        from speech import without_own_voice
        self.assertEqual(without_own_voice("Go ahead. Stop, wait.", [self.REPLY2], opening=[self.REPLY2]), "Stop, wait.")
        self.assertEqual(without_own_voice("Go ahead. Stop it now please", [self.REPLY2], opening=[self.REPLY2]), "Stop it now please")
