import type { Board, Code, DailyBar, IsoDate, Security } from "#data/types.ts";

export class UnknownRuleError extends Error {}

export const NEW_LISTING_EXCLUSION_DAYS = 5;

const RULES_START: IsoDate = "2005-01-01";
// Main-board risk-warning stocks move from the 5% band to 10% on 2026-07-06.
// SH branch: SSE 2026 trading-rules revision notice (上交所 2026 交易规则修订发布说明):
//   https://www.sse.com.cn/aboutus/mediacenter/hotandd/c/c_20260424_10816474.shtml
// SZ branch: INFERRED, not stated explicitly. SZSE Trading Rules (2026 revision), 3.3.13
//   sets main-board limit at 10% with no risk-warning carve-out and no 5%->10% statement;
//   10.9 makes the rules effective 2026-07-06:
//   https://docs.static.szse.cn/www/lawrules/rule/trade/current/W020260424690713155663.pdf
const RISK_WARNING_10PCT_FROM: IsoDate = "2026-07-06";

export function boardOf(code: Code): Board {
  const prefix = code.slice(0, 2);
  const num = code.slice(2);
  const p3 = num.slice(0, 3);
  if (prefix === "bj") return "BSE";
  if (prefix === "sh") {
    if (p3 === "000") return "INDEX";
    if (["600", "601", "603", "605"].includes(p3)) return "MAIN";
    if (p3 === "688" || p3 === "689") return "STAR";
    return "OTHER";
  }
  if (prefix === "sz") {
    if (p3 === "399") return "INDEX";
    if (["000", "001", "002", "003"].includes(p3)) return "MAIN";
    if (p3 === "300" || p3 === "301") return "CHINEXT";
    return "OTHER";
  }
  return "OTHER";
}

export function limitPct(code: Code, date: IsoDate, riskWarning: boolean): number {
  const board = boardOf(code);
  if (board !== "MAIN") throw new UnknownRuleError(`no limit rule for board ${board} (${code})`);
  if (date < RULES_START) throw new UnknownRuleError(`no limit rule before ${RULES_START} (${date})`);
  if (!riskWarning) return 10;
  return date < RISK_WARNING_10PCT_FROM ? 5 : 10;
}

export function limitPrices(precloseCents: number, pct: number): { up: number; down: number } {
  return {
    up: Math.floor((precloseCents * (100 + pct) + 50) / 100),
    down: Math.floor((precloseCents * (100 - pct) + 50) / 100),
  };
}

export type IneligibleReason = "NO_SECURITY" | "NOT_STOCK" | "NOT_MAIN_BOARD" | "NO_BAR" | "SUSPENDED"
  | "RISK_WARNING" | "RISK_WARNING_UNKNOWN" | "NEW_LISTING" | "DELISTED";

export function isEntryEligible(input: {
  security: Security | undefined;
  bar: DailyBar | undefined;
  tradingDaysSinceListing: number;
  date: IsoDate;
}): { ok: true } | { ok: false; reason: IneligibleReason } {
  const { security, bar, tradingDaysSinceListing, date } = input;
  if (security === undefined) return { ok: false, reason: "NO_SECURITY" };
  if (security.kind !== "STOCK") return { ok: false, reason: "NOT_STOCK" };
  if (boardOf(security.code) !== "MAIN") return { ok: false, reason: "NOT_MAIN_BOARD" };
  if (bar === undefined) return { ok: false, reason: "NO_BAR" };
  if (bar.status === "SUSPENDED") return { ok: false, reason: "SUSPENDED" };
  if (bar.riskWarning === true) return { ok: false, reason: "RISK_WARNING" };
  if (bar.riskWarning === null) return { ok: false, reason: "RISK_WARNING_UNKNOWN" };
  if (tradingDaysSinceListing <= NEW_LISTING_EXCLUSION_DAYS) return { ok: false, reason: "NEW_LISTING" };
  if (security.delistDate !== null && security.delistDate <= date) return { ok: false, reason: "DELISTED" };
  return { ok: true };
}
