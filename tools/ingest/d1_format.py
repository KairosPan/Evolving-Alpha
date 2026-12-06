"""Writes the D1 on-disk format fixed by packages/data/src/format.ts (stdlib only).

Layout under the store root:
  d1/calendar.csv, d1/securities.csv, d1/bars/YYYY/YYYY-MM-DD.{csv,json}
All CSV is LF-terminated, ASCII-sorted by code, with a trailing newline; prices are integer cents,
volume integer shares, amount integer fen.
"""
import hashlib
import json
import os
import re
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from pathlib import Path

BARS_HEADER = "code,open,high,low,close,preclose,volume,amount,status,risk_warning"
CALENDAR_HEADER = "date"
SECURITIES_HEADER = "code,kind,list_date,delist_date"
BASES = ("BACKFILL", "LIVE_RECEIPT")

STOCK_PREFIXES = ("sh60", "sh68", "sz00", "sz30")
INDEX_CODES = ("sh000001", "sz399001", "sz399006", "sh000300")

_CODE_RE = re.compile(r"^(sh|sz)\d{6}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_FETCHED_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_PRICE_FIELDS = ("open", "high", "low", "close", "preclose")


def _decimal(text: str) -> Decimal:
    try:
        value = Decimal(text.strip())
    except (InvalidOperation, AttributeError):
        raise ValueError(f"not a number: {text!r}") from None
    if not value.is_finite():
        raise ValueError(f"not a finite number: {text!r}")
    return value


def price_to_cents(text: str) -> int:
    """Exact: price x 100 must be a whole number, otherwise ValueError."""
    scaled = _decimal(text) * 100
    if scaled != scaled.to_integral_value():
        raise ValueError(f"price {text!r} is not a whole number of cents")
    return int(scaled)


def index_to_cents(text: str) -> int:
    """Index levels carry 4 decimals; round half up to 0.01."""
    return int((_decimal(text) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def amount_to_fen(text: str) -> int:
    """Turnover in yuan to fen, rounded half up."""
    return int((_decimal(text) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def _shares(text: str) -> int:
    value = _decimal(text)
    if value != value.to_integral_value() or value < 0:
        raise ValueError(f"volume {text!r} is not a non-negative whole number")
    return int(value)


def to_code(source_code: str) -> str:
    """'sh.600000' -> 'sh600000' (already-normalised codes pass through)."""
    code = source_code.replace(".", "")
    if not _CODE_RE.match(code):
        raise ValueError(f"unsupported code {source_code!r}")
    return code


def in_scope(code: str, kind: str) -> bool:
    """Shanghai/Shenzhen A shares plus the four fixed indices; no Beijing exchange."""
    if kind == "STOCK":
        return code.startswith(STOCK_PREFIXES)
    if kind == "INDEX":
        return code in INDEX_CODES
    return False


def normalize_k_row(raw: dict, kind: str, last_close_cents) -> dict:
    """One baostock daily row to a D1 row (all numbers integers). Raises ValueError naming code and raw value."""
    source_code = raw["code"]
    code = to_code(source_code)
    convert = price_to_cents if kind == "STOCK" else index_to_cents
    ts = raw["tradestatus"]
    if ts not in ("0", "1"):
        raise ValueError(f"{source_code} {raw['date']}: tradestatus {ts!r} must be 0 or 1")
    suspended = ts == "0"
    risk = raw["isST"]
    if risk not in ("0", "1", ""):
        raise ValueError(f"{source_code} {raw['date']}: isST {risk!r} must be 0, 1 or empty")

    prices = {}
    for field in _PRICE_FIELDS:
        text = raw[field]
        if text.strip() == "":
            if not suspended:
                raise ValueError(f"{source_code} {raw['date']}: traded row has empty {field}")
            if last_close_cents is None:
                raise ValueError(f"{source_code} {raw['date']}: suspended with empty {field} and no earlier close")
            prices[field] = last_close_cents
            continue
        try:
            prices[field] = convert(text)
        except ValueError as e:
            raise ValueError(f"{source_code} {raw['date']}: {field} {text!r}: {e}") from None

    if suspended:
        volume, amount = 0, 0
    else:
        try:
            volume = _shares(raw["volume"])
            amount = amount_to_fen(raw["amount"])
        except ValueError as e:
            raise ValueError(f"{source_code} {raw['date']}: {e}") from None
        o, h, l, c = prices["open"], prices["high"], prices["low"], prices["close"]
        if h < l or l <= 0 or min(o, c) < l or max(o, c) > h:
            raise ValueError(f"{source_code} {raw['date']}: inconsistent OHLC {o}/{h}/{l}/{c} (cents)")
    return {"code": code, **prices, "volume": volume, "amount": amount,
            "status": "S" if suspended else "T", "risk_warning": risk}


def format_bars_csv(rows: list) -> bytes:
    ordered = sorted(rows, key=lambda r: r["code"])
    codes = [r["code"] for r in ordered]
    if len(set(codes)) != len(codes):
        raise ValueError("duplicate code in day rows")
    lines = [BARS_HEADER]
    for r in ordered:
        lines.append(",".join(str(r[k]) for k in ("code", "open", "high", "low", "close", "preclose",
                                                  "volume", "amount", "status", "risk_warning")))
    return ("\n".join(lines) + "\n").encode("utf-8")


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")  # dot-prefixed: the Node loader ignores leftovers
    tmp.write_bytes(data)
    os.replace(tmp, path)


def day_paths(store: Path, date: str) -> tuple:
    base = store / "d1" / "bars" / date[:4]
    return base / f"{date}.csv", base / f"{date}.json"


def write_day(store: Path, date: str, rows: list, *, source: str, source_version: str,
              fetched_at: str, basis: str) -> Path:
    """Writes the day CSV then its manifest (the manifest marks the day as complete). Returns the CSV path."""
    if not _DATE_RE.match(date):
        raise ValueError(f"bad date {date!r}")
    if basis not in BASES:
        raise ValueError(f"availability basis must be one of {BASES}, got {basis!r}")
    if not _FETCHED_RE.match(fetched_at):
        raise ValueError(f"fetched_at must look like 2026-02-12T11:00:00Z, got {fetched_at!r}")
    csv_bytes = format_bars_csv(rows)
    manifest = {
        "schema": "d1-day/1",
        "date": date,
        "rows": len(rows),
        "sha256": hashlib.sha256(csv_bytes).hexdigest(),
        "source": source,
        "source_version": source_version,
        "fetched_at": fetched_at,
        "availability_basis": basis,
    }
    csv_path, json_path = day_paths(store, date)
    _atomic_write(csv_path, csv_bytes)
    _atomic_write(json_path, (json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8"))
    return csv_path


def write_calendar(store: Path, dates: list) -> None:
    """Merges `dates` into any existing calendar (sorted, de-duplicated)."""
    for d in dates:
        if not _DATE_RE.match(d):
            raise ValueError(f"bad calendar date {d!r}")
    path = store / "d1" / "calendar.csv"
    existing = path.read_text(encoding="utf-8").split("\n")[1:-1] if path.exists() else []
    merged = sorted(set(existing) | set(dates))
    _atomic_write(path, ("\n".join([CALENDAR_HEADER, *merged]) + "\n").encode("utf-8"))


def write_securities(store: Path, secs: list) -> None:
    """Merges securities by code into any existing table (new values win); codes accept 'sh.600000' or 'sh600000'."""
    path = store / "d1" / "securities.csv"
    table = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").split("\n")[1:-1]:
            code, kind, list_date, delist = line.split(",")
            table[code] = (kind, list_date, delist)
    for s in secs:
        if s["kind"] not in ("STOCK", "INDEX"):
            raise ValueError(f"bad kind {s['kind']!r} for {s['code']}")
        for field in ("list_date", "delist_date"):
            if s[field] != "" and not _DATE_RE.match(s[field]):
                raise ValueError(f"bad {field} {s[field]!r} for {s['code']}")
        if not _DATE_RE.match(s["list_date"]):
            raise ValueError(f"missing list_date for {s['code']}")
        table[to_code(s["code"])] = (s["kind"], s["list_date"], s["delist_date"])
    lines = [SECURITIES_HEADER] + [f"{c},{k},{ld},{dd}" for c, (k, ld, dd) in sorted(table.items())]
    _atomic_write(path, ("\n".join(lines) + "\n").encode("utf-8"))
