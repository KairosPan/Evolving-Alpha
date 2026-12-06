import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from export import DayWriteError, backfill, capture
from make_fixture import FakeClient

BJT = timezone(timedelta(hours=8))


def day_csv(store: Path, date: str) -> Path:
    return store / "d1/bars" / date[:4] / f"{date}.csv"


def manifest(store: Path, date: str) -> dict:
    return json.loads(day_csv(store, date).with_suffix(".json").read_text())


def assert_calendar_invariant(tc, store: Path):
    """No calendar day without files may precede a day with files (what loadStore enforces)."""
    days = (store / "d1/calendar.csv").read_text().split("\n")[1:-1]
    have = [d for d in days if day_csv(store, d).with_suffix(".json").exists()]
    tc.assertTrue(have)
    tc.assertEqual([d for d in days if d <= have[-1]], [d for d in days if d <= have[-1] and d in have])


class BackfillTests(unittest.TestCase):
    def test_failed_earlier_backfill_keeps_calendar_loadable(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            backfill(FakeClient(), store, "2026-02-24", "2026-02-24")
            client = FakeClient(overrides={("sh.600010", "2026-02-13"): {"close": "10.0350"}})
            with self.assertRaises(DayWriteError):
                backfill(client, store, "2026-02-12", "2026-02-13")
            assert_calendar_invariant(self, store)
            self.assertEqual((store / "d1/calendar.csv").read_text(), "date\n2026-02-12\n2026-02-24\n")

    def test_each_month_is_persisted_before_the_next_is_fetched(self):
        class FailsInMarch(FakeClient):
            def k_daily(self, code, start, end):
                if end >= "2026-03-01":
                    raise TimeoutError("stalled")
                return super().k_daily(code, start, end)

        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            cal = ["2026-01-05", "2026-02-12", "2026-03-02"]
            with self.assertRaises(TimeoutError):
                backfill(FailsInMarch(calendar=cal), store, "2026-01-05", "2026-03-02")
            self.assertTrue(day_csv(store, "2026-01-05").exists())
            self.assertTrue(day_csv(store, "2026-02-12").exists())
            self.assertFalse(day_csv(store, "2026-03-02").exists())
            assert_calendar_invariant(self, store)
            again = backfill(FakeClient(calendar=cal), store, "2026-01-05", "2026-03-02")  # restart skips done days
            self.assertEqual(again["written"], ["2026-03-02"])
            self.assertEqual(again["skipped"], ["2026-01-05", "2026-02-12"])

    def test_progress_lines_for_months_codes_and_days(self):
        import export
        lines = []
        old = export.PROGRESS_EVERY
        export.PROGRESS_EVERY = 2
        try:
            with tempfile.TemporaryDirectory() as d:
                backfill(FakeClient(), Path(d), "2026-02-12", "2026-02-24", log=lines.append)
        finally:
            export.PROGRESS_EVERY = old
        self.assertTrue(any(l.startswith("month 2026-02") for l in lines))
        self.assertTrue(any("2/4 codes" in l and "elapsed" in l for l in lines))
        self.assertEqual([l for l in lines if l.startswith("wrote ")].__len__(), 3)

    def test_start_after_end_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                backfill(FakeClient(), Path(d), "2026-02-24", "2026-02-12")
            self.assertFalse((Path(d) / "d1").exists())

    def test_bad_reference_row_is_surfaced(self):
        with tempfile.TemporaryDirectory() as d:
            client = FakeClient(calendar=["2025-12-31", "2026-01-05"],
                                overrides={("sh.600010", "2025-12-31"): {"close": "10.0350"}})
            with self.assertRaises(DayWriteError) as cm:
                backfill(client, Path(d), "2026-01-05", "2026-01-05")
            self.assertIn("10.0350", str(cm.exception))

    def test_backfill_writes_calendar_securities_and_days_from_fake_client(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            result = backfill(FakeClient(), store, "2026-02-12", "2026-02-24")
            self.assertEqual(result["written"], ["2026-02-12", "2026-02-13", "2026-02-24"])
            self.assertEqual((store / "d1/calendar.csv").read_text(), "date\n2026-02-12\n2026-02-13\n2026-02-24\n")
            secs = (store / "d1/securities.csv").read_text()
            self.assertIn("sh000001,INDEX,", secs)
            self.assertIn("sz000020,STOCK,", secs)
            self.assertNotIn("bj", secs)
            self.assertNotIn("sh900", secs)
            csv = day_csv(store, "2026-02-13").read_text().split("\n")
            self.assertEqual(csv[0], "code,open,high,low,close,preclose,volume,amount,status,risk_warning")
            susp = [l for l in csv if l.startswith("sz000020,")][0]
            self.assertEqual(susp, "sz000020,1530,1530,1530,1530,1530,0,0,S,0")
            st = [l for l in day_csv(store, "2026-02-12").read_text().split("\n") if l.startswith("sh600030,")][0]
            self.assertTrue(st.endswith(",T,1"))
            index = [l for l in csv if l.startswith("sh000001,")][0]
            self.assertTrue(index.startswith("sh000001,324513,"))
            self.assertEqual(manifest(store, "2026-02-12")["availability_basis"], "BACKFILL")
            self.assertEqual(manifest(store, "2026-02-12")["source"], "baostock")
            self.assertNotIn("bj430047", day_csv(store, "2026-02-12").read_text())

    def test_backfill_skips_existing_days_unless_forced(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            backfill(FakeClient(), store, "2026-02-12", "2026-02-24")
            before = day_csv(store, "2026-02-12").read_bytes()
            day_csv(store, "2026-02-12").write_bytes(b"tampered\n")  # a skipped day is never re-read
            again = backfill(FakeClient(), store, "2026-02-12", "2026-02-24")
            self.assertEqual(again["written"], [])
            self.assertEqual(again["skipped"], ["2026-02-12", "2026-02-13", "2026-02-24"])
            self.assertEqual(day_csv(store, "2026-02-12").read_bytes(), b"tampered\n")
            forced = backfill(FakeClient(), store, "2026-02-12", "2026-02-24", force=True)
            self.assertEqual(forced["written"], ["2026-02-12", "2026-02-13", "2026-02-24"])
            self.assertEqual(day_csv(store, "2026-02-12").read_bytes(), before)

    def test_rewrite_is_byte_identical(self):
        fixed = datetime(2026, 3, 1, 0, 0, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            for d in (a, b):
                backfill(FakeClient(), Path(d), "2026-02-12", "2026-02-24", now=fixed)
            for rel in ("d1/calendar.csv", "d1/securities.csv", "d1/bars/2026/2026-02-13.csv", "d1/bars/2026/2026-02-13.json"):
                self.assertEqual((Path(a) / rel).read_bytes(), (Path(b) / rel).read_bytes())

    def test_non_cent_stock_price_fails_the_day_with_code_and_value(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            client = FakeClient(overrides={("sh.600010", "2026-02-13"): {"close": "10.0350"}})
            with self.assertRaises(DayWriteError) as cm:
                backfill(client, store, "2026-02-12", "2026-02-24")
            msg = str(cm.exception)
            self.assertIn("2026-02-13", msg)
            self.assertIn("sh.600010", msg)
            self.assertIn("10.0350", msg)
            self.assertTrue(day_csv(store, "2026-02-12").exists())  # earlier day stays
            self.assertFalse(day_csv(store, "2026-02-13").exists())
            self.assertFalse(day_csv(store, "2026-02-24").exists())

    def test_cross_year_chunks_seed_last_close_from_previous_trading_day(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            client = FakeClient(calendar=["2025-12-31", "2026-01-05"], suspended={("sz.000020", "2026-01-05")})
            backfill(client, store, "2025-12-31", "2026-01-05")
            line = [l for l in day_csv(store, "2026-01-05").read_text().split("\n") if l.startswith("sz000020,")][0]
            self.assertEqual(line, "sz000020,1530,1530,1530,1530,1530,0,0,S,0")


def reports(store: Path) -> list:
    return [json.loads(p.read_text()) for p in sorted((store / "ingest-reports").glob("*.json"))]


class SourceAndReportTests(unittest.TestCase):
    def test_manifest_source_comes_from_client(self):
        with tempfile.TemporaryDirectory() as d:
            backfill(FakeClient(), Path(d), "2026-02-12", "2026-02-12")
            self.assertEqual(manifest(Path(d), "2026-02-12")["source"], "baostock")

    def test_store_with_other_source_is_refused(self):
        from tushare_fixture import FakeTushare
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            backfill(FakeClient(), store, "2026-02-12", "2026-02-12")
            other = FakeTushare(calendar=["2026-02-13"], secs=[], bars={})
            with self.assertRaisesRegex(ValueError, "baostock.*new store directory"):
                backfill(other, store, "2026-02-13", "2026-02-13")
            self.assertFalse(day_csv(store, "2026-02-13").exists())

    def test_vanished_security_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            (store / "d1").mkdir()
            (store / "d1/securities.csv").write_text("code,kind,list_date,delist_date\nsh600999,STOCK,2000-01-01,\n")
            with self.assertRaisesRegex(ValueError, "sh600999"):
                backfill(FakeClient(), store, "2026-02-12", "2026-02-12")

    def test_report_written_on_success_and_failure(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            now = datetime(2026, 2, 25, 0, 0, tzinfo=timezone.utc)
            backfill(FakeClient(), store, "2026-02-12", "2026-02-12", now=now)
            bad = FakeClient(overrides={("sh.600010", "2026-02-13"): {"close": "10.0350"}})
            with self.assertRaises(DayWriteError):
                backfill(bad, store, "2026-02-13", "2026-02-13", now=now)
            names = sorted(p.name for p in (store / "ingest-reports").glob("*.json"))
            self.assertEqual(names, ["20260225T000000Z-backfill-2.json", "20260225T000000Z-backfill.json"])
            ok_, failed = reports(store)[1], reports(store)[0]
            self.assertEqual((ok_["schema"], ok_["source"], ok_["status"], ok_["error"], ok_["written"]),
                             ("ingest-report/1", "baostock", "ok", None, ["2026-02-12"]))
            self.assertEqual(ok_["days"], {"2026-02-12": {"rows": 4}})
            self.assertEqual(ok_["code_changes"], [])
            self.assertEqual(failed["status"], "failed")
            self.assertIn("600010", failed["error"])


class FailureReportTests(unittest.TestCase):
    def test_failure_report_lists_days_written_earlier_in_the_failing_month(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            bad = FakeClient(overrides={("sh.600010", "2026-02-13"): {"close": "10.0350"}})
            with self.assertRaises(DayWriteError):
                backfill(bad, store, "2026-02-12", "2026-02-24")
            self.assertTrue(day_csv(store, "2026-02-12").exists())
            [rep] = reports(store)
            self.assertEqual((rep["status"], rep["written"]), ("failed", ["2026-02-12"]))
            self.assertEqual(rep["days"], {"2026-02-12": {"rows": 4}})


class CaptureTests(unittest.TestCase):
    def test_failed_earlier_capture_keeps_calendar_loadable(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            capture(FakeClient(), store, "2026-02-24", now=datetime(2026, 2, 24, 19, 0, tzinfo=BJT))
            client = FakeClient(overrides={("sh.600010", "2026-02-13"): {"close": "10.0350"}})
            with self.assertRaises(DayWriteError):
                capture(client, store, "2026-02-13", now=datetime(2026, 2, 13, 19, 0, tzinfo=BJT))
            assert_calendar_invariant(self, store)
            self.assertEqual((store / "d1/calendar.csv").read_text(), "date\n2026-02-24\n")

    def test_evening_capture_is_live_receipt(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            now = datetime(2026, 2, 13, 19, 0, tzinfo=BJT)
            capture(FakeClient(), store, "2026-02-13", now=now)
            m = manifest(store, "2026-02-13")
            self.assertEqual(m["availability_basis"], "LIVE_RECEIPT")
            self.assertEqual(m["fetched_at"], "2026-02-13T11:00:00Z")
            self.assertEqual((store / "d1/calendar.csv").read_text(), "date\n2026-02-13\n")

    def test_late_capture_is_backfill(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            capture(FakeClient(), store, "2026-02-13", now=datetime(2026, 2, 14, 10, 0, tzinfo=BJT))
            self.assertEqual(manifest(store, "2026-02-13")["availability_basis"], "BACKFILL")

    def test_window_edges(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            capture(FakeClient(), store, "2026-02-13", now=datetime(2026, 2, 13, 18, 0, tzinfo=BJT))
            self.assertEqual(manifest(store, "2026-02-13")["availability_basis"], "LIVE_RECEIPT")
            capture(FakeClient(), store, "2026-02-13", now=datetime(2026, 2, 14, 9, 0, tzinfo=BJT), force=True)
            self.assertEqual(manifest(store, "2026-02-13")["availability_basis"], "BACKFILL")
            capture(FakeClient(), store, "2026-02-13", now=datetime(2026, 2, 13, 17, 59, tzinfo=BJT), force=True)
            self.assertEqual(manifest(store, "2026-02-13")["availability_basis"], "BACKFILL")

    def test_capture_uses_previous_trading_day_for_suspension_fill(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            capture(FakeClient(), store, "2026-02-13", now=datetime(2026, 2, 13, 19, 0, tzinfo=BJT))
            line = [l for l in day_csv(store, "2026-02-13").read_text().split("\n") if l.startswith("sz000020,")][0]
            self.assertEqual(line, "sz000020,1530,1530,1530,1530,1530,0,0,S,0")

    def test_existing_day_is_skipped_unless_forced(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            now = datetime(2026, 2, 13, 19, 0, tzinfo=BJT)
            capture(FakeClient(), store, "2026-02-13", now=now)
            res = capture(FakeClient(), store, "2026-02-13", now=datetime(2026, 2, 14, 10, 0, tzinfo=BJT))
            self.assertEqual(res["skipped"], ["2026-02-13"])
            self.assertEqual(manifest(store, "2026-02-13")["availability_basis"], "LIVE_RECEIPT")

    def test_non_trading_day_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            with self.assertRaises(ValueError):
                capture(FakeClient(), store, "2026-02-14", now=datetime(2026, 2, 14, 19, 0, tzinfo=BJT))
            self.assertFalse((store / "d1").exists())

    def test_naive_now_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                capture(FakeClient(), Path(d), "2026-02-13", now=datetime(2026, 2, 13, 19, 0))


if __name__ == "__main__":
    unittest.main()
