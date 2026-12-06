"""D1 backfill and daily capture. CLI:

  python3 tools/ingest/export.py backfill --source {baostock,tushare} --store DIR --start YYYY-MM-DD --end YYYY-MM-DD [--force]
  python3 tools/ingest/export.py capture  --source {baostock,tushare} --store DIR --date YYYY-MM-DD [--force]

A store holds data from one source only: a run refuses a store whose day manifests name another source.
Every run writes a JSON evidence report to <store>/ingest-reports/, whether it succeeds or fails.

Re-running a day with --force rewrites it from the source: the CSV bytes and its sha256 stay the same for the same
source data; only the manifest's fetched_at (and availability_basis, for capture) can change.

The calendar only ever gains a day after that day's CSV and manifest are on disk, so an interrupted or failed run
never leaves a calendar day without files in front of a day with files (which the Node loader rejects).

Real baostock runs need the package: `uv run --with baostock python tools/ingest/export.py --source baostock ...`.
Real tushare runs need only the standard library and a token, from the TUSHARE_TOKEN environment variable or
`--token-file PATH` (a bare token, or a CSV with a `token` header); the token is never printed.
Unit tests use fake clients.
"""
import argparse
import json
import os
import sys
import time as clock
from datetime import date as Date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Protocol

from retry import RequestFailed
from d1_format import (_atomic_write, day_paths, in_scope, normalize_k_row, to_code, write_calendar, write_day,
                       write_securities)

REPORT_SCHEMA = "ingest-report/1"
BEIJING = timezone(timedelta(hours=8))
LOOKBACK_DAYS = 30  # longer than any exchange holiday gap
PROGRESS_EVERY = 100  # codes


def stderr_log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


class Client(Protocol):
    source: str  # "baostock" or "tushare"; recorded in every manifest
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


def _collect(client: Client, secs: list, dates: list, log=None) -> tuple:
    """Fetches `dates` (ascending, one calendar chunk) for every security alive in it.

    Returns (rows_by_date, first_error_by_date). Each code is queried once, from the trading day before the
    chunk so that a suspended first day can borrow the previous close. `log` gets a line every PROGRESS_EVERY codes.
    """
    first, last = dates[0], dates[-1]
    query_start = _previous_trade_day(client, first) or first
    wanted = set(dates)
    by_date = {d: [] for d in dates}
    errors = {}
    started = clock.monotonic()
    for done, sec in enumerate(secs, 1):
        if log and done % PROGRESS_EVERY == 0:
            log(f"chunk {first}..{last}: {done}/{len(secs)} codes, {clock.monotonic() - started:.0f}s elapsed")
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


def _write_chunk(store: Path, dates: list, todo: set, by_date: dict, errors: dict, *, source: str,
                 source_version: str, fetched_at: str, basis: str, log=None, on_written=None) -> list:
    """Writes the chunk's todo days in order; `on_written(date, rows)` runs after each day lands, so a caller sees
    the days written before a later day fails."""
    written = []
    for date in dates:
        if date not in todo:
            continue
        if date in errors:
            raise DayWriteError(f"{date}: {errors[date]}")
        if not by_date[date]:
            raise DayWriteError(f"{date}: the source returned no rows")
        write_day(store, date, by_date[date], source=source, source_version=source_version,
                  fetched_at=fetched_at, basis=basis)
        write_calendar(store, [date])
        written.append(date)
        if on_written:
            on_written(date, len(by_date[date]))
        if log:
            log(f"wrote {date} ({len(by_date[date])} rows)")
    return written


def _check_store(store: Path, source: str, secs: list) -> None:
    """One source per store, and no stored security may vanish from the source's list."""
    others = set()
    for path in (store / "d1" / "bars").glob("*/*.json"):
        if not path.name.startswith("."):
            found = json.loads(path.read_text(encoding="utf-8")).get("source")
            if found != source:
                others.add(str(found))
    if others:
        raise ValueError(f"store {store} already holds {', '.join(sorted(others))} data; "
                         f"write {source} data to a new store directory")
    path = store / "d1" / "securities.csv"
    if path.exists():
        stored = {line.split(",")[0] for line in path.read_text(encoding="utf-8").split("\n")[1:] if line}
        gone = sorted(stored - {to_code(s["code"]) for s in secs})
        if gone:
            raise ValueError(f"{len(gone)} stored securities are missing from the {source} security list: "
                             f"{', '.join(gone[:10])}{' ...' if len(gone) > 10 else ''}")


def _collector(client: Client, store: Path, secs: list, log):
    if client.source != "tushare":
        return None
    from tushare_collect import DayCollector
    return DayCollector(client, store, secs, log=log)


def _start_report(client: Client, command: str, start: str, end: str, now: datetime) -> dict:
    return {"schema": REPORT_SCHEMA, "source": client.source, "source_version": client.source_version,
            "command": command, "start": start, "end": end, "started_at": _fetched_at(now), "finished_at": None,
            "status": "failed", "error": None, "written": [], "skipped": [],
            "code_changes": [list(ch) for ch in getattr(client, "changes", [])],
            "days": {}, "inferred": [], "lookups": [], "dropped": []}


