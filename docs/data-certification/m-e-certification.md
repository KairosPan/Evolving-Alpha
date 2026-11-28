# M/E forward-archive certification

Status: TEMPLATE. Nothing here is certified until the sign-off block at the end is filled in by the user.
Until then `AVAILABLE_TIERS` (`packages/playbooks/src/registry.ts`) stays `{"D"}`, and every playbook that declares tier `M`
or `E` stays at `research`: no signal, no slot. Adding `"M"` or `"E"` to `AVAILABLE_TIERS` is a code change made only after
the matching section below is signed. M and E are certified separately; signing one says nothing about the other.

## 1. Subject of certification

| Item | M (one-minute bars) | E (events) |
|---|---|---|
| Archive range | first day: ____ ; last day: ____ | first day: ____ ; last day: ____ |
| Source and version | `tencent-minute`, `mkline-m1/1` (`https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=<code>,m1,,320`) | not chosen yet (no E source is configured) |
| Capture tool revision | git commit: ____ | git commit: ____ |
| Universe | `--universe` (stock codes of the latest D1 day) or the list: ____ | n/a |
| Days captured / trading days in range | ____ / ____ | ____ / ____ |

Layout and contracts: `<store>/m1/bars/YYYY/YYYY-MM-DD.{csv,json}` (`contracts/m1-day-manifest.schema.json`) and
`<store>/e/events/YYYY/YYYY-MM-DD.{jsonl,json}` (`contracts/e-event.schema.json`, `contracts/e-day-manifest.schema.json`).
Both carry `availability_basis = LIVE_RECEIPT`: every archived day was received on or right after the day it describes,
never backfilled.

Claims to be certified:

- **M.** A bar labelled `HH:MM` on day D is usable from `D HH:MM` + 1 minute, Asia/Shanghai (`available_at_rule =
  label_plus_1min`). This holds whether the source labels a bar by its start or its end minute. The archive only received
  the day after 15:05 (`fetched_at`). Treating a bar as known at its minute is an assumption about the source, not an
  observation of ours. The certifier accepts or rejects it. If it is rejected, intraday use waits for a live intraday
  capture, which this branch does not have.
- **E.** A record is usable from its `availableAt`, the instant the source says the event became public.
  `themeSnapshotVersion` names the theme-member snapshot used to map the record to `codes`. The certifier must check how
  the chosen source sets both fields.

## 2. Evidence

1. First live capture of M, field order and units. The adapter's parser was written against a fixture authored from the
   documented response format (`packages/data/test/fixtures/tencent-m1-sh600519.json`), not against a recorded response.
   Compare one live day of 3 codes with an independent minute chart, and record any difference:
   - row element order `[time, open, close, high, low, volume]`: confirmed / differs: ____
   - prices in 元 with at most 2 decimals: ____
   - volume in 手 (100 股), including STAR Market (`sh688xxx`) and ChiNext codes: ____
   - minute labels (start or end of the minute; whether 09:30 and 13:00 appear; bars per full day): ____
2. Daily sum check: per code, the sum of the minute volumes against the D1 day volume of the same day (`npm run validate-store`
   store). Codes compared ____, within 1 % ____, larger differences explained: ____
3. Completeness: the `missing` lists in the day manifests, summarised (codes × days, reasons): ____
4. E source documentation: how `availableAt` is defined, whether records are ever edited or withdrawn after publication,
   and how theme membership is versioned: ____
5. Load check: every archived day loads (`loadM1Day` / `loadEventsDay` validate the schema, sha256, row count and the
   rule that nothing is available after `fetched_at`). Output pasted verbatim:

   ```text
   (paste output here)
   ```

## 3. Known limitations

- **No turnover per minute.** The Tencent minute endpoint gives no amount, so `amount` is archived empty. Turnover-based
  minute features cannot use this archive.
- **Same-day capture only.** The endpoint serves the latest ~320 bars, so day D can only be captured on D after 15:05.
  A missed day is lost for good. The archive does not backfill.
- **Partial days.** A code whose request failed after every retry appears in the day manifest's `missing` list. The day
  is still committed, and it is write-once, so the gap is permanent.
- **Same-minute volume baseline.** 同刻量能基线 is derived at read time, from earlier archived days only
  (`m1AsOf(...).sameMinuteVolumeBaseline`). It is not stored. In the first weeks after capture starts it averages
  over fewer days than asked for, and it reports how many it used.
- **No auction, queue or order book.** Those are tier T, which the first version forbids executing (design §16).
- **E partition.** A day's E file holds the records whose `availableAt` falls on that day (Asia/Shanghai). It is captured
  once, after the day ends, so a record the source publishes late under an earlier `availableAt` is not archived.

## 4. Sign-off (to be completed by the user only)

| Field | M | E |
|---|---|---|
| Signed by | | |
| Date | | |
| Conclusion (certified / not certified) | | |
| Claims accepted (section 1) | | |
