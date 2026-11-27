import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from d1_format import (
    amount_to_fen,
    format_bars_csv,
    index_to_cents,
    normalize_k_row,
    price_to_cents,
    write_calendar,
    write_day,
    write_securities,
)


class PriceTests(unittest.TestCase):
    def test_exact_cents(self):
        self.assertEqual(price_to_cents("10.0300"), 1003)
        with self.assertRaises(ValueError):
            price_to_cents("10.035")

    def test_index_rounding(self):
        self.assertEqual(index_to_cents("3245.1250"), 324513)
        self.assertEqual(index_to_cents("3245.1249"), 324512)

    def test_amount_rounds_to_fen(self):
        self.assertEqual(amount_to_fen("436849849.8500"), 43684984985)
        self.assertEqual(amount_to_fen("0.005"), 1)

    def test_garbage_is_a_value_error(self):
        with self.assertRaises(ValueError):
            price_to_cents("abc")


def raw_row(**kw):
    base = {"date": "2026-02-12", "code": "sh.600010", "open": "10.0000", "high": "10.2000", "low": "9.9000",
            "close": "10.1000", "preclose": "10.0000", "volume": "1000", "amount": "10050.5000",
            "tradestatus": "1", "isST": "0"}
    base.update(kw)
    return base


class RowTests(unittest.TestCase):
    def test_traded_stock_row(self):
        row = normalize_k_row(raw_row(), "STOCK", None)
        self.assertEqual(row, {"code": "sh600010", "open": 1000, "high": 1020, "low": 990, "close": 1010,
                               "preclose": 1000, "volume": 1000, "amount": 1005050, "status": "T",
                               "risk_warning": "0"})

    def test_suspended_empty_prices_use_last_close(self):
        raw = {"date": "2026-02-12", "code": "sz.000020", "open": "", "high": "", "low": "", "close": "",
               "preclose": "", "volume": "", "amount": "", "tradestatus": "0", "isST": "0"}
        row = normalize_k_row(raw, "STOCK", 1530)
        self.assertEqual((row["open"], row["close"], row["preclose"], row["volume"], row["status"]), (1530, 1530, 1530, 0, "S"))

    def test_suspended_without_any_reference_price_fails(self):
        raw = raw_row(open="", high="", low="", close="", preclose="", volume="", amount="", tradestatus="0")
        with self.assertRaises(ValueError):
            normalize_k_row(raw, "STOCK", None)

    def test_suspended_with_filled_prices_keeps_them_and_zero_volume(self):
        raw = raw_row(open="11.5200", high="11.5200", low="11.5200", close="11.5200", preclose="11.5200",
                      volume="", amount="", tradestatus="0")
        row = normalize_k_row(raw, "STOCK", 1152)
        self.assertEqual((row["close"], row["volume"], row["amount"], row["status"]), (1152, 0, 0, "S"))

    def test_risk_warning_values(self):
        self.assertEqual(normalize_k_row(raw_row(isST="1"), "STOCK", None)["risk_warning"], "1")
        self.assertEqual(normalize_k_row(raw_row(isST="0"), "STOCK", None)["risk_warning"], "0")
        self.assertEqual(normalize_k_row(raw_row(isST=""), "STOCK", None)["risk_warning"], "")

    def test_non_cent_stock_price_names_code_and_value(self):
        with self.assertRaises(ValueError) as cm:
            normalize_k_row(raw_row(close="10.1050"), "STOCK", None)
        self.assertIn("sh.600010", str(cm.exception))
        self.assertIn("10.1050", str(cm.exception))

    def test_index_prices_round(self):
        raw = raw_row(code="sh.000001", open="3245.1250", high="3300.0000", low="3200.0000", close="3250.0000",
                      preclose="3240.0000", volume="50241786200", amount="643980682981.8000", isST="")
        row = normalize_k_row(raw, "INDEX", None)
        self.assertEqual((row["code"], row["open"], row["volume"], row["risk_warning"]), ("sh000001", 324513, 50241786200, ""))

    def test_traded_row_that_the_loader_would_reject_fails_early(self):
        with self.assertRaises(ValueError):
            normalize_k_row(raw_row(high="9.0000"), "STOCK", None)

    def test_unknown_tradestatus_fails(self):
        with self.assertRaises(ValueError):
            normalize_k_row(raw_row(tradestatus="2"), "STOCK", None)


