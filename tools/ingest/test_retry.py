import unittest

from retry import RequestFailed, call_with_retry


class Flaky:
    def __init__(self, fail_times):
        self.fail_times, self.calls = fail_times, 0

    def __call__(self):
        self.calls += 1
        if self.calls <= self.fail_times:
            raise TimeoutError("timed out")
        return "ok"


class RetryTests(unittest.TestCase):
    def run_it(self, fn):
        events, sleeps = [], []
        out = call_with_retry(fn, what="sh.600000 2026-01-01..2026-01-31", relogin=lambda: events.append("login"),
                              logout=lambda: events.append("logout"), sleep=sleeps.append)
        return out, events, sleeps

    def test_success_needs_no_relogin(self):
        out, events, sleeps = self.run_it(Flaky(0))
        self.assertEqual((out, events, sleeps), ("ok", [], []))

    def test_timeout_logs_out_logs_in_and_retries_with_backoff(self):
        f = Flaky(2)
        out, events, sleeps = self.run_it(f)
        self.assertEqual(out, "ok")
        self.assertEqual(events, ["logout", "login", "logout", "login"])
        self.assertEqual(sleeps, [2, 5])
        self.assertEqual(f.calls, 3)

    def test_gives_up_after_three_retries_naming_code_and_range(self):
        f = Flaky(99)
        events, sleeps = [], []
        with self.assertRaises(RequestFailed) as cm:
            call_with_retry(f, what="sh.600000 2026-01-01..2026-01-31", relogin=lambda: events.append("login"),
                            logout=lambda: events.append("logout"), sleep=sleeps.append)
        self.assertIn("sh.600000 2026-01-01..2026-01-31", str(cm.exception))
        self.assertEqual(f.calls, 4)
        self.assertEqual(sleeps, [2, 5, 10])

    def test_failing_relogin_is_retried_too(self):
        f = Flaky(1)
        state = {"n": 0}

        def relogin():
            state["n"] += 1
            if state["n"] == 1:
                raise ConnectionError("down")

        out = call_with_retry(f, what="x", relogin=relogin, logout=lambda: None, sleep=lambda s: None)
        self.assertEqual(out, "ok")


if __name__ == "__main__":
    unittest.main()
