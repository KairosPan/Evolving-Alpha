import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

from tushare_day import (CODE_CHANGES_PATH, CodeChange, apply_code_changes, code_to_ts, compact, iso,
                         load_code_changes, merge_day, suspended_codes, ts_to_code)


class CodeTests(unittest.TestCase):
    def test_ts_code_round_trip(self):
        self.assertEqual(ts_to_code("600000.SH"), "sh600000")
        self.assertEqual(ts_to_code("300750.SZ"), "sz300750")
        self.assertEqual(ts_to_code("430047.BJ"), "bj430047")
        self.assertEqual(code_to_ts("sz000001"), "000001.SZ")
        self.assertEqual((iso("20181226"), compact("2018-12-26")), ("2018-12-26", "20181226"))

    def test_bad_codes_are_refused(self):
        for bad in ("600000", "600000.XX", "60000.SH"):
            with self.assertRaises(ValueError):
                ts_to_code(bad)
        with self.assertRaises(ValueError):
            code_to_ts("600000.SH")


def _table(text: str) -> Path:
    d = tempfile.mkdtemp()
    path = Path(d) / "changes.csv"
    path.write_text(text, encoding="utf-8")
    return path


class CodeChangeTests(unittest.TestCase):
    def test_repo_table(self):
        self.assertEqual(load_code_changes(CODE_CHANGES_PATH), [
            CodeChange("sz000022", "sz001872", "2018-12-26"),
            CodeChange("sz000043", "sz001914", "2019-12-16"),
            CodeChange("sz300114", "sz302132", "2025-02-17")])

    def test_bad_line_is_named(self):
        with self.assertRaisesRegex(ValueError, "line 2"):
            load_code_changes(_table("old_code,new_code,change_date\nsz000022,sz001872,20181226\n"))

    def test_bad_tables_are_refused(self):
        bad = [
            "old,new,date\nsz000022,sz001872,2018-12-26\n",                       # header
            "old_code,new_code,change_date\n000022.SZ,sz001872,2018-12-26\n",      # code format
            "old_code,new_code,change_date\nsz001872,sz001872,2018-12-26\n",       # same code
            "old_code,new_code,change_date\nsz000022,sz001872,2018-12-26\nsz000022,sz001914,2019-12-16\n",  # repeat
        ]
        for text in bad:
            with self.assertRaises(ValueError, msg=text):
                load_code_changes(_table(text))

    def test_apply(self):
        secs = [{"code": "sz001872", "kind": "STOCK", "list_date": "1993-05-05", "delist_date": ""}]
        out = apply_code_changes(secs, [CodeChange("sz000022", "sz001872", "2018-12-26")])
        self.assertEqual(sorted((s["code"], s["list_date"], s["delist_date"]) for s in out),
                         [("sz000022", "1993-05-05", "2018-12-26"), ("sz001872", "2018-12-26", "")])
        self.assertEqual(secs[0]["list_date"], "1993-05-05")  # input untouched

    def test_apply_refuses_missing_new_or_present_old(self):
        change = CodeChange("sz000022", "sz001872", "2018-12-26")
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            apply_code_changes([], [change])
        both = [{"code": c, "kind": "STOCK", "list_date": "1993-05-05", "delist_date": ""}
                for c in ("sz000022", "sz001872")]
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            apply_code_changes(both, [change])
        late = [{"code": "sz001872", "kind": "STOCK", "list_date": "2019-01-01", "delist_date": ""}]
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            apply_code_changes(late, [change])


D = "2025-03-03"
IDX_SECS = [{"code": "sh000001", "kind": "INDEX", "list_date": "1991-07-15", "delist_date": ""}]
IDX = {"sh000001": dict(open=Decimal("3300.1"), high=Decimal("3320.5"), low=Decimal("3290.0"),
                        close=Decimal("3316.9253"), pre_close=Decimal("3300.0"), vol=Decimal("502417862.0"),
                        amount=Decimal("643980682.9818"))}
CHANGE = CodeChange("sz000022", "sz001872", "2018-12-26")
CHANGED_SECS = apply_code_changes(
    [{"code": "sz001872", "kind": "STOCK", "list_date": "1993-05-05", "delist_date": ""}], [CHANGE]) + IDX_SECS


