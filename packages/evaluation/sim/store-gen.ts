import type { Code, DailyBar, IsoDate, Security } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import { storeFromBars } from "#data/store.ts";
import { limitPct, limitPrices } from "#data/rules.ts";
import { mulberry32 } from "#evaluation/prng.ts";
import { normalDraw } from "#evaluation/synth.ts";

export interface SynthStoreConfig {
  days: number; startDate: IsoDate; stocks: number; dailySd: number; limitUpProb: number;
  oneWordStreaks: { code: Code; startDay: number; length: number }[]; seed: number;
}
export interface SynthStore { store: DailyStore; bars: DailyBar[]; securities: Security[]; tradingDays: IsoDate[] }

const INDEX_CODE: Code = "sh000001";
const FIRST_CODE = 600100;
const START_PRECLOSE = 1000;
const MAX_MOVE = 0.099;

function weekdays(start: IsoDate, n: number): IsoDate[] {
  const d = new Date(`${start}T00:00:00Z`);
  const out: IsoDate[] = [];
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function listDateBefore(start: IsoDate): IsoDate {
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Builds an E0-loadable store of random-walk main-board stocks plus one index; all draws come from the seed. */
export function synthStore(cfg: SynthStoreConfig): SynthStore {
  if (!Number.isInteger(cfg.stocks) || cfg.stocks < 1 || cfg.stocks > 900) throw new Error(`stocks must be an integer in [1, 900], got ${cfg.stocks}`);
  if (!Number.isInteger(cfg.days) || cfg.days < 1) throw new Error(`days must be a positive integer, got ${cfg.days}`);
  const rng = mulberry32(cfg.seed);
  const tradingDays = weekdays(cfg.startDate, cfg.days);
  const listDate = listDateBefore(cfg.startDate);
  const stockCodes: Code[] = Array.from({ length: cfg.stocks }, (_, i) => `sh${FIRST_CODE + i}`);
  const streakByCode = new Map<Code, { startDay: number; length: number }[]>();
  for (const s of cfg.oneWordStreaks) {
    if (!stockCodes.includes(s.code)) throw new Error(`one-word streak code ${s.code} is not a generated stock`);
    if (s.startDay < 0 || s.length < 1 || s.startDay + s.length > cfg.days) throw new Error(`one-word streak for ${s.code} falls outside the calendar`);
    streakByCode.set(s.code, [...(streakByCode.get(s.code) ?? []), s]);
  }
  const securities: Security[] = [
    ...stockCodes.map((code): Security => ({ code, kind: "STOCK", listDate, delistDate: null })),
    { code: INDEX_CODE, kind: "INDEX", listDate, delistDate: null },
  ];
  const bars: DailyBar[] = [];
  for (const code of [...stockCodes, INDEX_CODE]) {
    const isIndex = code === INDEX_CODE;
    const streaks = streakByCode.get(code) ?? [];
    let pre = START_PRECLOSE;
    for (let day = 0; day < cfg.days; day++) {
      const date = tradingDays[day] as IsoDate;
      const { up, down } = limitPrices(pre, isIndex ? 10 : limitPct(code, date, false));
      // Fixed draw order per bar so the stream is stable: close move, limit coin, gap, high wick, low wick, volume.
      const move = clamp(cfg.dailySd * normalDraw(rng), -MAX_MOVE, MAX_MOVE);
      const limitCoin = rng();
      const gap = normalDraw(rng);
      const hiWick = Math.abs(normalDraw(rng));
      const loWick = Math.abs(normalDraw(rng));
      const volDraw = rng();
      const oneWord = streaks.some((s) => day >= s.startDay && day < s.startDay + s.length);
      let open: number, high: number, low: number, close: number;
      if (oneWord) {
        open = high = low = close = up;
      } else {
        close = clamp(Math.round(pre * (1 + move)), Math.max(down, 1), up);
        if (!isIndex && limitCoin < cfg.limitUpProb) close = up;
        open = clamp(Math.round(pre * (1 + (cfg.dailySd / 3) * gap)), Math.max(down, 1), up);
        high = Math.min(up, Math.max(open, close, Math.round(Math.max(open, close) * (1 + (cfg.dailySd / 3) * hiWick))));
        low = Math.max(Math.max(down, 1), Math.min(open, close, Math.round(Math.min(open, close) * (1 - (cfg.dailySd / 3) * loWick))));
        if (close === up) high = up;
      }
      const volume = 100 * Math.round(5000 + 10000 * volDraw);
      bars.push({ code, date, open, high, low, close, preclose: pre, volume, amount: volume * close, status: "TRADED", riskWarning: false });
      pre = close;
    }
  }
  return { store: storeFromBars(bars, securities, tradingDays), bars, securities, tradingDays };
}
