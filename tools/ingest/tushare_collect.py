"""Day-by-day collection for tushare: fetches each trading day, keeps every code's last close in memory across the
whole run, and merges the day with `tushare_day.merge_day`. Returns the same shapes as `export._collect`."""
from datetime import date as Date, timedelta
from pathlib import Path

from d1_format import BARS_HEADER, day_paths, price_to_cents
from tushare_day import merge_day, suspended_codes

LOOKBACK_DAYS = 30  # longer than any exchange holiday gap (same as export.LOOKBACK_DAYS)
PROGRESS_EVERY = 20  # days


def read_closes(store: Path, date: str) -> dict:
    """code -> close (cents) from a stored day CSV; {} if the day has no file."""
    path = day_paths(store, date)[0]
    if not path.exists():
        return {}
    lines = path.read_text(encoding="utf-8").split("\n")
    if lines[0] != BARS_HEADER:
        raise ValueError(f"{path}: unexpected header")
    out = {}
    for line in lines[1:]:
        if line:
            cells = line.split(",")
            out[cells[0]] = int(cells[4])
    return out


class DayCollector:
    def __init__(self, client, store: Path, secs: list, *, log=None):
        self.client = client
        self.store = store
        self.secs = secs
        self.changes = list(getattr(client, "changes", []))
        self.log = log
        self.last_close = {}
        self._seeded = False
        self._fetched = 0
        self.report = {"days": {}, "inferred": [], "lookups": [], "dropped": []}

    def _seed(self, first: str) -> None:
        lo = (Date.fromisoformat(first) - timedelta(days=LOOKBACK_DAYS)).isoformat()
        earlier = [d for d in self.client.trade_dates(lo, first) if d < first]
        if earlier:
            self.last_close.update(read_closes(self.store, max(earlier)))
        self._seeded = True

    def _index_rows(self, chunk: list) -> dict:
        """{date: {index code: row}} for the chunk, one index_daily call per index listed by the chunk's end."""
        out = {d: {} for d in chunk}
        for sec in self.secs:
            if sec["kind"] != "INDEX" or sec["list_date"] > chunk[-1]:
                continue
            for day, row in self.client.index_daily(sec["code"], chunk[0], chunk[-1]).items():
                if day in out:
                    out[day][sec["code"]] = row
        return out

    def collect(self, chunk: list, todo: set) -> tuple:
        if not self._seeded:
            self._seed(chunk[0])
        by_date = {d: [] for d in chunk}
        errors = {}
        index = self._index_rows(chunk) if todo & set(chunk) else {}
        for day in chunk:
            if day not in todo:
                self.last_close.update(read_closes(self.store, day))
                continue
            daily = self.client.daily(day)
            suspensions = self.client.suspensions(day)
            risk = self.client.risk_codes(day)
            for code in suspended_codes(day, self.secs, daily):
                if code in self.last_close:
                    continue
                close = self.client.last_close_before(code, day)
                if close is not None:
                    self.last_close[code] = price_to_cents(close)
                    self.report["lookups"].append([day, code])
            try:
                rows, counts = merge_day(day, secs=self.secs, daily=daily, suspensions=suspensions, risk=risk,
                                         index_rows=index[day], changes=self.changes, last_close=self.last_close)
            except ValueError as e:
                errors[day] = str(e)
                break  # later days of the chunk would not be written anyway
            by_date[day] = rows
            for r in rows:
                self.last_close[r["code"]] = r["close"]
            self.report["days"][day] = {"rows": counts["rows"], "traded": counts["traded"],
                                        "suspend_d": counts["suspend_d"], "delist_day": counts["delist_day"],
                                        "inferred": len(counts["inferred"])}
            self.report["inferred"].extend([day, c] for c in counts["inferred"])
            self.report["dropped"].extend([day, c] for c in counts["dropped"])
            self._fetched += 1
            if self.log and self._fetched % PROGRESS_EVERY == 0:
                self.log(f"fetched {self._fetched} days, last {day}: {counts['rows']} rows, "
                         f"{len(counts['inferred'])} inferred suspensions")
        return by_date, errors