def stock(code, list_date="2000-01-01", delist=""):
    return {"code": code, "kind": "STOCK", "list_date": list_date, "delist_date": delist}


def bar(ts, **kw):
    row = dict(ts_code=ts, open=Decimal("10.00"), high=Decimal("10.20"), low=Decimal("9.90"),
               close=Decimal("10.03"), pre_close=Decimal("10.00"), vol=Decimal("1000"), amount=Decimal("1003"))
    row.update(kw)
    return row


def merge(date=D, **kw):
    args = dict(secs=IDX_SECS, daily=[], suspensions=[], risk=set(), index_rows=IDX, changes=[], last_close={})
    args.update(kw)
    return merge_day(date, **args)


def by_code(rows):
    return {r["code"]: r for r in rows}


class MergeDayTests(unittest.TestCase):
    def test_traded_row_units(self):
        rows, n = merge(secs=[stock("sh600000"), *IDX_SECS],
                        daily=[bar("600000.SH", vol=Decimal("430108.99"), amount=Decimal("436849.85"))])
        r = by_code(rows)["sh600000"]
        self.assertEqual((r["open"], r["high"], r["low"], r["close"], r["preclose"]), (1000, 1020, 990, 1003, 1000))
        self.assertEqual((r["volume"], r["amount"], r["status"], r["risk_warning"]), (43010899, 43684985000, "T", "0"))
        self.assertEqual((n["rows"], n["traded"]), (2, 1))

    def test_risk_flag_from_stock_st(self):
        rows, _ = merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH")], risk={"sh600000"})
        self.assertEqual(by_code(rows)["sh600000"]["risk_warning"], "1")

    def test_index_units_and_empty_risk(self):
        r = by_code(merge()[0])["sh000001"]
        self.assertEqual((r["close"], r["volume"], r["amount"], r["risk_warning"], r["status"]),
                         (331693, 50241786200, 64398068298180, "", "T"))

    def test_missing_index_row_fails(self):
        with self.assertRaisesRegex(ValueError, "sh000001"):
            merge(index_rows={})

    def test_index_not_yet_listed_needs_no_row(self):
        secs = [{"code": "sz399006", "kind": "INDEX", "list_date": "2010-06-01", "delist_date": ""}]
        self.assertEqual(merge("2009-01-05", secs=secs, index_rows={})[0], [])

    def test_alive_without_row_is_suspended_and_classified(self):
        secs = [stock("sz000001"), stock("sz000002", delist=D), stock("sz000003"), *IDX_SECS]
        rows, n = merge(secs=secs, suspensions=[{"ts_code": "000001.SZ", "suspend_type": "S", "suspend_timing": None}],
                        last_close={"sz000001": 1000, "sz000002": 500, "sz000003": 700})
        got = by_code(rows)
        for code, cents in (("sz000001", 1000), ("sz000002", 500), ("sz000003", 700)):
            r = got[code]
            self.assertEqual((r["open"], r["high"], r["low"], r["close"], r["preclose"]), (cents,) * 5)
            self.assertEqual((r["volume"], r["amount"], r["status"]), (0, 0, "S"))
        self.assertEqual((n["suspend_d"], n["delist_day"], n["inferred"]), (1, 1, ["sz000003"]))

    def test_suspended_row_keeps_risk_flag(self):
        rows, _ = merge(secs=[stock("sz000001"), *IDX_SECS], risk={"sz000001"}, last_close={"sz000001": 1000})
        self.assertEqual(by_code(rows)["sz000001"]["risk_warning"], "1")

    def test_missing_last_close_fails_naming_code(self):
        with self.assertRaisesRegex(ValueError, "sz000003"):
            merge(secs=[stock("sz000003"), *IDX_SECS])

    def test_untimed_suspension_with_row_fails(self):
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH")],
                  suspensions=[{"ts_code": "600000.SH", "suspend_type": "S", "suspend_timing": ""}])

    def test_resumption_same_day_as_suspension_is_traded(self):
        # 603003.SH on 2025-06-10: suspend_d has both S and R, and the stock traded (entered 退市整理期)
        rows, n = merge(secs=[stock("sh603003"), *IDX_SECS], daily=[bar("603003.SH")],
                        suspensions=[{"ts_code": "603003.SH", "suspend_type": "R", "suspend_timing": None},
                                     {"ts_code": "603003.SH", "suspend_type": "S", "suspend_timing": None}])
        self.assertEqual((by_code(rows)["sh603003"]["status"], n["traded"], n["suspend_d"]), ("T", 1, 0))

    def test_timed_suspension_with_row_is_traded(self):
        rows, n = merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH")],
                        suspensions=[{"ts_code": "600000.SH", "suspend_type": "S", "suspend_timing": "09:30-10:30"}])
        self.assertEqual((by_code(rows)["sh600000"]["status"], n["traded"]), ("T", 1))

    def test_row_for_unlisted_code_fails(self):
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(daily=[bar("600000.SH")])
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(secs=[stock("sh600000", list_date="2025-03-04"), *IDX_SECS], daily=[bar("600000.SH")])
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(secs=[stock("sh600000", delist="2025-03-01"), *IDX_SECS], daily=[bar("600000.SH")])

    def test_duplicate_ts_code_fails(self):
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH"), bar("600000.SH")])

    def test_identical_rows_fail_naming_both(self):
        with self.assertRaisesRegex(ValueError, "sh600000.*sz000001|sz000001.*sh600000"):
            merge(secs=[stock("sh600000"), stock("sz000001"), *IDX_SECS],
                  daily=[bar("600000.SH"), bar("000001.SZ", close=Decimal("10.030"))])

    def test_out_of_scope_rows_ignored(self):
        rows, _ = merge(daily=[bar("430047.BJ"), bar("900901.SH")])
        self.assertEqual([r["code"] for r in rows], ["sh000001"])

    def test_stock_price_not_whole_cents_fails(self):
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH", close=Decimal("10.035"))])

    def test_null_or_text_field_fails_naming_code(self):
        for bad in (None, "", "n/a"):
            with self.assertRaisesRegex(ValueError, "2025-03-03.*sh600000"):
                merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH", close=bad)])
        with self.assertRaisesRegex(ValueError, "2025-03-03.*sh000001"):
            merge(index_rows={"sh000001": dict(IDX["sh000001"], vol=None)})

    def test_fractional_volume_fails(self):
        with self.assertRaisesRegex(ValueError, "sh600000"):
            merge(secs=[stock("sh600000"), *IDX_SECS], daily=[bar("600000.SH", vol=Decimal("1.005"))])

    def test_code_change_drops_identical_new_row(self):
        rows, n = merge("2018-12-20", secs=CHANGED_SECS, changes=[CHANGE],
                        daily=[bar("000022.SZ"), bar("001872.SZ")])
        self.assertEqual(sorted(by_code(rows)), ["sh000001", "sz000022"])
        self.assertEqual(n["dropped"], ["sz001872"])

    def test_code_change_rows_differ_fails(self):
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            merge("2018-12-20", secs=CHANGED_SECS, changes=[CHANGE],
                  daily=[bar("000022.SZ"), bar("001872.SZ", close=Decimal("10.04"))])
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            merge("2018-12-20", secs=CHANGED_SECS, changes=[CHANGE], daily=[bar("001872.SZ")])

    def test_old_code_row_on_change_date_fails(self):
        with self.assertRaisesRegex(ValueError, "sz000022"):
            merge("2018-12-26", secs=CHANGED_SECS, changes=[CHANGE], daily=[bar("000022.SZ"), bar("001872.SZ")],
                  last_close={"sz000022": 1000})

    def test_change_date_old_code_is_delist_day(self):
        rows, n = merge("2018-12-26", secs=CHANGED_SECS, changes=[CHANGE], daily=[bar("001872.SZ")],
                        last_close={"sz000022": 1650})
        got = by_code(rows)
        self.assertEqual((got["sz000022"]["status"], got["sz000022"]["close"]), ("S", 1650))
        self.assertEqual(got["sz001872"]["status"], "T")
        self.assertEqual((n["delist_day"], n["inferred"]), (1, []))

    def test_suspended_codes_helper(self):
        secs = [stock("sh600000"), stock("sz000001"), stock("sz000002", list_date="2025-03-04"),
                stock("sz000003", delist="2025-03-01"), stock("sz000004", delist=D), *IDX_SECS]
        self.assertEqual(suspended_codes(D, secs, [bar("600000.SH"), bar("430047.BJ")]), ["sz000001", "sz000004"])


if __name__ == "__main__":
    unittest.main()
