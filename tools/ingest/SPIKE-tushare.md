# tushare pro spike (D1 backfill source, decision 3)

Run on 2026-12-04 against `https://api.tushare.pro` (plain HTTP JSON API, no SDK), account at the 3000-point tier
(bought 2026-12-04; 200 calls/min, 100 000 calls/day per interface). Token from the `TUSHARE_TOKEN` env var or, with the
owner's permission, `~/tk.csv`; it is never printed or stored in the repo. Scripts: see "Reproducing" at the end.

Gate result: PASS, with three tushare-specific gaps that the client must handle (findings 5–7).

## Interfaces and points (from the official docs, 2026-12-04)

| Data | Interface | Min. points | Notes |
|---|---|---|---|
| Calendar | `trade_cal` (exchange `SSE`) | — | `is_open` per calendar day |
| Securities | `stock_basic` (`list_status` L / D / P) | 2000 | `list_date`, `delist_date`; includes BSE (out of scope) |
| Unadjusted daily | `daily` (by `trade_date`, whole market) | 120 | ≤ 6000 rows per call; **no row on suspended days**; `vol` in 手, `amount` in 千元 |
| Suspensions | `suspend_d` (by `trade_date`) | 2000 | `S` per suspended day, `R` on the resumption day, `suspend_timing` for intraday halts |
| Risk warning | `stock_st` (by `trade_date`) | 3000 | daily list of ST / *ST names, from 2000-01-01 |
| Index daily | `index_daily` (by `ts_code`) | 2000 | ≤ 8000 rows per call; the 2018-01-02..2026-11-27 range is 2160 rows, one call per index |
| Index list dates | `index_basic` | 2000 | `list_date` |
| Limit prices (cross-check only) | `stk_limit` | 2000 | 5478 rows on 2025-03-03, under the 5800-row cap |
| Daily stock-list snapshot | `bak_basic` | > 3000 | **denied** at our tier (error 40203); not used |

## Samples and findings (same four items as `SPIKE.md`, then tushare-only items)

1. **Calendar.** `trade_cal` 2025-12-24..2026-01-06 gives 12-31 open, 2026-01-01..01-04 closed, 01-05 open. There are
   2160 open days from 2018-01-02 to 2026-11-27.
2. **Units.** `daily` 600000.SH 2025-03-03: `vol 430108.99` (手) and `amount 436849.85` (千元), i.e. 43 010 899 shares and
   436 849 850 yuan; baostock had 43010899 and 436849849.85. Volume converts exactly (×100). Amount is rounded to the
   yuan (×1000), so fen = `amount × 100000` and the last two fen digits are zero; this is coarser than baostock (0.01 yuan),
   which is harmless (the cross-check compares open/high/low/close only). On 2025-03-03 all 5117 in-scope rows had prices
   with at most 2 decimals, `vol × 100` whole and `amount × 10⁵` whole; none had nulls or zero volume.
   Indices: `index_daily` 000001.SH 2025-03-03 close `3316.9253`, `vol 502417862.0` (手), `amount 643980682.9818` (千元)
   = baostock's 3316.9253 / 50241786200 shares / 643980682981.80 yuan. Index prices keep 4 decimals (rounded to cents
   as before).
3. **Ex-dividend preclose.** `daily` 600000.SH 2025-07-16 `pre_close 13.52` after a 13.93 close (10派4.1元): the exchange
   reference price, as with baostock.
4. **Risk warning varies by date.** `stock_st` lists 600079.SH from 2025-12-16 (not on 12-15), the same day baostock's
   `isST` turned on; `namechange` agrees (ST人福 from 2025-12-16, announced 12-13). 176 names on 2025-12-16, 73 on
   2018-01-02, all `type ST` / `风险警示板`. Delisting stocks drop out of the list on their `delist_date`
   (600070.SH listed through 2025-04-29, delist 2025-04-30), as baostock's flag did.
5. **Suspended days have no `daily` row** (unlike baostock). 600058.SH has no row on 2025-12-30 / 12-31 and
   `suspend_d` has `S` rows for both (and through 2026-01-14, `R` on 01-15, the day trading resumed). No in-scope code was
   both in `daily` and `S` without `suspend_timing` on any sampled day. Intraday halts (`suspend_timing` set, 2 on
   2020-03-12) do have a `daily` row: they traded.
