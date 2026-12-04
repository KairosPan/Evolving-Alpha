# D1 daily-data certification

Status: TEMPLATE. Nothing here is certified until the sign-off block at the end is filled in by the user.
The certified flag the engine reads lives in `d1/certification.json` inside the store; it is written only after the sign-off below.

## 1. Subject of certification

| Item | Value (fill in at certification time) |
|---|---|
| Historical range | first day: ____ ; last day: ____ (must cover `historyStart` 2024-01-02 .. the ruler's `historyEnd`) |
| Data source and version | one of (strike the other; every day manifest's `source` must match): **baostock** `0.9.4` (daily bars, unadjusted `adjustflag="3"`, fields `date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST`); calendar via `query_trade_dates`; security list via `query_stock_basic` — **or** **tushare** pro HTTP API, `source_version` `pro-http-api` (unadjusted `daily`, `suspend_d`, `stock_st`, `index_daily`); calendar via `trade_cal` (`SSE`); security list via `stock_basic` `L`/`D`/`P` plus `index_basic`, with code changes from `tools/ingest/tushare_code_changes.csv` |
| Dataset hash | `datasetHash` printed by `validate-store`: ____ |
| Ingest tool revision | git commit: ____ |

Claim to be certified: **each day's data becomes available after that trading day's close.** Backfilled days carry
`availability_basis = BACKFILL`; days captured live carry `LIVE_RECEIPT`. A backfilled day is treated as available at the close of
that day for replay purposes, which is an assumption (the vendor may have published or corrected it later), not an observation.
The certifier accepts or rejects that assumption.

## 2. Evidence

1. Source spike record. baostock: `tools/ingest/SPIKE.md` (2026-11-27) showing that suspended days return a row, `isST` varies by date,
   `preclose` on an ex-dividend day is the exchange reference price, and delisted stocks are queryable up to `outDate`.
   tushare: `tools/ingest/SPIKE-tushare.md` (2026-12-04) showing the units, that suspended days have no `daily` row (and long
   suspensions are missing from `suspend_d`), that `stock_st` varies by date, the ex-dividend `pre_close`, and the three code changes
   since 2018 with their identical duplicated history.
2. Store check output (`npm run validate-store -- --store <dir>`), pasted verbatim:

   ```text
   (paste output here)
   ```

3. tushare only: run reports in `<store>/ingest-reports/` (one JSON per run). Totals over the certified range:
   rows ____, traded ____, suspended from `suspend_d` ____, delisting-day rows ____, inferred suspensions ____,
   closes looked up by code ____, duplicated rows dropped for code changes ____.
   Spot check of inferred suspensions (which codes and dates were checked, against what): ____
4. Third-party cross-check report: `docs/data-certification/<date>-d1-crosscheck.md` (`npm run cross-check -- --store <dir> --sample 50 --days 60 --seed 1`).
   Summary: bars compared ____, exact matches ____, mismatches ____, failed requests ____.
   Explanation of every mismatch class: ____

## 3. Known limitations

- **Risk-warning flag.** `riskWarning` comes from the vendor's date-varying flag: baostock `isST`, or for tushare membership of that
  day's `stock_st` list (indices are left empty). It is not an exchange
  announcement record, and its exact effective day can differ from the exchange's by a day. Rows where the vendor gave no value are `null` (unknown).
- **Suspended days.** A suspended day is a row with `status = SUSPENDED`, volume 0 and prices filled with the last close. It is not an absent row.
- **tushare: inferred suspensions.** tushare has no row for a suspended day. A stock listed on a day (`list_date` ≤ day ≤ `delist_date`)
  with no `daily` row is written as suspended, whether or not `suspend_d` records it. Rows with no vendor suspension record at all
  (long suspensions, 暂停上市 periods) are "inferred" and listed in the run reports.
- **tushare: code changes.** Three stocks changed code since 2018 (000022→001872, 000043→001914, 300114→302132). The old code is
  listed until the change day and the new code from it, so the new code counts as a new listing for its first 5 trading days and
  feature windows restart at the change. tushare's duplicated pre-change history under the new code is checked identical and dropped.
- **tushare: amount precision.** tushare reports turnover in thousands of yuan to 0.01, i.e. to the yuan: the last two fen digits
  of `amount` are always 0.
- **Corporate actions.** Bars are unadjusted. There is no corporate-action table; an ex-dividend or split effect is inferred from `preclose`
  (the exchange reference price) differing from the previous close.
- **Volume and amount.** Daily volume and amount are an approximation of what could be traded at a price, not an execution record;
  they say nothing about intraday liquidity or the auction.
- **Coverage.** Stocks that never produced a row in the store cannot be detected by `findMissingRows`; the securities list is the only independent check of the universe.

## 4. Split parameters to freeze

`RULER_R0_DRAFT.split`, verbatim:

```json
{
  "historyStart": "2024-01-02",
  "historyEnd": "2026-11-27",
  "devFraction": 0.6,
  "valFraction": 0.25,
  "embargoTradingDays": 10,
  "sealedWeekSalt": "lunhui-r0",
  "sealedWeekShare": 0.25
}
```

`splitHash`: `d8c6e40134c3700ffc926d0a8e2aea777fcf353dd300e197f3af74f0e838627e`

Freezing these values (and so the hash above) is part of certifying: after sign-off, changing any of them requires a new ruler and a new certification.
If `historyEnd` or any other value is edited before sign-off, recompute the hash and update it here.

## 5. Sign-off (to be completed by the user only)

| Field | Entry |
|---|---|
| Signed by | |
| Date | |
| Conclusion (certified / not certified) | |
