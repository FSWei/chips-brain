import json
import unittest
from review import review


class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.state = dict(scope="public", revision=3, project="demo")
        self.packet = dict(project="demo", base_revision=3, proposal="请先验证更正。")

    def test_candidate(self):
        self.assertEqual(review(json.dumps(self.packet), self.state), self.packet["proposal"])

    def test_unsafe_or_stale(self):
        for change in (dict(base_revision=2), dict(base_revision=4), dict(base_revision=True),
                       dict(project="private"), dict(proposal="ok\nnext"), dict(cmd="ignored"),
                       dict(proposal="\u202eabc"), dict(proposal="x"*221), dict(proposal="api_key"),
                       dict(proposal=""), dict(proposal=3), dict(proposal="\x1b[1m")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                review(json.dumps({**self.packet, **change}), self.state)

    def test_ambiguity(self):
        with self.assertRaises(ValueError):
            review('{"project":"other",' + json.dumps(self.packet)[1:], self.state)
        with self.assertRaises(ValueError):
            review(json.dumps(self.packet), {**self.state, "scope": "private"})


if __name__ == "__main__":
    unittest.main()