def write_report(store: Path, report: dict) -> Path:
    """Writes <store>/ingest-reports/<started_at>-<command>.json (with -2, -3 ... if that name is taken)."""
    folder = store / "ingest-reports"
    folder.mkdir(parents=True, exist_ok=True)
    stem = report["started_at"].replace("-", "").replace(":", "") + "-" + report["command"]
    path, n = folder / f"{stem}.json", 1
    while path.exists():
        n += 1
        path = folder / f"{stem}-{n}.json"
    _atomic_write(path, (json.dumps(report, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode("utf-8"))
    return path


def _finish_report(store: Path, report: dict, collector, by_date_rows: dict) -> None:
    report["finished_at"] = _fetched_at(datetime.now(timezone.utc))
    if collector is not None:
        report.update({k: collector.report[k] for k in ("days", "inferred", "lookups", "dropped")})
    else:
        report["days"] = {d: {"rows": by_date_rows[d]} for d in report["written"]}
    write_report(store, report)


def backfill(client: Client, store: Path, start: str, end: str, *, force: bool = False, now=None,
             log=None) -> dict:
    """Writes every trading day in [start, end], one calendar month at a time (each month is durable on its own); days with a manifest are skipped."""
    if Date.fromisoformat(start) > Date.fromisoformat(end):
        raise ValueError(f"start {start} is after end {end}")
    now = now or datetime.now(timezone.utc)
    report = _start_report(client, "backfill", start, end, now)
    collector, rows_written = None, {}
    try:
        dates = sorted(client.trade_dates(start, end))
        secs = _scoped(client.securities())
        _check_store(store, client.source, secs)
        write_securities(store, secs)
        write_calendar(store, [d for d in dates if _has_manifest(store, d)])
        collector = _collector(client, store, secs, log)
        written, skipped = report["written"], report["skipped"]

        def record(day, rows):
            written.append(day)
            rows_written[day] = rows

        for month in sorted({d[:7] for d in dates}):
            chunk = [d for d in dates if d[:7] == month]
            todo = {d for d in chunk if force or not _has_manifest(store, d)}
            skipped.extend(d for d in chunk if d not in todo)
            if not todo:
                if collector is not None:
                    collector.collect(chunk, set())  # keeps the last-close relay going
                continue
            if log:
                log(f"month {month}: {len(todo)} of {len(chunk)} days to fetch")
            if collector is not None:
                by_date, errors = collector.collect(chunk, todo)
            else:
                by_date, errors = _collect(client, secs, chunk, log)
            _write_chunk(store, chunk, todo, by_date, errors, source=client.source,
                         source_version=client.source_version, fetched_at=_fetched_at(now), basis="BACKFILL", log=log,
                         on_written=record)
        _merge_future_tail(store, dates)
        report["status"] = "ok"
        return {"written": list(written), "skipped": list(skipped)}
    except Exception as e:
        report["error"] = str(e)
        raise
    finally:
        _finish_report(store, report, collector, rows_written)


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


def capture(client: Client, store: Path, date: str, *, now: datetime, force: bool = False, log=None) -> dict:
    """Captures one trading day. LIVE_RECEIPT only when run in [date 18:00, next day 09:00) Beijing time."""
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    if client.trade_dates(date, date) != [date]:
        raise ValueError(f"{date} is not a trading day")
    basis = _basis_for(date, now)
    report = _start_report(client, "capture", date, date, now)
    collector, rows_written = None, {}
    try:
        secs = _scoped(client.securities())
        _check_store(store, client.source, secs)
        write_securities(store, secs)
        if _has_manifest(store, date) and not force:
            write_calendar(store, [date])
            report["skipped"].append(date)
            report["status"] = "ok"
            return {"written": [], "skipped": [date], "basis": basis}
        collector = _collector(client, store, secs, log)
        if collector is not None:
            by_date, errors = collector.collect([date], {date})
        else:
            by_date, errors = _collect(client, secs, [date], log)
        written = _write_chunk(store, [date], {date}, by_date, errors, source=client.source,
                               source_version=client.source_version, fetched_at=_fetched_at(now), basis=basis,
                               log=log, on_written=lambda d, n: (report["written"].append(d),
                                                                 rows_written.__setitem__(d, n)))
        report["status"] = "ok"
        return {"written": written, "skipped": [], "basis": basis}
    except Exception as e:
        report["error"] = str(e)
        raise
    finally:
        _finish_report(store, report, collector, rows_written)


def _client(args):
    if args.source == "baostock":
        from baostock_client import BaostockClient  # real runs only; imports baostock
        return BaostockClient()
    from tushare_client import TushareClient, token_from
    from tushare_day import CODE_CHANGES_PATH, load_code_changes
    return TushareClient(token_from(os.environ, args.token_file), load_code_changes(CODE_CHANGES_PATH),
                         log=stderr_log)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="export.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("backfill")
    b.add_argument("--start", required=True)
    b.add_argument("--end", required=True)
    c = sub.add_parser("capture")
    c.add_argument("--date", required=True)
    for parser in (b, c):
        parser.add_argument("--source", required=True, choices=("baostock", "tushare"))
        parser.add_argument("--store", required=True, type=Path)
        parser.add_argument("--token-file", type=Path, help="tushare token file (else TUSHARE_TOKEN)")
        parser.add_argument("--force", action="store_true")
    args = p.parse_args(argv)

    from tushare_client import TushareError

    try:
        with _client(args) as client:
            if args.cmd == "backfill":
                result = backfill(client, args.store, args.start, args.end, force=args.force, log=stderr_log)
            else:
                result = capture(client, args.store, args.date, now=datetime.now(timezone.utc), force=args.force,
                                 log=stderr_log)
    except (DayWriteError, RequestFailed, TushareError, ValueError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
