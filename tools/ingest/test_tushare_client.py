import json
import tempfile
import unittest
import urllib.error
from decimal import Decimal
from pathlib import Path

from retry import RequestFailed
from tushare_client import (API_URL, DAILY_PAGE_LIMIT, MAX_CALLS_PER_MINUTE, TushareClient, TushareError,
                            read_token, token_from)
from tushare_day import CodeChange

TOKEN = "s3cr3t-token-value"


class Clock:
    def __init__(self):
        self.t = 1000.0
        self.sleeps = []

    def monotonic(self):
        return self.t

    def sleep(self, s):
        self.sleeps.append(s)
        self.t += s


class Resp:
    def __init__(self, body: bytes):
        self.body = body

    def read(self):
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def ok(fields, items, has_more=False):
    return {"code": 0, "msg": "", "data": {"fields": fields, "items": items, "has_more": has_more}}


class FakeHttp:
    """Answers by api_name from a dict of lists (one entry per call; the last one repeats) or a callable."""

    def __init__(self, answers):
        self.answers = answers
        self.requests = []

    def __call__(self, req, timeout=None):
        body = json.loads(req.data.decode("utf-8"))
        self.requests.append({"url": req.full_url, "body": body, "timeout": timeout})
        answer = self.answers[body["api_name"]]
        if callable(answer):
            answer = answer(body)
        elif isinstance(answer, list):
            answer = answer.pop(0) if len(answer) > 1 else answer[0]
        if isinstance(answer, Exception):
            raise answer
        return Resp(json.dumps(answer).encode("utf-8"))


def client(answers, changes=(), log=None):
    http, clock = FakeHttp(answers), Clock()
    c = TushareClient(TOKEN, list(changes), urlopen=http, sleep=clock.sleep, monotonic=clock.monotonic, log=log)
    return c, http, clock


class QueryTests(unittest.TestCase):
    def test_posts_token_in_body_and_decodes_decimals(self):
        c, http, _ = client({"daily": [ok(["ts_code", "close"], [["600000.SH", 10.03]])]})
        self.assertEqual(c.query("daily", "ts_code,close", trade_date="20250303"),
                         [{"ts_code": "600000.SH", "close": Decimal("10.03")}])
        req = http.requests[0]
        self.assertEqual(req["url"], API_URL)
        self.assertNotIn(TOKEN, req["url"])
        self.assertEqual(req["body"], {"api_name": "daily", "token": TOKEN, "params": {"trade_date": "20250303"},
                                       "fields": "ts_code,close"})
        self.assertEqual(req["timeout"], 30)

    def test_follows_has_more_with_offset(self):
        c, http, _ = client({"daily": [ok(["ts_code"], [["600000.SH"], ["600001.SH"]], True),
                                       ok(["ts_code"], [["600002.SH"]], False)]})
        self.assertEqual([r["ts_code"] for r in c.query("daily", "ts_code", trade_date="20250303")],
                         ["600000.SH", "600001.SH", "600002.SH"])
        self.assertNotIn("offset", http.requests[0]["body"]["params"])
        self.assertEqual(http.requests[1]["body"]["params"]["offset"], 2)

    def test_full_page_is_followed_even_without_has_more(self):
        c, http, _ = client({"daily": [ok(["ts_code"], [["600000.SH"], ["600001.SH"]], False),
                                       ok(["ts_code"], [["600002.SH"]], False)]})
        rows = c.query("daily", "ts_code", page_limit=2, trade_date="20250303")
        self.assertEqual([r["ts_code"] for r in rows], ["600000.SH", "600001.SH", "600002.SH"])
        self.assertEqual(http.requests[0]["body"]["params"]["limit"], 2)
        self.assertEqual(http.requests[1]["body"]["params"]["offset"], 2)

    def test_page_that_does_not_advance_fails(self):
        c, http, _ = client({"daily": [ok(["ts_code"], [["600000.SH"], ["600001.SH"]], True)]})
        with self.assertRaisesRegex(TushareError, "did not advance"):
            c.query("daily", "ts_code", trade_date="20250303")
        self.assertEqual(len(http.requests), 2)

    def test_daily_pages_by_limit(self):
        c, http, _ = client({"daily": [ok(["ts_code"], [["600000.SH"]])]})
        c.daily("2025-03-03")
        self.assertEqual(http.requests[0]["body"]["params"]["limit"], DAILY_PAGE_LIMIT)

    def test_has_more_with_empty_page_fails(self):
        c, _, _ = client({"daily": [ok(["ts_code"], [], True)]})
        with self.assertRaisesRegex(RequestFailed, "empty page"):
            c.query("daily", "ts_code", trade_date="20250303")

    def test_api_error_never_shows_token(self):
        lines = []
        c, http, _ = client({"daily": [{"code": 40203, "msg": "没有权限", "data": None}]}, log=lines.append)
        with self.assertRaises(RequestFailed) as cm:
            c.query("daily", trade_date="20250303")
        self.assertIn("40203", str(cm.exception))
        self.assertNotIn(TOKEN, str(cm.exception))
        self.assertTrue(lines)
        for line in lines:
            self.assertNotIn(TOKEN, line)
        self.assertEqual(len(http.requests), 4)  # 1 + len(TUSHARE_BACKOFF_SECONDS)

    def test_retries_transient_failure_with_backoff(self):
        c, http, clock = client({"daily": [urllib.error.URLError("reset"), ok(["ts_code"], [["600000.SH"]])]})
        self.assertEqual(len(c.query("daily", "ts_code", trade_date="20250303")), 1)
        self.assertIn(5, clock.sleeps)
        self.assertEqual(len(http.requests), 2)

    def test_rate_limit_spaces_calls(self):
        c, _, clock = client({"daily": [ok(["ts_code"], [["600000.SH"]])]})
        start = clock.t
        for _ in range(3):
            c.query("daily", "ts_code", trade_date="20250303")
        self.assertGreaterEqual(clock.t - start, 2 * 60 / MAX_CALLS_PER_MINUTE - 1e-9)