def two_rows():
    return [
        normalize_k_row(raw_row(code="sz.000020"), "STOCK", None),
        normalize_k_row(raw_row(code="sh.600010", isST=""), "STOCK", None),
    ]


class WriteTests(unittest.TestCase):
    def write(self, store, rows=None, **kw):
        args = dict(source="baostock", source_version="0.9.4", fetched_at="2026-02-12T11:00:00Z", basis="BACKFILL")
        args.update(kw)
        return write_day(store, "2026-02-12", rows if rows is not None else two_rows(), **args)

    def test_csv_is_sorted_with_header_and_lf(self):
        csv = format_bars_csv(two_rows()).decode()
        self.assertEqual(csv.split("\n")[0], "code,open,high,low,close,preclose,volume,amount,status,risk_warning")
        self.assertEqual([l.split(",")[0] for l in csv.split("\n")[1:-1]], ["sh600010", "sz000020"])
        self.assertTrue(csv.endswith("\n"))
        self.assertNotIn("\r", csv)

    def test_manifest_matches_bytes_and_rewrite_is_identical(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            csv_path = self.write(store)
            json_path = csv_path.with_suffix(".json")
            self.assertEqual(csv_path, store / "d1/bars/2026/2026-02-12.csv")
            first_csv, first_json = csv_path.read_bytes(), json_path.read_bytes()
            manifest = json.loads(first_json)
            self.assertEqual(manifest["sha256"], hashlib.sha256(first_csv).hexdigest())
            self.assertEqual(manifest["rows"], 2)
            self.assertEqual(manifest["availability_basis"], "BACKFILL")
            self.assertEqual(manifest["schema"], "d1-day/1")
            expected = json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
            self.assertEqual(first_json.decode(), expected)
            self.write(store)
            self.assertEqual(csv_path.read_bytes(), first_csv)
            self.assertEqual(json_path.read_bytes(), first_json)
            self.assertEqual([p.name for p in csv_path.parent.iterdir()], ["2026-02-12.csv", "2026-02-12.json"])

    def test_unknown_risk_warning_stays_empty(self):
        with tempfile.TemporaryDirectory() as d:
            csv = self.write(Path(d)).read_text()
            self.assertIn(",T,\n", csv)  # sh600010 with isST empty
            self.assertIn(",T,0\n", csv)

    def test_invalid_basis_is_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                self.write(Path(d), basis="SYNTHETIC")

    def test_calendar_merges_and_dedupes(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            write_calendar(store, ["2026-02-13", "2026-02-12"])
            write_calendar(store, ["2026-02-24", "2026-02-12"])
            self.assertEqual((store / "d1/calendar.csv").read_text(), "date\n2026-02-12\n2026-02-13\n2026-02-24\n")

    def test_securities_sorted_and_normalised(self):
        with tempfile.TemporaryDirectory() as d:
            store = Path(d)
            write_securities(store, [
                {"code": "sz.000020", "kind": "STOCK", "list_date": "1992-01-01", "delist_date": ""},
                {"code": "sh.000001", "kind": "INDEX", "list_date": "1991-07-15", "delist_date": ""},
                {"code": "sh.600070", "kind": "STOCK", "list_date": "1997-06-04", "delist_date": "2025-04-30"},
            ])
            self.assertEqual((store / "d1/securities.csv").read_text(),
                             "code,kind,list_date,delist_date\n"
                             "sh000001,INDEX,1991-07-15,\n"
                             "sh600070,STOCK,1997-06-04,2025-04-30\n"
                             "sz000020,STOCK,1992-01-01,\n")


if __name__ == "__main__":
    unittest.main()
