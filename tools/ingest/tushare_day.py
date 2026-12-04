"""Pure tushare -> D1 helpers: code conversion, the code-change table, and merging one trading day (no I/O
except reading the code-change table)."""
import re
from collections import namedtuple
from pathlib import Path

CODE_CHANGES_PATH = Path(__file__).with_name("tushare_code_changes.csv")
CODE_CHANGES_HEADER = "old_code,new_code,change_date"

_TS_RE = re.compile(r"^(\d{6})\.(SH|SZ|BJ)$")
_D1_RE = re.compile(r"^(sh|sz|bj)(\d{6})$")
_TABLE_CODE_RE = re.compile(r"^(sh|sz)\d{6}$")
_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_COMPACT_RE = re.compile(r"^\d{8}$")

CodeChange = namedtuple("CodeChange", "old new date")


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