class TokenTests(unittest.TestCase):
    def _file(self, text):
        d = tempfile.mkdtemp()
        p = Path(d) / "tk.csv"
        p.write_text(text, encoding="utf-8")
        return p

    def test_read_token_formats(self):
        for text in ("abc\n", "﻿token\r\nabc  \r\n", "token\nabc\n", "  abc"):
            self.assertEqual(read_token(self._file(text)), "abc", msg=repr(text))
        for text in ("", "token\n", "\n\n"):
            with self.assertRaises(ValueError, msg=repr(text)):
                read_token(self._file(text))

    def test_token_from_prefers_env(self):
        f = self._file("token\nfromfile\n")
        self.assertEqual(token_from({"TUSHARE_TOKEN": " fromenv "}, f), "fromenv")
        self.assertEqual(token_from({"TUSHARE_TOKEN": "  "}, f), "fromfile")
        self.assertEqual(token_from({}, f), "fromfile")
        with self.assertRaisesRegex(ValueError, "no tushare token"):
            token_from({}, None)


class EndpointTests(unittest.TestCase):
    def test_securities_maps_codes_and_applies_changes(self):
        def stock_basic(body):
            rows = {"L": [["001872.SZ", "19930505", None], ["430047.BJ", "20200101", None]],
                    "D": [["600070.SH", "20000101", "20250430"]],
                    "P": []}[body["params"]["list_status"]]
            return ok(["ts_code", "list_date", "delist_date"], rows)

        def index_basic(body):
            dates = {"000001.SH": "19910715", "399001.SZ": "19950123", "399006.SZ": "20100601", "000300.SH": "20050408"}
            ts = body["params"]["ts_code"]
            return ok(["ts_code", "list_date"], [[ts, dates[ts]]])

        c, _, _ = client({"stock_basic": stock_basic, "index_basic": index_basic},
                         changes=[CodeChange("sz000022", "sz001872", "2018-12-26")])
        got = {s["code"]: (s["kind"], s["list_date"], s["delist_date"]) for s in c.securities()}
        self.assertEqual(got["sz000022"], ("STOCK", "1993-05-05", "2018-12-26"))
        self.assertEqual(got["sz001872"], ("STOCK", "2018-12-26", ""))
        self.assertEqual(got["sh600070"], ("STOCK", "2000-01-01", "2025-04-30"))
        self.assertEqual(got["bj430047"], ("STOCK", "2020-01-01", ""))
        self.assertEqual(got["sh000001"], ("INDEX", "1991-07-15", ""))
        self.assertEqual(got["sz399006"], ("INDEX", "2010-06-01", ""))

    def test_odd_delisted_code_is_skipped_and_logged_but_listed_one_fails(self):
        def stock_basic(body):
            rows = {"L": [["001872.SZ", "19930505", None]],
                    "D": [["T600018.SH", "20000719", "20061020"]], "P": []}[body["params"]["list_status"]]
            return ok(["ts_code", "list_date", "delist_date"], rows)
        index_basic = lambda body: ok(["ts_code", "list_date"], [[body["params"]["ts_code"], "19910715"]])
        lines = []
        c, _, _ = client({"stock_basic": stock_basic, "index_basic": index_basic}, log=lines.append)
        self.assertNotIn("T600018", " ".join(s["code"] for s in c.securities()))
        self.assertTrue(any("T600018.SH" in l for l in lines))

        def listed_odd(body):
            rows = {"L": [["T600018.SH", "20000719", None]], "D": [], "P": []}[body["params"]["list_status"]]
            return ok(["ts_code", "list_date", "delist_date"], rows)
        c, _, _ = client({"stock_basic": listed_odd, "index_basic": index_basic})
        with self.assertRaisesRegex(ValueError, "T600018.SH"):
            c.securities()

    def test_trade_dates_iso_sorted(self):
        c, http, _ = client({"trade_cal": [ok(["cal_date"], [["20250305"], ["20250303"], ["20250304"]])]})
        self.assertEqual(c.trade_dates("2025-03-03", "2025-03-05"), ["2025-03-03", "2025-03-04", "2025-03-05"])
        self.assertEqual(http.requests[0]["body"]["params"],
                         {"exchange": "SSE", "start_date": "20250303", "end_date": "20250305", "is_open": "1"})

    def test_day_endpoints(self):
        c, _, _ = client({
            "suspend_d": [ok(["ts_code", "suspend_type", "suspend_timing"], [["600058.SH", "S", None]])],
            "stock_st": [ok(["ts_code"], [["600079.SH"], ["000001.SZ"]])],
            "index_daily": [ok(["trade_date", "close"], [["20250304", 3300.1], ["20250303", 3316.9253]])]})
        self.assertEqual(c.suspensions("2025-03-03")[0]["ts_code"], "600058.SH")
        self.assertEqual(c.risk_codes("2025-03-03"), {"sh600079", "sz000001"})
        bars = c.index_daily("sh000001", "2025-03-03", "2025-03-04")
        self.assertEqual(sorted(bars), ["2025-03-03", "2025-03-04"])
        self.assertEqual(bars["2025-03-03"]["close"], Decimal("3316.9253"))

    def test_last_close_before_picks_latest_earlier_row(self):
        c, http, _ = client({"daily": [ok(["trade_date", "close"], [["20170419", 5.5], ["20171229", 6.25]])]})
        self.assertEqual(c.last_close_before("sz000629", "2018-01-02"), "6.25")
        self.assertEqual(http.requests[0]["body"]["params"], {"ts_code": "000629.SZ", "end_date": "20180101"})
        c, _, _ = client({"daily": [ok(["trade_date", "close"], [])]})
        self.assertIsNone(c.last_close_before("sz000629", "2018-01-02"))


if __name__ == "__main__":
    unittest.main()
