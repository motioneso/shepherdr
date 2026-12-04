"""The Qwen voice service's text splitting (the model itself needs the GPU and is not loaded here)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice-service"))
from qwen_server import split_text  # noqa: E402


class SplitText(unittest.TestCase):
    def test_short_text_is_one_piece(self):
        self.assertEqual(split_text("Done.  The tests pass."), ["Done. The tests pass."])

    def test_long_text_is_cut_at_commas_within_the_limit(self):
        text = "word, " * 80
        parts = split_text(text, 50)
        self.assertGreater(len(parts), 1)
        self.assertTrue(all(len(p) <= 50 for p in parts))
        self.assertEqual(" ".join(parts).replace(",", "").split(), ["word"] * 80)

    def test_text_without_spaces_stays_within_limit(self):
        self.assertTrue(all(len(p) <= 200 for p in split_text("x" * 450)))


if __name__ == "__main__":
    unittest.main()
