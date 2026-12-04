import tempfile
import unittest
from pathlib import Path

from tushare_day import (CODE_CHANGES_PATH, CodeChange, apply_code_changes, code_to_ts, compact, iso,
                         load_code_changes, ts_to_code)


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


if __name__ == "__main__":
    unittest.main()