6. **Long suspensions are missing from `suspend_d`.** Per-day reconciliation of "alive in `stock_basic`" against
   `daily ∪ suspend_d(S)`:

   | day | alive | daily | suspended | missing | extra |
   |---|---|---|---|---|---|
   | 2018-01-02 | 3467 | 3252 | 212 | 5 | 2 |
   | 2020-03-12 | 3801 | 3778 | 18 | 6 | 1 |
   | 2025-03-03 | 5132 | 5117 | 15 | 0 | 0 |
   | 2025-04-30 | 5150 | 5097 | 49 | 4 | 0 |
   | 2025-12-30 | 5182 | 5170 | 12 | 0 | 0 |

   "Missing" codes are of two kinds. (a) Stocks under a suspension that started long before and is not in `suspend_d`:
   000629.SZ and 000950.SZ (last traded 2017-04-19 / 04-25, resumed 2018-08-24 / 08-28; `suspend_d` stops after a few
   days in 2017), and stocks in 暂停上市 before delisting (600432.SH, 600806.SH, 000511.SZ in 2018; 000939.SZ,
   300104.SZ … in 2020). (b) The delisting day itself: 600070.SH, 600811.SH, 000040.SZ, 300117.SZ on 2025-04-30 have
   neither a `daily` row nor an `S` row on their `delist_date`. baostock returned a suspended row for these days, and the
   Node validator expects a row on the delisting day.
7. **Code changes: the new code carries the old code's history, and the old code is missing from `stock_basic`.**
   000043.SZ became 001914.SZ (招商积余) on 2019-12-16 and 300114.SZ became 302132.SZ (中航成飞) on 2025-02-17. `daily`
   returns rows for both codes before the change, with identical values (e.g. 2019-11-01 both 19.80 → 19.49); the old
   code is in no `stock_basic` list (it shows up as "extra" in the table above) and the new code's `list_date` is the
   original listing (1994-09-28, 2010-08-27). Taken as-is, the same stock would be in the universe twice before the change,
   double-counting it in market-breadth features. baostock's security list for comparison: sz000043 1994-09-28 out
   2019-12-16, sz001914 1994-09-28; sz300114 out 2025-02-17, sz302132 2010-08-27. The full list of changes in range is in
   "Code changes in range" below.
