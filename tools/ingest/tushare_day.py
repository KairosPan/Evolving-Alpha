"""Pure tushare -> D1 helpers: code conversion, the code-change table, and merging one trading day (no I/O
except reading the code-change table)."""
import re
from collections import namedtuple
from decimal import Decimal, InvalidOperation
from pathlib import Path

from d1_format import in_scope, normalize_k_row

CODE_CHANGES_PATH = Path(__file__).with_name("tushare_code_changes.csv")
CODE_CHANGES_HEADER = "old_code,new_code,change_date"

_TS_RE = re.compile(r"^(\d{6})\.(SH|SZ|BJ)$")
_D1_RE = re.compile(r"^(sh|sz|bj)(\d{6})$")
_TABLE_CODE_RE = re.compile(r"^(sh|sz)\d{6}$")
_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_COMPACT_RE = re.compile(r"^\d{8}$")

CodeChange = namedtuple("CodeChange", "old new date")
PRICE_KEYS = ("open", "high", "low", "close", "pre_close", "vol", "amount")


def ts_to_code(ts_code: str) -> str:
    """'600000.SH' -> 'sh600000' (Beijing codes pass through as 'bj...'; scope is checked elsewhere)."""
    m = _TS_RE.match(ts_code)
    if not m:
        raise ValueError(f"unsupported tushare code {ts_code!r}")
    return m.group(2).lower() + m.group(1)


def code_to_ts(code: str) -> str:
    """'sz000001' -> '000001.SZ'."""
    m = _D1_RE.match(code)
    if not m:
        raise ValueError(f"unsupported code {code!r}")
    return f"{m.group(2)}.{m.group(1).upper()}"


def iso(yyyymmdd: str) -> str:
    if not _COMPACT_RE.match(yyyymmdd):
        raise ValueError(f"bad tushare date {yyyymmdd!r}")
    return f"{yyyymmdd[:4]}-{yyyymmdd[4:6]}-{yyyymmdd[6:]}"


def compact(iso_date: str) -> str:
    if not _ISO_RE.match(iso_date):
        raise ValueError(f"bad date {iso_date!r}")
    return iso_date.replace("-", "")


def load_code_changes(path: Path) -> list:
    lines = path.read_text(encoding="utf-8").splitlines()
    if not lines or lines[0].strip() != CODE_CHANGES_HEADER:
        raise ValueError(f"{path}: header must be {CODE_CHANGES_HEADER!r}")
    out, seen = [], set()
    for n, line in enumerate(lines[1:], 2):
        if not line.strip():
            continue
        parts = [p.strip() for p in line.split(",")]
        if len(parts) != 3:
            raise ValueError(f"{path} line {n}: expected 3 fields, got {line!r}")
        old, new, date = parts
        if not (_TABLE_CODE_RE.match(old) and _TABLE_CODE_RE.match(new) and _ISO_RE.match(date)):
            raise ValueError(f"{path} line {n}: bad code or date in {line!r}")
        if old == new:
            raise ValueError(f"{path} line {n}: old and new code are the same")
        if old in seen or new in seen:
            raise ValueError(f"{path} line {n}: a code appears twice in the table")
        seen.update((old, new))
        out.append(CodeChange(old, new, date))
    return out


def apply_code_changes(secs: list, changes: list) -> list:
    """Returns a new list: the new code is listed from the change date and the old code is listed from the
    original listing date until the change date."""
    out = [dict(s) for s in secs]
    by_code = {s["code"]: s for s in out}
    for ch in changes:
        what = f"code change {ch.old}->{ch.new}"
        new = by_code.get(ch.new)
        if new is None:
            raise ValueError(f"{what}: new code not in the security list")
        if ch.old in by_code:
            raise ValueError(f"{what}: old code already in the security list; review the table")
        if ch.date <= new["list_date"]:
            raise ValueError(f"{what}: change date {ch.date} is not after the listing date {new['list_date']}")
        old = {"code": ch.old, "kind": "STOCK", "list_date": new["list_date"], "delist_date": ch.date}
        new["list_date"] = ch.date
        out.append(old)
        by_code[ch.old] = old
    return out


def _alive(sec: dict, date: str) -> bool:
    return sec["list_date"] <= date and (sec["delist_date"] == "" or date <= sec["delist_date"])


def _scoped_daily(daily: list) -> list:
    return [r for r in daily if in_scope(ts_to_code(r["ts_code"]), "STOCK")]


def suspended_codes(date: str, secs: list, daily: list) -> list:
    """Stocks alive on `date` without an in-scope `daily` row, sorted (each needs a last close)."""
    have = {ts_to_code(r["ts_code"]) for r in _scoped_daily(daily)}
    return sorted(s["code"] for s in secs if s["kind"] == "STOCK" and _alive(s, date) and s["code"] not in have)


