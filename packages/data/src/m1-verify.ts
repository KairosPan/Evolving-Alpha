// Cross-check of an archived M day against the D1 day of the same date: per code, the minute volumes summed should
// equal the daily volume. A ratio near 100 or 0.01 points at a unit error (股 vs 手), which matters most where lot
// conventions differ (STAR Market). Read-only; used before certification and after the first scratch capture.
import type { Code, IsoDate } from "#data/types.ts";
import type { DailyStore } from "#data/store.ts";
import type { M1Day } from "#data/m1.ts";

export type Board = "MAIN" | "CHINEXT" | "STAR" | "BSE";

export function boardOf(code: Code): Board {
  if (/^sh68[89]/.test(code)) return "STAR";
  if (/^sz30[01]/.test(code)) return "CHINEXT";
  if (code.startsWith("bj")) return "BSE";
  return "MAIN";
}

export interface VolumeMismatch {
  code: Code;
  board: Board;
  minuteSum: number; // 股
  dailyVolume: number; // 股
  ratio: number; // minuteSum / dailyVolume
  hint: "UNIT_x100" | "UNIT_x0.01" | "DIFFERENT";
}

export interface M1VerifyReport {
  date: IsoDate;
  compared: number;
  withinTolerance: number;
  tolerance: number;
  mismatches: VolumeMismatch[];
  noDailyRow: Code[];
  suspendedDaily: Code[];
  byBoard: Record<string, { compared: number; within: number; medianRatio: number }>;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length === 0 ? Number.NaN : s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

export function verifyM1AgainstD1(day: M1Day, d1: DailyStore, tolerance = 0.01): M1VerifyReport {
  const mismatches: VolumeMismatch[] = [];
  const noDailyRow: Code[] = [];
  const suspendedDaily: Code[] = [];
  const ratios = new Map<Board, { r: number[]; within: number }>();
  let within = 0;
  for (const [code, bars] of [...day.bars].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const daily = d1.bar(code, day.date);
    if (!daily) {
      noDailyRow.push(code);
      continue;
    }
    if (daily.status === "SUSPENDED" || daily.volume === 0) {
      suspendedDaily.push(code);
      continue;
    }
    const minuteSum = bars.reduce((s, b) => s + b.volume, 0);
    const ratio = minuteSum / daily.volume;
    const board = boardOf(code);
    const slot = ratios.get(board) ?? { r: [], within: 0 };
    ratios.set(board, slot);
    slot.r.push(ratio);
    if (Math.abs(ratio - 1) <= tolerance) {
      within++;
      slot.within++;
      continue;
    }
    const hint = Math.abs(ratio / 100 - 1) <= 0.05 ? "UNIT_x100" : Math.abs(ratio * 100 - 1) <= 0.05 ? "UNIT_x0.01" : "DIFFERENT";
    mismatches.push({ code, board, minuteSum, dailyVolume: daily.volume, ratio, hint });
  }
  const byBoard: M1VerifyReport["byBoard"] = {};
  for (const [b, s] of [...ratios].sort()) byBoard[b] = { compared: s.r.length, within: s.within, medianRatio: median(s.r) };
  return { date: day.date, compared: within + mismatches.length, withinTolerance: within, tolerance, mismatches, noDailyRow, suspendedDaily, byBoard };
}
