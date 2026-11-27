"""D1 backfill and daily capture. CLI:

  python3 tools/ingest/export.py backfill --store DIR --start YYYY-MM-DD --end YYYY-MM-DD [--force]
  python3 tools/ingest/export.py capture  --store DIR --date YYYY-MM-DD [--force]

Re-running a day with --force rewrites it from the source: the CSV bytes and its sha256 stay the same for the same
source data; only the manifest's fetched_at (and availability_basis, for capture) can change.

The calendar only ever gains a day after that day's CSV and manifest are on disk, so an interrupted or failed run
never leaves a calendar day without files in front of a day with files (which the Node loader rejects).

Real runs need baostock: `uv run --with baostock python tools/ingest/export.py ...`. Unit tests use a fake client.
"""
import argparse
import sys
from datetime import date as Date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Protocol

from d1_format import day_paths, in_scope, normalize_k_row, write_calendar, write_day, write_securities

SOURCE = "baostock"
BEIJING = timezone(timedelta(hours=8))
LOOKBACK_DAYS = 30  # longer than any exchange holiday gap


class Client(Protocol):
    source_version: str

    def trade_dates(self, start: str, end: str) -> list: ...

    def securities(self) -> list: ...  # dicts: code, kind, list_date, delist_date

    def k_daily(self, code: str, start: str, end: str) -> list: ...


class DayWriteError(Exception):
    """A day could not be written; earlier days stay on disk."""


def _fetched_at(now: datetime) -> str:
    return now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _scoped(secs: list) -> list:
    return [s for s in secs if in_scope(s["code"].replace(".", ""), s["kind"])]


def _has_manifest(store: Path, date: str) -> bool:
    return day_paths(store, date)[1].exists()


def _previous_trade_day(client: Client, first: str):
    lo = (Date.fromisoformat(first) - timedelta(days=LOOKBACK_DAYS)).isoformat()
    earlier = [d for d in client.trade_dates(lo, first) if d < first]
    return max(earlier) if earlier else None


def _collect(client: Client, secs: list, dates: list) -> tuple:
    """Fetches `dates` (ascending, one calendar chunk) for every security alive in it.

    Returns (rows_by_date, first_error_by_date). Each code is queried once, from the trading day before the
    chunk so that a suspended first day can borrow the previous close.
    """
    first, last = dates[0], dates[-1]
    query_start = _previous_trade_day(client, first) or first
    wanted = set(dates)
    by_date = {d: [] for d in dates}
    errors = {}
    for sec in secs:
        listed, delisted = sec["list_date"], sec["delist_date"]
        if listed > last or (delisted != "" and delisted < query_start):
            continue
        last_close = None
        for raw in sorted(client.k_daily(sec["code"], query_start, last), key=lambda r: r["date"]):
            day = raw["date"]
            try:
                if day < first:  # reference row only; a blank close just means nothing to borrow
                    if raw["close"].strip() == "":
                        continue
                    last_close = normalize_k_row(raw, sec["kind"], last_close)["close"]
                elif day in wanted:
                    row = normalize_k_row(raw, sec["kind"], last_close)
                    last_close = row["close"]
                    by_date[day].append(row)
            except ValueError as e:
                # a bad reference row would silently drop the suspension fill, so it fails the chunk's first day
                errors.setdefault(first if day < first else day, str(e))
    return by_date, errors


def _write_chunk(store: Path, dates: list, todo: set, by_date: dict, errors: dict, *, source_version: str,
                 fetched_at: str, basis: str) -> list:
    written = []
    for date in dates:
        if date not in todo:
            continue
        if date in errors:
            raise DayWriteError(f"{date}: {errors[date]}")
        if not by_date[date]:
            raise DayWriteError(f"{date}: the source returned no rows")
        write_day(store, date, by_date[date], source=SOURCE, source_version=source_version,
                  fetched_at=fetched_at, basis=basis)
        write_calendar(store, [date])
        written.append(date)
    return written


def backfill(client: Client, store: Path, start: str, end: str, *, force: bool = False, now=None) -> dict:
    """Writes every trading day in [start, end], one calendar year at a time; days with a manifest are skipped."""
    if Date.fromisoformat(start) > Date.fromisoformat(end):
        raise ValueError(f"start {start} is after end {end}")
    now = now or datetime.now(timezone.utc)
    dates = sorted(client.trade_dates(start, end))
    secs = _scoped(client.securities())
    write_securities(store, secs)
    write_calendar(store, [d for d in dates if _has_manifest(store, d)])
    written, skipped = [], []
    for year in sorted({d[:4] for d in dates}):
        chunk = [d for d in dates if d[:4] == year]
        todo = {d for d in chunk if force or not _has_manifest(store, d)}
        skipped.extend(d for d in chunk if d not in todo)
        if not todo:
            continue
        by_date, errors = _collect(client, secs, chunk)
        written.extend(_write_chunk(store, chunk, todo, by_date, errors, source_version=client.source_version,
                                    fetched_at=_fetched_at(now), basis="BACKFILL"))
    _merge_future_tail(store, dates)
    return {"written": written, "skipped": skipped}


def _last_day_with_files(store: Path):
    names = sorted(p.stem for p in (store / "d1" / "bars").glob("*/*.json") if not p.name.startswith("."))
    return names[-1] if names else None


def _merge_future_tail(store: Path, dates: list) -> None:
    """After a successful run: calendar days past the last day file are allowed (a tail of future days)."""
    last = _last_day_with_files(store)
    write_calendar(store, [d for d in dates if last is None or d > last])


def _basis_for(date: str, now: datetime) -> str:
    opens = datetime.combine(Date.fromisoformat(date), time(18, 0), BEIJING)
    return "LIVE_RECEIPT" if opens <= now.astimezone(BEIJING) < opens + timedelta(hours=15) else "BACKFILL"


def capture(client: Client, store: Path, date: str, *, now: datetime, force: bool = False) -> dict:
    """Captures one trading day. LIVE_RECEIPT only when run in [date 18:00, next day 09:00) Beijing time."""
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    if client.trade_dates(date, date) != [date]:
        raise ValueError(f"{date} is not a trading day")
    basis = _basis_for(date, now)
    secs = _scoped(client.securities())
    write_securities(store, secs)
    if _has_manifest(store, date) and not force:
        write_calendar(store, [date])
        return {"written": [], "skipped": [date], "basis": basis}
    by_date, errors = _collect(client, secs, [date])
    written = _write_chunk(store, [date], {date}, by_date, errors, source_version=client.source_version,
                           fetched_at=_fetched_at(now), basis=basis)
    return {"written": written, "skipped": [], "basis": basis}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="export.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("backfill")
    b.add_argument("--store", required=True, type=Path)
    b.add_argument("--start", required=True)
    b.add_argument("--end", required=True)
    b.add_argument("--force", action="store_true")
    c = sub.add_parser("capture")
    c.add_argument("--store", required=True, type=Path)
    c.add_argument("--date", required=True)
    c.add_argument("--force", action="store_true")
    args = p.parse_args(argv)

    from baostock_client import BaostockClient  # real runs only; imports baostock

    try:
        with BaostockClient() as client:
            if args.cmd == "backfill":
                result = backfill(client, args.store, args.start, args.end, force=args.force)
            else:
                result = capture(client, args.store, args.date, now=datetime.now(timezone.utc), force=args.force)
    except (DayWriteError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
