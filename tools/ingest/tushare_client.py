"""tushare pro HTTP client (standard library only). Imported by real tushare runs and by its offline tests.

Every request is a POST of {"api_name", "token", "params", "fields"} to API_URL. The token travels only in the
request body: it never appears in a URL, a log line, an exception message or a report.
"""
import json
import re
import time
import urllib.request
from datetime import date as Date, timedelta
from decimal import Decimal
from pathlib import Path

from d1_format import INDEX_CODES
from retry import REQUEST_TIMEOUT_SECONDS, call_with_retry
from tushare_day import apply_code_changes, code_to_ts, compact, iso, ts_to_code

API_URL = "https://api.tushare.pro"
MAX_CALLS_PER_MINUTE = 180  # the 3000-point tier allows 200 a minute per interface; stay under it overall
TUSHARE_BACKOFF_SECONDS = (5, 20, 60)  # rate-limit errors clear within a minute
SOURCE_VERSION = "pro-http-api"
DAILY_PAGE_LIMIT = 5000  # under the documented 6000-row cap; a full page always triggers a next-page request
_STANDARD_TS = re.compile(r"^\d{6}\.(SH|SZ|BJ)$")


class TushareError(RuntimeError):
    """A response with a non-zero code, or a malformed page."""


def read_token(path: Path) -> str:
    """Reads a token file: either the bare token, or a one-column CSV with a `token` header (BOM, CRLF and
    surrounding spaces are ignored)."""
    lines = [ln.strip() for ln in path.read_text(encoding="utf-8-sig").splitlines() if ln.strip()]
    if lines and lines[0].lower() == "token":
        lines = lines[1:]
    if not lines:
        raise ValueError(f"token file {path} holds no token")
    return lines[0]


def token_from(env, token_file) -> str:
    value = (env.get("TUSHARE_TOKEN") or "").strip()
    if value:
        return value
    if token_file is not None:
        return read_token(Path(token_file).expanduser())
    raise ValueError("no tushare token: set TUSHARE_TOKEN or pass --token-file")


def _iso_or_empty(value) -> str:
    return iso(str(value)) if value else ""


class TushareClient:
    source = "tushare"
    source_version = SOURCE_VERSION

    def __init__(self, token, changes, *, urlopen=urllib.request.urlopen, sleep=time.sleep,
                 monotonic=time.monotonic, log=None):
        self._token = token
        self.changes = list(changes)
        self._urlopen = urlopen
        self._sleep = sleep
        self._monotonic = monotonic
        self._log = log
        self._last_request = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def __repr__(self):  # never show the token
        return "TushareClient()"

    def _space(self):
        gap = 60 / MAX_CALLS_PER_MINUTE
        if self._last_request is not None:
            wait = self._last_request + gap - self._monotonic()
            if wait > 0:
                self._sleep(wait)
        self._last_request = self._monotonic()

    def _page(self, api_name, fields, params):
        self._space()
        body = json.dumps({"api_name": api_name, "token": self._token, "params": params,
                           "fields": fields}).encode("utf-8")
        req = urllib.request.Request(API_URL, data=body, headers={"Content-Type": "application/json"})
        with self._urlopen(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
            res = json.loads(resp.read().decode("utf-8"), parse_float=Decimal)
        if res.get("code") != 0:
            raise TushareError(f"{api_name}: code {res.get('code')}: {res.get('msg')}")
        data = res["data"]
        rows = [dict(zip(data["fields"], item)) for item in data["items"]]
        if data.get("has_more") and not rows:
            raise TushareError(f"{api_name}: empty page with has_more")
        return rows, bool(data.get("has_more"))

    def query(self, api_name, fields="", page_limit=None, **params) -> list:
        """All rows. Pages by `offset`; with `page_limit`, also asks for pages of that size and keeps paging while a
        page comes back full, so a page silently cut at the server's cap is not taken as the end."""
        out, previous = [], None
        base = dict(params, limit=page_limit) if page_limit else dict(params)
        while True:
            page_params = dict(base, offset=len(out)) if out else dict(base)
            rows, more = call_with_retry(lambda: self._page(api_name, fields, page_params),
                                         what=f"{api_name} {page_params}", relogin=lambda: None,
                                         logout=lambda: None, sleep=self._sleep, delays=TUSHARE_BACKOFF_SECONDS,
                                         log=self._log)
            if previous is not None and rows == previous:
                raise TushareError(f"{api_name}: page at offset {len(out)} did not advance")
            previous = rows
            out.extend(rows)
            if not (more or (page_limit and len(rows) == page_limit)):
                return out

    def trade_dates(self, start, end) -> list:
        rows = self.query("trade_cal", "cal_date", exchange="SSE", start_date=compact(start), end_date=compact(end),
                          is_open="1")
        return sorted(iso(r["cal_date"]) for r in rows)

    def securities(self) -> list:
        secs = []
        for status in ("L", "D", "P"):
            for r in self.query("stock_basic", "ts_code,list_date,delist_date", list_status=status):
                if not r.get("list_date"):
                    continue
                if not _STANDARD_TS.match(r["ts_code"]):
                    # e.g. T600018.SH (delisted 2006); a day whose `daily` carries such a code still fails in merge_day
                    if not r.get("delist_date"):
                        raise ValueError(f"listed security with an unsupported code: {r['ts_code']}")
                    if self._log:
                        self._log(f"skipping delisted security with an unsupported code: {r['ts_code']} "
                                  f"(delisted {r['delist_date']})")
                    continue
                secs.append({"code": ts_to_code(r["ts_code"]), "kind": "STOCK", "list_date": iso(r["list_date"]),
                             "delist_date": _iso_or_empty(r.get("delist_date"))})
        for code in INDEX_CODES:
            for r in self.query("index_basic", "ts_code,list_date", ts_code=code_to_ts(code)):
                secs.append({"code": ts_to_code(r["ts_code"]), "kind": "INDEX", "list_date": iso(r["list_date"]),
                             "delist_date": ""})
        return apply_code_changes(secs, self.changes)

    def daily(self, date) -> list:
        return self.query("daily", "ts_code,open,high,low,close,pre_close,vol,amount", page_limit=DAILY_PAGE_LIMIT,
                          trade_date=compact(date))

    def suspensions(self, date) -> list:
        return self.query("suspend_d", "ts_code,suspend_type,suspend_timing", trade_date=compact(date))

    def risk_codes(self, date) -> set:
        return {ts_to_code(r["ts_code"]) for r in self.query("stock_st", "ts_code", trade_date=compact(date))}

    def index_daily(self, code, start, end) -> dict:
        rows = self.query("index_daily", "trade_date,open,high,low,close,pre_close,vol,amount",
                          ts_code=code_to_ts(code), start_date=compact(start), end_date=compact(end))
        return {iso(r["trade_date"]): r for r in rows}

    def last_close_before(self, code, date):
        day_before = compact((Date.fromisoformat(date) - timedelta(days=1)).isoformat())
        rows = self.query("daily", "trade_date,close", ts_code=code_to_ts(code), end_date=day_before)
        rows = [r for r in rows if r["trade_date"] < compact(date)]
        if not rows:
            return None
        return str(max(rows, key=lambda r: r["trade_date"])["close"])
