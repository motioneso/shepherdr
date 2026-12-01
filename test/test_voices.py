import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "voice-service"))
from voices import ALLOWED, choose, lang  # noqa: E402


class Choose(unittest.TestCase):
    def test_known_voice_is_used(self):
        self.assertEqual(choose("am_michael", None, "bm_george", 1.3), ("am_michael", 1.3))
        self.assertEqual(choose("af_heart", None, "bm_george", 1.3), ("af_heart", 1.3))

    def test_no_voice_gets_the_default(self):
        self.assertEqual(choose(None, None, "bm_george", 1.3), ("bm_george", 1.3))

    def test_unknown_or_bad_voice_gets_the_default(self):
        for bad in ("nope", "", 5, ["af_heart"], "../am_michael"):
            self.assertEqual(choose(bad, None, "bm_george", 1.3)[0], "bm_george")

    def test_only_the_three_chosen_voices(self):
        self.assertNotIn("am_adam", ALLOWED)
        self.assertEqual(choose("am_adam", None, "bm_george", 1.3)[0], "bm_george")

    def test_speed_is_clamped_and_bad_speed_defaults(self):
        self.assertEqual(choose(None, 9, "bm_george", 1.3)[1], 1.6)
        self.assertEqual(choose(None, 0.1, "bm_george", 1.3)[1], 0.7)
        for bad in ("x", float("nan"), None, [1]):
            self.assertEqual(choose(None, bad, "bm_george", 1.3)[1], 1.3)

    def test_language_setup(self):
        self.assertEqual(lang("bm_george"), "b")
        self.assertEqual(lang("am_michael"), "a")
        self.assertEqual(lang("af_heart"), "a")


if __name__ == "__main__":
    unittest.main()
