# D1 daily-data certification

Status: PREFILLED 2026-12-04 for the tushare store (sections 1–2 data filled by Claude from the store and run reports). NOT CERTIFIED: the spot check in 2.3 and the sign-off block at the end are for the user only.
The certified flag the engine reads lives in `d1/certification.json` inside the store; it is written only after the sign-off below.

## 1. Subject of certification

| Item | Value (fill in at certification time) |
|---|---|
| Historical range | first day: **2024-01-02** ; last day: **2026-12-03** (707 trading days; covers `historyStart` 2024-01-02 .. `historyEnd` 2026-11-27) |
| Data source and version | **tushare** (every day manifest's `source` = `tushare`). ~~**baostock** `0.9.4` (daily bars, unadjusted `adjustflag="3"`, fields `date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST`); calendar via `query_trade_dates`; security list via `query_stock_basic`~~ — **tushare** pro HTTP API, `source_version` `pro-http-api` (unadjusted `daily`, `suspend_d`, `stock_st`, `index_daily`); calendar via `trade_cal` (`SSE`); security list via `stock_basic` `L`/`D`/`P` plus `index_basic`, with code changes from `tools/ingest/tushare_code_changes.csv` |
| Dataset hash | `datasetHash` printed by `validate-store`: `99898f31d72419764900f7793ec5820e09ab3b4873e9b29a534dd010e08dbfc5` |
| Ingest tool revision | git commit: **`c1c5f74`** (branch `codex/e0-ruler-ledger`). Run 1 (2024-01-02..2025-06-09) ran on `1fec4a7` and stopped at 2025-06-10; `c1c5f74` only changes days with a same-day S and R record, which run 1 could not have written (it fails on them), so its 344 days are what `c1c5f74` produces. Run 2 (2025-06-10..2026-12-03) ran on `c1c5f74`. Later ingest change `6a79f29` touches only the run report, not data. |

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
   store: /Users/pan/Desktop/self-evolve/market-store-tushare
   dataset hash: 99898f31d72419764900f7793ec5820e09ab3b4873e9b29a534dd010e08dbfc5
   trading days with data: 707 (2024-01-02 .. 2026-12-03)
   total rows: 3646171
   availability_basis BACKFILL: 707 days
   missing rows: 0 across 0 days
   certified: no
   load time: 3.7 s
   peak resident memory: 765 MiB
   ```
   (run 2026-12-04 at `5c36b28`)

3. tushare only: run reports in `<store>/ingest-reports/` (one JSON per run). Totals over the certified range:
   Reports: `20261204T101900Z-backfill.json` (status failed at 2025-06-10, 344 days 2024-01-02..2025-06-09) and
   `20261204T105644Z-backfill.json` (status ok, 363 days 2025-06-10..2026-12-03, 344 earlier days skipped as present). Per-day counts
   cover all 707 days exactly once.
   rows **3,646,171**, traded **3,634,457**, suspended from `suspend_d` **8,763**, delisting-day rows **106**, inferred suspensions **17**,
   index rows **2,828** (4 indices × 707 days; the four categories above are stocks only and sum to 3,643,343),
   closes looked up by code **7** (all on 2024-01-02, the first day: sh600290 sh603958 sh688337 sz000046 sz000657 sz000801 sz002776),
   duplicated rows dropped for code changes **268** (all three code changes checked identical before dropping).
   Inferred suspensions (no `daily` row and no `suspend_d` record):
   sh603897 2025-11-04; sh688766 2025-11-26 .. 2025-12-05 (8 days); sh603056 2026-01-12; sh605028 2026-01-13;
   sh688005 2026-01-15, 2026-01-16; sh603616 2026-01-22; sh603159 2026-06-16; sz002731 2026-07-06; sh601238 2026-09-15.
   Spot check of inferred suspensions (which codes and dates were checked, against what): ____ *(user)*
4. Third-party cross-check report: `docs/data-certification/<date>-d1-crosscheck.md` (`npm run cross-check -- --store <dir> --sample 50 --days 60 --seed 1`).
   Report: `docs/data-certification/2026-12-04-d1-crosscheck.md` (window 2026-09-03..2026-12-03, 50 of 3194 main-board stocks, seed 1,
   exact cent comparison of open/high/low/close against Tencent unadjusted day bars).
   Summary: bars compared **2987**, exact matches **2987**, mismatches **0**, failed requests **0**.
   Explanation of every mismatch class: none (no mismatches).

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