8. **Delisted stocks are queryable.** `stock_basic` `D` has 339 in-scope rows (54 delisted since 2025-01-01, e.g.
   600070.SH 2025-04-30, 600083.SH 2025-03-05, matching baostock's `outDate`); their `daily` history runs to the last
   traded day, followed by `S` rows. `P` (暂停上市) is empty today.
9. **New listings.** The first `daily` row is on `list_date`, with `pre_close` = the IPO price (603049.SH 2025-06-05
   46.50 → 49.68).
10. **Indices.** `index_basic` list dates equal baostock's (1991-07-15, 1995-01-23, 2010-06-01, 2005-04-08).
11. **Limit prices** (`stk_limit`, for cross-checking the rule-computed limits): 600079.SH on 2025-12-16, its first ST day,
    19.06 / 17.24 (±5% of 18.15); 300750.SZ 462.60 / 308.40 (±20%).

## Code changes in range

Pre-scan: `daily` by `trade_date` for all 2160 open days from 2018-01-02 to 2026-12-03 (codes only), 5472 in-scope
codes seen. Exactly three are in no `stock_basic` list, and each has a twin with identical
open/high/low/close/pre_close/vol/amount on its last day:

| old code | last traded | new code | first traded under new code | baostock: old code out | identical overlap (old code's rows) |
|---|---|---|---|---|---|
| 000022.SZ 深赤湾A | 2018-12-20 | 001872.SZ 招商港口 | 2018-12-26 | 2018-12-26 | 567 of 567, 2016-01-04..2018-12-20 |
| 000043.SZ 中航善达 | 2019-12-13 | 001914.SZ 招商积余 | 2019-12-16 | 2019-12-16 | 464 of 464, 2018-01-02..2019-12-13 |
| 300114.SZ 中航电测 | 2025-02-14 | 302132.SZ 中航成飞 | 2025-02-17 | 2025-02-17 | 1715 of 1715, 2018-01-02..2025-02-14 |

In each pair the new code has no row the old code lacks before the change.

The change date is the first day the new code trades after the old code's last row, which is the day baostock gives as
the old code's `outDate` in all three cases. 000022.SZ had no row from 2018-12-21 to 12-25 under either code, and none
from 2018-01-02 to 2018-07-09 (a suspension absent from `suspend_d`, like finding 6). baostock's own security list
overlaps the same way (sz001872 listed 1993-05-05 alongside sz000022 until 2018-12-26), so a baostock store would have
had the double coverage too. Every `stock_basic` code alive in the range appears in `daily` at least once.

A second scan for identical-row twins among all in-scope codes, on every delisted stock's last traded day and every
20th trading day, checks for code changes whose old code is still listed (in `stock_basic` `D`), which the first scan
cannot see. It covered 275 days (the last traded day of each of the 244 in-scope stocks delisted in the range, plus
every 20th trading day) and found 260 twin groups, all of them the three pairs above. No other code change was found.
The client's identical-row guard runs on every day of the backfill, so a missed change fails loudly instead of
double-counting.

## Consequences for the client

- Fetch by trading day (`daily`, `suspend_d`, `stock_st`: 3 calls a day, ~6500 for the full range, about 35 minutes at
  the tier's 200/min) plus one `index_daily` call per index per run, `stock_basic` ×2 and `trade_cal` once.
- A stock alive on a day (`list_date ≤ day ≤ delist_date`) with no `daily` row is written as suspended (prices = last
  close, volume 0), whether or not `suspend_d` has it (findings 5–6). The run reports how many such rows came from
  `suspend_d`, from the delisting day, and from neither, as evidence for certification.
- A suspended row needs the last close before the run's first day for stocks suspended across that boundary: taken from
  the store's previous day if present, else one `daily` call by `ts_code` ending the day before.
- Code changes (finding 7) need the old code in the security list and the new code's duplicated pre-change rows dropped.
- Volume ×100 (手 → shares); amount ×100000 (千元 → fen); prices must be whole cents for stocks.

## Reproducing

The spike scripts are throwaway and not in the repo: a 20-line HTTP helper (`POST {"api_name", "token", "params",
"fields"}`, JSON decoded with `parse_float=Decimal`) and the calls listed above. Every number in this file comes from
those calls on 2026-12-04.

## Smoke run (client)

2026-12-04, final client code (commit after `a93e4af`), real API, two throwaway stores outside the repo:

```bash
python3 tools/ingest/export.py backfill --source tushare --token-file ~/tk.csv --store <scratch>/smoke-2018 --start 2018-12-19 --end 2018-12-27
python3 tools/ingest/export.py backfill --source tushare --token-file ~/tk.csv --store <scratch>/smoke-2025 --start 2025-04-28 --end 2025-05-06
npm run validate-store -- --store <scratch>/smoke-2018   # and smoke-2025
```

- `validate-store`: 2018 store 7 days, 24 995 rows; 2025 store 4 days, 20 612 rows; both `missing rows: 0 across 0 days`.
- 2018 report: `sz001872`'s duplicated rows dropped on 12-19 and 12-20; `sz000022` inferred suspended on 12-21, 12-24 and
  12-25 and a delisting-day row on 12-26 at its last close 16.46; `sz001872` traded from 12-26 with `preclose` 16.46.
  23 closes looked up by code for stocks already suspended on the first day.
- 2025 report: 2025-04-30 has 4 delisting-day rows (`sh600070`, `sh600811`, `sz000040`, `sz300117`, each at its last close)
  and no inferred suspensions in the window.
- Spot check 2025-04-28: `sh600000` / `sz000001` / `sz300750` close 1074 / 1100 / 23485 cents, volume and amount equal to
  tushare's `daily` (10.74 / 11.0 / 234.85, `vol` ×100, `amount` ×10⁵).
- The first live attempt failed on `T600018.SH` (上港集箱, delisted 2006) in `stock_basic` `D`, a code outside the
  `NNNNNN.XX` pattern; the client now skips delisted securities with such codes and logs them.

## Full backfill finding (2024-01-02..)

`suspend_d` can carry both an `S` and an `R` row for one code on one day when the stock resumes that day: 603003.SH
(龙宇股份, renamed 退市龙宇 on 2025-06-10) had `S` from 2025-06-03, then `R` and `S` on 2025-06-10, and a real `daily`
row that day (3.84 → 2.49, its first day in the delisting arrangement period). The client treats an all-day `S` as a
suspension only when the same day has no `R` for that code.
