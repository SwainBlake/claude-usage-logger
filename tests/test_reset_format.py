"""The reset time in `usage` is shown in UTC and German time, never as a bare clock time (19.11.2026: UTC mistaken for local)."""
import pathlib
import sys
import time
from datetime import datetime, timezone
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "server"))
import usage_receiver as ur  # noqa: E402


class ResetFormat(unittest.TestCase):
    def test_both_times_are_labelled(self):
        now_ms = int(time.time() * 1000)
        reset = int(datetime(2026, 11, 19, 7, 30, tzinfo=timezone.utc).timestamp() * 1000)  # 08:30 in Germany (CET)
        samples = [{"ts": now_ms - 60_000, "session": {"percent": 10, "resetsAt": reset}}]
        out = ur.summarize("session", samples, 5 * 3600_000, "h", 5 * 3600_000)
        self.assertIn("19 Nov 07:30 UTC / 08:30 dt", out)


if __name__ == "__main__":
    unittest.main()
