"""Real baostock client; imported only by real runs (it imports baostock, unit tests never do)."""
import importlib.metadata
import socket
import sys

import baostock as bs

from retry import REQUEST_TIMEOUT_SECONDS, call_with_retry

FIELDS = "date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST"
_KINDS = {"1": "STOCK", "2": "INDEX"}


def _rows(rs) -> list:
    if rs.error_code != "0":
        raise RuntimeError(f"baostock error {rs.error_code}: {rs.error_msg}")
    out = []
    while rs.next():
        out.append(rs.get_row_data())
    return out


class BaostockClient:
    source = "baostock"

    def __init__(self):
        self.source_version = importlib.metadata.version("baostock")
        self._login()

    def _login(self):
        socket.setdefaulttimeout(REQUEST_TIMEOUT_SECONDS)  # baostock opens its sockets at login; none has a timeout
        lg = bs.login()
        if lg.error_code != "0":
            raise RuntimeError(f"baostock login failed: {lg.error_code} {lg.error_msg}")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        bs.logout()

    def _retry(self, fn, what):
        return call_with_retry(fn, what=what, relogin=self._login, logout=bs.logout,
                               log=lambda m: print(m, file=sys.stderr, flush=True))

    def trade_dates(self, start, end):
        rows = self._retry(lambda: _rows(bs.query_trade_dates(start_date=start, end_date=end)),
                            f"trade_dates {start}..{end}")
        return [r[0] for r in rows if r[1] == "1"]

    def securities(self):
        rows = self._retry(lambda: _rows(bs.query_stock_basic()), "securities")
        return [{"code": r[0], "kind": _KINDS[r[4]], "list_date": r[2], "delist_date": r[3]}
                for r in rows if r[4] in _KINDS and r[2] != ""]

    def k_daily(self, code, start, end):
        def fetch():
            rs = bs.query_history_k_data_plus(code, FIELDS, start_date=start, end_date=end,
                                              frequency="d", adjustflag="3")
            return [dict(zip(FIELDS.split(","), r)) for r in _rows(rs)]
        return self._retry(fetch, f"{code} {start}..{end}")
