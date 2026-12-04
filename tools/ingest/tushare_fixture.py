"""In-memory fake of TushareClient for offline tests (same methods, tushare-shaped rows, D1 codes/ISO dates)."""
from decimal import Decimal

from tushare_day import apply_code_changes, code_to_ts


def bar(ts_code, close="10.00", pre_close="10.00", vol="1000", amount="1000"):
    """A plausible traded `daily` row; open/high/low bracket the close."""
    c = Decimal(close)
    return {"ts_code": ts_code, "open": c, "high": c + Decimal("0.10"), "low": c - Decimal("0.10"), "close": c,
            "pre_close": Decimal(pre_close), "vol": Decimal(vol), "amount": Decimal(amount)}


def index_bar(close="3300.0000"):
    c = Decimal(close)
    return {"open": c, "high": c + 10, "low": c - 10, "close": c, "pre_close": c,
            "vol": Decimal("300000000.0"), "amount": Decimal("400000000.0")}


class FakeTushare:
    source = "tushare"
    source_version = "pro-http-api"

    def __init__(self, *, calendar, secs, bars, suspensions=None, risk=None, index=None, history=None,
                 changes=()):
        """calendar: ISO trading days. secs: raw security list (before code changes). bars: {date: [daily rows]}.
        suspensions: {date: [suspend_d rows]}. risk: {date: set of D1 codes}. index: {D1 code: {date: row}}.
        history: {D1 code: close text} answered by last_close_before."""
        self.calendar = sorted(calendar)
        self.raw_secs = [dict(s) for s in secs]
        self.bars = bars
        self.susp = suspensions or {}
        self.risk = risk or {}
        self.index = index or {}
        self.history = history or {}
        self.changes = list(changes)
        self.calls = []  # (method, args)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def trade_dates(self, start, end):
        return [d for d in self.calendar if start <= d <= end]

    def securities(self):
        return apply_code_changes(self.raw_secs, self.changes)

    def daily(self, date):
        self.calls.append(("daily", date))
        return [dict(r) for r in self.bars.get(date, [])]

    def suspensions(self, date):
        self.calls.append(("suspensions", date))
        return [dict(r) for r in self.susp.get(date, [])]

    def risk_codes(self, date):
        self.calls.append(("risk_codes", date))
        return set(self.risk.get(date, set()))

    def index_daily(self, code, start, end):
        self.calls.append(("index_daily", code, start, end))
        return {d: dict(r) for d, r in self.index.get(code, {}).items() if start <= d <= end}

    def last_close_before(self, code, date):
        self.calls.append(("last_close_before", code, date))
        return self.history.get(code)

    def count(self, method):
        return sum(1 for c in self.calls if c[0] == method)


def ts(code: str) -> str:
    return code_to_ts(code)
