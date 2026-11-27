import type { SplitConfig } from "#evaluation/ruler.ts";
import { canonicalJson, sha256Hex } from "#data/hash.ts";
import type { IsoDate } from "#data/types.ts";

export type DataRole =
  | "DEV"
  | "VAL"
  | "SEALED"
  | "EMBARGO"
  | "FORWARD_PUBLIC"
  | "FORWARD_SEALED"
  | "OUT_OF_RANGE";

/** Roles whose outcomes the evolver may see. */
export const VISIBLE_ROLES: ReadonlySet<DataRole> = new Set<DataRole>(["DEV", "FORWARD_PUBLIC"]);

export interface Split {
  readonly config: SplitConfig;
  roleOf(date: IsoDate): DataRole;
}

const STRICTNESS: Record<DataRole, number> = {
  DEV: 0,
  FORWARD_PUBLIC: 0,
  EMBARGO: 1,
  OUT_OF_RANGE: 1,
  VAL: 2,
  SEALED: 3,
  FORWARD_SEALED: 3,
};

/** ISO-8601 week year and week number (week containing Thursday; Monday start), computed in UTC. */
function isoWeek(date: IsoDate): { year: number; week: number } {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`isoWeek: invalid date ${date}`);
  const d = new Date(t);
  const dow = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dow); // Thursday of this week
  const year = d.getUTCFullYear();
  const week = Math.floor((d.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 / 7) + 1;
  return { year, week };
}

export function isSealedWeek(date: IsoDate, salt: string, share: number): boolean {
  const { year, week } = isoWeek(date);
  const key = `${salt}|${year}-W${String(week).padStart(2, "0")}`;
  const first = Buffer.from(sha256Hex(key).slice(0, 2), "hex")[0]!;
  return first < 256 * share;
}

export function buildSplit(tradingDays: readonly IsoDate[], config: SplitConfig): Split {
  const history = tradingDays.filter((d) => d >= config.historyStart && d <= config.historyEnd);
  const n = history.length;
  const eps = 1e-9;
  const devEnd = Math.floor(config.devFraction * n + eps);
  const valEnd = Math.floor((config.devFraction + config.valFraction) * n + eps);
  const e = config.embargoTradingDays;
  const index = new Map(history.map((d, i) => [d, i]));

  const roleOf = (date: IsoDate): DataRole => {
    if (date < config.historyStart) return "OUT_OF_RANGE";
    if (date > config.historyEnd) {
      return isSealedWeek(date, config.sealedWeekSalt, config.sealedWeekShare) ? "FORWARD_SEALED" : "FORWARD_PUBLIC";
    }
    const i = index.get(date);
    if (i === undefined) throw new Error(`roleOf: ${date} is inside history but not a trading day`);
    if (i < devEnd) return "DEV";
    if (i < devEnd + e) return "EMBARGO";
    if (i < valEnd) return "VAL";
    if (i < valEnd + e) return "EMBARGO";
    return "SEALED";
  };
  return { config, roleOf };
}

/** Strictest role among the dates; ties go to the one listed first. */
export function visibilityOf(split: Split, dates: readonly IsoDate[]): DataRole {
  if (dates.length === 0) throw new Error("visibilityOf: no dates");
  let best = split.roleOf(dates[0]!);
  for (const d of dates.slice(1)) {
    const r = split.roleOf(d);
    if (STRICTNESS[r] > STRICTNESS[best]) best = r;
  }
  return best;
}

export function splitHash(config: SplitConfig): string {
  return sha256Hex(canonicalJson(config));
}
