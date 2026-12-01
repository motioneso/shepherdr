import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice-service"))
import listen  # noqa: E402


class DropSegment(unittest.TestCase):
    def test_clear_speech_is_kept(self):
        self.assertFalse(listen.drop_segment(0.05, -0.3, 1.2))

    def test_old_rule_still_drops(self):
        self.assertTrue(listen.drop_segment(0.7, -1.2))

    def test_sure_non_speech_alone_drops(self):
        self.assertTrue(listen.drop_segment(0.9, -0.4))

    def test_guessed_words_drop_even_when_not_flagged_silent(self):
        self.assertTrue(listen.drop_segment(0.1, -1.8))

    def test_looping_text_drops(self):
        self.assertTrue(listen.drop_segment(0.1, -0.5, 3.0))

    def test_unusual_word_with_middling_confidence_is_kept(self):
        self.assertFalse(listen.drop_segment(0.2, -1.2, 1.0))


class EnoughSpeech(unittest.TestCase):
    def test_a_breath_is_too_short(self):
        self.assertFalse(listen.enough_speech(4, 32))
        self.assertTrue(listen.enough_speech(5, 32))  # a short "yes" is kept

    def test_a_word_is_enough(self):
        self.assertTrue(listen.enough_speech(10, 32))


class MissingTurnModel(unittest.TestCase):
    def test_off_when_no_path_or_file(self):
        self.assertIsNone(listen.load_turn_model("", lambda *a: None))
        self.assertIsNone(listen.load_turn_model("/nonexistent/model.onnx", lambda *a: None))

    def test_long_wait_only_when_model_is_sure(self):
        self.assertEqual(listen.end_cap(None, 1300), 1300)
        self.assertEqual(listen.end_cap(0.5, 1300), 1300)
        self.assertEqual(listen.end_cap(0.01, 1300), 3000)
        self.assertEqual(listen.end_cap(0.01, 5000), 5000)


if __name__ == "__main__":
    unittest.main()
