import tempfile
import unittest
from pathlib import Path

from d1_format import write_day
from tushare_collect import DayCollector, read_closes
from tushare_fixture import FakeTushare, bar, index_bar

CAL = ["2026-01-29", "2026-01-30", "2026-02-02", "2026-02-03"]
SECS = [{"code": "sh000001", "kind": "INDEX", "list_date": "1991-07-15", "delist_date": ""},
        {"code": "sh600010", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},
        {"code": "sz000020", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""}]
INDEX = {"sh000001": {d: index_bar() for d in CAL}}


def fake(bars=None, **kw):
    default = {d: [bar("600010.SH", close="10.00"), bar("000020.SZ", close="15.00", pre_close="15.00")] for d in CAL}
    return FakeTushare(calendar=CAL, secs=SECS, bars=bars or default, index=INDEX, **kw)


def months(days):
    out = {}
    for d in days:
        out.setdefault(d[:7], []).append(d)
    return list(out.values())


def run(client, store, todo=None, log=None):
    col = DayCollector(client, store, client.securities(), log=log)
    by_date, errors = {}, {}
    for chunk in months(CAL):
        b, e = col.collect(chunk, set(chunk) if todo is None else todo & set(chunk))
        by_date.update(b)
        errors.update(e)
        if e:
            break
    return col, by_date, errors


def row(rows, code):
    return next(r for r in rows if r["code"] == code)


class CollectTests(unittest.TestCase):
    def test_merges_days_and_reports_counts(self):
        with tempfile.TemporaryDirectory() as d:
            col, by_date, errors = run(fake(), Path(d))
            self.assertEqual(errors, {})
            self.assertEqual(sorted(by_date), CAL)
            self.assertEqual({r["code"] for r in by_date["2026-01-29"]}, {"sh000001", "sh600010", "sz000020"})
            self.assertEqual(col.report["days"]["2026-01-29"],
                             {"rows": 3, "traded": 2, "suspend_d": 0, "delist_day": 0, "inferred": 0})

    def test_last_close_carries_across_chunks(self):
        bars = {d: [bar("600010.SH"), bar("000020.SZ", close="15.00", pre_close="15.00")] for d in CAL}
        bars["2026-01-30"] = [bar("600010.SH"), bar("000020.SZ", close="15.50", pre_close="15.00")]
        bars["2026-02-02"] = [bar("600010.SH")]  # sz000020 suspended on February's first day
        client = fake(bars, suspensions={"2026-02-02": [{"ts_code": "000020.SZ", "suspend_type": "S",
                                                         "suspend_timing": None}]})
        with tempfile.TemporaryDirectory() as d:
            col, by_date, errors = run(client, Path(d))
            self.assertEqual(errors, {})
            r = row(by_date["2026-02-02"], "sz000020")
            self.assertEqual((r["status"], r["close"], r["preclose"]), ("S", 1550, 1550))
            self.assertEqual(client.count("last_close_before"), 0)
            self.assertEqual(col.report["days"]["2026-02-02"]["suspend_d"], 1)

    def test_first_day_seeds_from_store_previous_day(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            write_day(store, "2026-01-29", [{"code": "sz000020", "open": 1234, "high": 1234, "low": 1234,
                                             "close": 1234, "preclose": 1234, "volume": 1, "amount": 1,
                                             "status": "T", "risk_warning": "0"}],
                      source="tushare", source_version="pro-http-api", fetched_at="2026-02-01T00:00:00Z",
                      basis="BACKFILL")
            bars = {d: [bar("600010.SH")] for d in CAL}
            client = fake(bars)
            col = DayCollector(client, store, client.securities())
            by_date, errors = col.collect(["2026-01-30"], {"2026-01-30"})
            self.assertEqual(errors, {})
            self.assertEqual(row(by_date["2026-01-30"], "sz000020")["close"], 1234)
            self.assertEqual(client.count("last_close_before"), 0)
            self.assertEqual(col.report["inferred"], [["2026-01-30", "sz000020"]])

    def test_missing_close_is_looked_up_once_and_reported(self):
        bars = {d: [bar("600010.SH")] for d in CAL}  # sz000020 suspended throughout, not in suspend_d
        client = fake(bars, history={"sz000020": "8.88"})
        with tempfile.TemporaryDirectory() as d:
            col, by_date, errors = run(client, Path(d))
            self.assertEqual(errors, {})
            self.assertEqual(client.count("last_close_before"), 1)
            self.assertEqual(col.report["lookups"], [["2026-01-29", "sz000020"]])
            self.assertEqual([row(by_date[d], "sz000020")["close"] for d in CAL], [888] * 4)
            self.assertEqual(len(col.report["inferred"]), 4)

    def test_no_close_anywhere_fails_the_day(self):
        client = fake({d: [bar("600010.SH")] for d in CAL})
        with tempfile.TemporaryDirectory() as d:
            _, by_date, errors = run(client, Path(d))
            self.assertEqual(list(errors), ["2026-01-29"])
            self.assertIn("sz000020", errors["2026-01-29"])

    def test_skipped_days_feed_closes_without_fetching(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            run(fake(), store)  # nothing written by the collector itself; write day 1 by hand
            write_day(store, "2026-01-29", [{"code": "sz000020", "open": 777, "high": 777, "low": 777,
                                             "close": 777, "preclose": 777, "volume": 1, "amount": 1,
                                             "status": "T", "risk_warning": "0"}],
                      source="tushare", source_version="pro-http-api", fetched_at="2026-02-01T00:00:00Z",
                      basis="BACKFILL")
            client = fake({d: [bar("600010.SH")] for d in CAL})
            _, by_date, errors = run(client, store, todo=set(CAL[1:]))
            self.assertEqual(errors, {})
            self.assertNotIn(("daily", "2026-01-29"), client.calls)
            self.assertEqual(by_date["2026-01-29"], [])
            self.assertEqual(row(by_date["2026-01-30"], "sz000020")["close"], 777)

    def test_merge_error_stops_chunk(self):
        bars = {d: [bar("600010.SH"), bar("000020.SZ", close="15.00")] for d in CAL}
        bars["2026-01-30"] = bars["2026-01-30"] + [bar("600099.SH")]  # not in the security list
        client = fake(bars)
        with tempfile.TemporaryDirectory() as d:
            col = DayCollector(client, Path(d), client.securities())
            by_date, errors = col.collect(CAL[:2], set(CAL[:2]))
            self.assertEqual(list(errors), ["2026-01-30"])
            self.assertIn("sh600099", errors["2026-01-30"])
            col2 = DayCollector(client, Path(d), client.securities())
            client.calls.clear()
            _, errors = col2.collect(CAL, set(CAL))
            self.assertEqual(list(errors), ["2026-01-30"])
            self.assertNotIn(("daily", "2026-02-02"), client.calls)

    def test_read_closes(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            self.assertEqual(read_closes(store, "2026-01-29"), {})
            write_day(store, "2026-01-29", [{"code": "sh600010", "open": 1, "high": 2, "low": 1, "close": 2,
                                             "preclose": 1, "volume": 1, "amount": 1, "status": "T",
                                             "risk_warning": "0"}],
                      source="tushare", source_version="pro-http-api", fetched_at="2026-02-01T00:00:00Z",
                      basis="BACKFILL")
            self.assertEqual(read_closes(store, "2026-01-29"), {"sh600010": 2})


if __name__ == "__main__":
    unittest.main()
