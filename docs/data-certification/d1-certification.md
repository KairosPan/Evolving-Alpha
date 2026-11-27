# D1 daily-data certification

Status: TEMPLATE. Nothing here is certified until the sign-off block at the end is filled in by the user.
The certified flag the engine reads lives in `d1/certification.json` inside the store; it is written only after the sign-off below.

## 1. Subject of certification

| Item | Value (fill in at certification time) |
|---|---|
| Historical range | first day: ____ ; last day: ____ (must cover `historyStart` 2018-01-02 .. the ruler's `historyEnd`) |
| Data source and version | baostock `0.9.4` (daily bars, unadjusted `adjustflag="3"`, fields `date,code,open,high,low,close,preclose,volume,amount,tradestatus,isST`); calendar via `query_trade_dates`; security list via `query_stock_basic` |
| Dataset hash | `datasetHash` printed by `validate-store`: ____ |
| Ingest tool revision | git commit: ____ |

Claim to be certified: **each day's data becomes available after that trading day's close.** Backfilled days carry
`availability_basis = BACKFILL`; days captured live carry `LIVE_RECEIPT`. A backfilled day is treated as available at the close of
that day for replay purposes, which is an assumption (the vendor may have published or corrected it later), not an observation.
The certifier accepts or rejects that assumption.

## 2. Evidence

1. Source spike record: `tools/ingest/SPIKE.md` (2026-11-27) showing that suspended days return a row, `isST` varies by date,
   `preclose` on an ex-dividend day is the exchange reference price, and delisted stocks are queryable up to `outDate`.
2. Store check output (`npm run validate-store -- --store <dir>`), pasted verbatim:

   ```text
   (paste output here)
   ```

3. Third-party cross-check report: `docs/data-certification/<date>-d1-crosscheck.md` (`npm run cross-check -- --store <dir> --sample 50 --days 60 --seed 1`).
   Summary: bars compared ____, exact matches ____, mismatches ____, failed requests ____.
   Explanation of every mismatch class: ____

## 3. Known limitations

- **Risk-warning flag.** `riskWarning` comes from baostock `isST`, which is the vendor's date-varying flag. It is not an exchange
  announcement record, and its exact effective day can differ from the exchange's by a day. Rows where the vendor gave no value are `null` (unknown).
- **Suspended days.** A suspended day is a row with `status = SUSPENDED`, volume 0 and prices filled with the last close. It is not an absent row.
- **Corporate actions.** Bars are unadjusted. There is no corporate-action table; an ex-dividend or split effect is inferred from `preclose`
  (the exchange reference price) differing from the previous close.
- **Volume and amount.** Daily volume and amount are an approximation of what could be traded at a price, not an execution record;
  they say nothing about intraday liquidity or the auction.
- **Coverage.** Stocks that never produced a row in the store cannot be detected by `findMissingRows`; the securities list is the only independent check of the universe.

## 4. Split parameters to freeze

`RULER_R0_DRAFT.split`, verbatim:

```json
{
  "historyStart": "2018-01-02",
  "historyEnd": "2026-11-27",
  "devFraction": 0.6,
  "valFraction": 0.25,
  "embargoTradingDays": 10,
  "sealedWeekSalt": "lunhui-r0",
  "sealedWeekShare": 0.25
}
```

`splitHash`: `ee3165ccf9a2246b8e60d46837a57825429cb78bb75f4782d6f85b72f4f396ae`

Freezing these values (and so the hash above) is part of certifying: after sign-off, changing any of them requires a new ruler and a new certification.
If `historyEnd` or any other value is edited before sign-off, recompute the hash and update it here.

## 5. Sign-off (to be completed by the user only)

| Field | Entry |
|---|---|
| Signed by | |
| Date | |
| Conclusion (certified / not certified) | |
