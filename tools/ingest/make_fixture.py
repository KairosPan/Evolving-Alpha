"""Synthetic baostock-shaped data for tests, and `make_fixture.py <dir>` to write a small store from it."""
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_CALENDAR = ["2026-02-12", "2026-02-13", "2026-02-24"]
DEFAULT_SUSPENDED = {("sz.000020", "2026-02-13")}

_SECURITIES = [
    {"code": "sh.000001", "kind": "INDEX", "list_date": "1991-07-15", "delist_date": ""},
    {"code": "sh.600010", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},
    {"code": "sz.000020", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},
    {"code": "sh.600030", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},
    {"code": "bj.430047", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},  # out of scope
    {"code": "sh.900901", "kind": "STOCK", "list_date": "2000-01-01", "delist_date": ""},  # B share, out of scope
]

_TRADED = {
    "sh.600010": ("10.0000", "10.2000", "9.9000", "10.0300", "10.0000", "1000000", "10030000.5000", "0"),
    "sz.000020": ("15.0000", "15.5000", "14.9000", "15.3000", "15.0000", "2000000", "30600000.0000", "0"),
    "sh.600030": ("5.0000", "5.2000", "4.9500", "5.1000", "5.0000", "3000000", "15300000.0000", "1"),
    "sh.000001": ("3245.1250", "3300.0000", "3200.0000", "3250.0000", "3240.0000", "50241786200",
                  "643980682981.8000", ""),
}


class FakeClient:
    source = "baostock"
    source_version = "0.9.4"

    def __init__(self, calendar=None, overrides=None, suspended=None):
        self.calendar = list(calendar or DEFAULT_CALENDAR)
        self.overrides = overrides or {}  # {(code, date): {field: raw text}}
        self.suspended = DEFAULT_SUSPENDED if suspended is None else suspended

    def trade_dates(self, start, end):
        return [d for d in self.calendar if start <= d <= end]

    def securities(self):
        return [dict(s) for s in _SECURITIES]

    def k_daily(self, code, start, end):
        assert code in _TRADED, f"out-of-scope code requested: {code}"
        o, h, l, c, pc, v, a, st = _TRADED[code]
        out = []
        for date in self.trade_dates(start, end):
            if (code, date) in self.suspended:
                row = dict(open="", high="", low="", close="", preclose="", volume="", amount="", tradestatus="0", isST=st)
            else:
                row = dict(open=o, high=h, low=l, close=c, preclose=pc, volume=v, amount=a, tradestatus="1", isST=st)
            row.update(self.overrides.get((code, date), {}))
            out.append({"date": date, "code": code, **row})
        return out


FIXED_NOW = datetime(2026, 2, 25, 0, 0, 0, tzinfo=timezone.utc)

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from export import backfill

    backfill(FakeClient(), Path(sys.argv[1]), "2026-02-12", "2026-02-24", now=FIXED_NOW)
