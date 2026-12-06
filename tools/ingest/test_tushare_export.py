import contextlib
import io
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from export import backfill, capture, main
from test_export import assert_calendar_invariant, day_csv, manifest, reports
from tushare_day import CodeChange
from tushare_fixture import FakeTushare, bar, index_bar

BJT = timezone(timedelta(hours=8))
CAL = ["2026-01-29", "2026-01-30", "2026-02-02", "2026-02-03"]
CHANGE = CodeChange("sz000099", "sz001999", "2026-02-02")
SECS = [{"code": "sh000001", "kind": "INDEX", "list_date": "1991-07-15", "delist_date": ""},
        {"code": "sh600010", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},
        {"code": "sz000050", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": "2026-01-30"},
        {"code": "sz001999", "kind": "STOCK", "list_date": "2001-01-01", "delist_date": ""},
        {"code": "bj430047", "kind": "STOCK", "list_date": "2001-01-01", "delist_date": ""}]


def bars():
    out = {}
    for d in CAL:
        rows = [bar("600010.SH", close="10.00"), bar("430047.BJ", close="3.00")]
        if d < CHANGE.date:
            rows += [bar("000099.SZ", close="20.00"), bar("001999.SZ", close="20.00")]
        else:
            rows.append(bar("001999.SZ", close="21.00", pre_close="20.00"))
        if d == "2026-01-29":
            rows.append(bar("000050.SZ", close="1.50"))
        out[d] = rows
    return out


def fake():
    return FakeTushare(calendar=CAL, secs=SECS, bars=bars(), index={"sh000001": {d: index_bar() for d in CAL}},
                       changes=[CHANGE])


NOW = datetime(2026, 2, 4, 2, 0, tzinfo=timezone.utc)


class TushareExportTests(unittest.TestCase):
    def test_backfill_writes_days_securities_and_report(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            result = backfill(fake(), store, CAL[0], CAL[-1], now=NOW)
            self.assertEqual(result["written"], CAL)
            assert_calendar_invariant(self, store)
            for day in CAL:
                m = manifest(store, day)
                self.assertEqual((m["source"], m["source_version"], m["availability_basis"]),
                                 ("tushare", "pro-http-api", "BACKFILL"))
            secs = (store / "d1/securities.csv").read_text().split("\n")
            self.assertIn("sz000099,STOCK,2001-01-01,2026-02-02", secs)
            self.assertIn("sz001999,STOCK,2026-02-02,", secs)
            self.assertFalse(any(l.startswith("bj") for l in secs))
            day1 = day_csv(store, "2026-01-29").read_text()
            self.assertIn("sz000099,", day1)
            self.assertNotIn("sz001999,", day1)
            self.assertIn("sz000050,150,150,150,150,150,0,0,S,0", day_csv(store, "2026-01-30").read_text())
            self.assertIn("sz000099,2000,2000,2000,2000,2000,0,0,S,0", day_csv(store, "2026-02-02").read_text())
            [rep] = reports(store)
            self.assertEqual((rep["source"], rep["source_version"], rep["status"], rep["command"]),
                             ("tushare", "pro-http-api", "ok", "backfill"))
            self.assertEqual(rep["code_changes"], [["sz000099", "sz001999", "2026-02-02"]])
            self.assertEqual(rep["days"]["2026-01-30"]["delist_day"], 1)
            self.assertEqual(rep["days"]["2026-02-02"]["delist_day"], 1)
            self.assertEqual(rep["dropped"], [["2026-01-29", "sz001999"], ["2026-01-30", "sz001999"]])
            self.assertEqual(rep["inferred"], [])

    def test_resume_skips_days_and_reads_closes_from_store(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            backfill(fake(), store, CAL[0], CAL[1], now=NOW)
            first = day_csv(store, CAL[1]).read_bytes()
            client = fake()
            result = backfill(client, store, CAL[0], CAL[-1], now=NOW)
            self.assertEqual((result["written"], result["skipped"]), (CAL[2:], CAL[:2]))
            self.assertEqual([c for c in client.calls if c[0] == "daily"], [("daily", d) for d in CAL[2:]])
            self.assertEqual(client.count("last_close_before"), 0)
            self.assertEqual(day_csv(store, CAL[1]).read_bytes(), first)
            again = backfill(fake(), store, CAL[0], CAL[-1], now=NOW)
            self.assertEqual(again["written"], [])

    def test_capture_one_day(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            backfill(fake(), store, CAL[0], CAL[2], now=NOW)
            res = capture(fake(), store, CAL[3], now=datetime(2026, 2, 3, 19, 0, tzinfo=BJT))
            self.assertEqual((res["written"], res["basis"]), ([CAL[3]], "LIVE_RECEIPT"))
            self.assertEqual(manifest(store, CAL[3])["source"], "tushare")


class CliTests(unittest.TestCase):
    def test_source_is_required(self):
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as cm:
                main(["backfill", "--store", d, "--start", "2026-02-12", "--end", "2026-02-12"])
            self.assertEqual(cm.exception.code, 2)

    def test_tushare_without_token_fails_cleanly(self):
        err = io.StringIO()
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {}, clear=True), \
                contextlib.redirect_stderr(err):
            code = main(["backfill", "--source", "tushare", "--store", d, "--start", "2026-02-12",
                         "--end", "2026-02-12"])
        self.assertEqual(code, 1)
        self.assertIn("no tushare token", err.getvalue())
        self.assertNotIn("Traceback", err.getvalue())


if __name__ == "__main__":
    unittest.main()