def _values(row: dict, date: str = "", code: str = "") -> tuple:
    out = []
    for k in PRICE_KEYS:
        try:
            value = Decimal(str(row[k]))
        except (InvalidOperation, KeyError):
            raise ValueError(f"{date}: {code} {k} {row.get(k)!r} is not a number") from None
        if not value.is_finite():
            raise ValueError(f"{date}: {code} {k} {row.get(k)!r} is not a finite number")
        out.append(value)
    return tuple(out)


def _raw(date: str, code: str, row, risk: str) -> dict:
    """A baostock-shaped raw row for `normalize_k_row`; `row` None means suspended (prices from the last close)."""
    if row is None:
        return {"date": date, "code": code, "open": "", "high": "", "low": "", "close": "", "preclose": "",
                "volume": "", "amount": "", "tradestatus": "0", "isST": risk}
    v = dict(zip(PRICE_KEYS, _values(row, date, code)))
    return {"date": date, "code": code, "open": str(v["open"]), "high": str(v["high"]), "low": str(v["low"]),
            "close": str(v["close"]), "preclose": str(v["pre_close"]),
            "volume": str(v["vol"] * 100),       # 手 -> shares
            "amount": str(v["amount"] * 1000),   # 千元 -> yuan
            "tradestatus": "1", "isST": risk}


def merge_day(date: str, *, secs: list, daily: list, suspensions: list, risk: set, index_rows: dict,
              changes: list, last_close: dict) -> tuple:
    """Merges one trading day of tushare data into D1 rows. Returns (rows, counts); raises ValueError naming the
    date and code on anything the design treats as an error."""
    by_code = {}
    for r in _scoped_daily(daily):
        code = ts_to_code(r["ts_code"])
        if code in by_code:
            raise ValueError(f"{date}: {code} has two daily rows")
        by_code[code] = r

    dropped = []
    for ch in changes:
        what = f"{date}: code change {ch.old}->{ch.new}"
        if date < ch.date:
            if ch.new in by_code:
                if ch.old not in by_code:
                    raise ValueError(f"{what}: new code has a row before the change but the old code has none")
                if _values(by_code[ch.new], date, ch.new) != _values(by_code[ch.old], date, ch.old):
                    raise ValueError(f"{what}: rows before the change differ")
                del by_code[ch.new]
                dropped.append(ch.new)
        elif ch.old in by_code:
            raise ValueError(f"{what}: old code {ch.old} has a row on or after the change date")

    secs_by_code = {s["code"]: s for s in secs}
    for code in sorted(by_code):
        sec = secs_by_code.get(code)
        if sec is None:
            raise ValueError(f"{date}: {code} has a daily row but is not in the security list")
        if not _alive(sec, date):
            raise ValueError(f"{date}: {code} has a daily row but is not listed that day "
                             f"(list {sec['list_date']}, delist {sec['delist_date'] or '-'})")

    resumed = {ts_to_code(s["ts_code"]) for s in suspensions if s["suspend_type"] == "R"}
    # an all-day S record counts unless the same day also has an R (resumption) record: the stock traded that day
    halted = {ts_to_code(s["ts_code"]) for s in suspensions
              if s["suspend_type"] == "S" and not s.get("suspend_timing")} - resumed
    for code in sorted(halted & set(by_code)):
        raise ValueError(f"{date}: {code} has a daily row and an all-day suspension record")

    seen = {}
    for code in sorted(by_code):
        key = _values(by_code[code], date, code)
        if key in seen:
            raise ValueError(f"{date}: {seen[key]} and {code} have identical rows (missing code change?)")
        seen[key] = code

    rows = []
    counts = {"rows": 0, "traded": 0, "suspend_d": 0, "delist_day": 0, "inferred": [], "dropped": dropped}
    for code in sorted(by_code):
        rows.append(normalize_k_row(_raw(date, code, by_code[code], "1" if code in risk else "0"), "STOCK", None))
        counts["traded"] += 1
    for code in suspended_codes(date, secs, list(by_code.values())):
        rows.append(normalize_k_row(_raw(date, code, None, "1" if code in risk else "0"), "STOCK",
                                    last_close.get(code)))
        if code in halted:
            counts["suspend_d"] += 1
        elif secs_by_code[code]["delist_date"] == date:
            counts["delist_day"] += 1
        else:
            counts["inferred"].append(code)
    for sec in secs:
        if sec["kind"] != "INDEX" or not _alive(sec, date):
            continue
        row = index_rows.get(sec["code"])
        if row is None:
            raise ValueError(f"{date}: no index_daily row for {sec['code']}")
        rows.append(normalize_k_row(_raw(date, sec["code"], row, ""), "INDEX", None))
    counts["rows"] = len(rows)
    return rows, counts
