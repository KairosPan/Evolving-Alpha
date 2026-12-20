// Fixtures for the plan: a minimal frozen evidence for the target day
// 2026-12-21 and a plan that passes the host's checks. Shapes follow
// plan-evidence (Task 5): ids on the items, the full id set non-enumerable.

const TARGET_DATE = "2026-12-21";

/** The paragraph ids of the book the tests know (all of the book in production). */
export const bookIds = Object.freeze(["P0452", "P0480", "P0646", "P0700"]);

const IDS = ["M1", "L1", "L1-1", "L2", "L2-1", "A", "A-1", "N1", "R1", "P0480"];

/**
 * A minimal evidence: three stocks (凯撒旅业 and 首开股份 in scope, 宁德时代
 * not), two lines, the account holding 首开股份, one news item, one owner
 * rule and one book paragraph. `overrides` replace top-level keys.
 */
export function evidenceFor(overrides = {}) {
  const evidence = {
    v: 1,
    date: TARGET_DATE,
    round: "close",
    at: "2026-12-18T12:40:00.000Z",
    market: { closes: [{ id: "M1", date: "2026-12-18", stage: "修复", because: "连板高度回升", reading: null, highLow: null }], today: [] },
    lines: [
      {
        id: "L1", name: "旅游", members: [
          { id: "L1-1", symbol: "sz000796", name: "凯撒旅业", boards: 3, identities: { owner: "总龙", model: "龙头", rule: "领涨" } },
        ],
      },
      {
        id: "L2", name: "地产", members: [
          { id: "L2-1", symbol: "sh600376", name: "首开股份", boards: 1, identities: { owner: null, model: "跟风", rule: "领涨" } },
        ],
      },
    ],
    forecast: null,
    auction: null,
    account: {
      positions: [{ id: "A-1", symbol: "sh600376", name: "首开股份", qty: 1000, sellableQty: 1000 }],
      orders: [],
      closed: [],
    },
    news: [{ id: "N1", time: "2026-12-18 20:10", title: "旅游消费政策出台" }],
    rules: { owner: [{ id: "R1", text: "退潮不接力" }], judgment: null, cards: [], book: [{ id: "P0480", text: "打板要打最强的。" }] },
    stocks: {
      sz000796: { name: "凯撒旅业", prevCloseCents: 338, limitUpCents: 372, limitDownCents: 304, inScope: true },
      sh600376: { name: "首开股份", prevCloseCents: 372, limitUpCents: 409, limitDownCents: 335, inScope: true },
      sz300750: { name: "宁德时代", prevCloseCents: 25000, limitUpCents: 30000, limitDownCents: 20000, inScope: false },
    },
    ownerVoided: [],
    missing: [],
    trimmed: {},
    ...overrides,
  };
  Object.defineProperty(evidence, "ids", { value: new Set(IDS), enumerable: false });
  return evidence;
}

/** One 打板 of 凯撒旅业 at 3 成, only in 修复; hold 首开股份 as it is; not 地产. */
export function goodPlan() {
  return {
    stance: { act: "做", why: "修复期只做最强的一只。" },
    buys: [
      {
        id: "b1", symbol: "sz000796", method: "打板", fraction: 3, modes: ["修复"],
        params: { windowEnd: "10:30" }, require: [], voidIf: [],
        exits: [{ kind: "noSeal" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }],
        why: [{ text: "旅游线的总龙，高度最高。", refs: ["L1-1"] }],
        line: "L1", identity: "总龙",
      },
    ],
    holds: [{ symbol: "sh600376", exits: "照旧", why: "拿着看它自己走。" }],
    skips: [{ target: "L2", why: "地产线没有接力。" }],
  };
}

/**
 * The input of buildPlanEvidence (plan-evidence, Task 5) that gives an
 * evidence like evidenceFor's: two lines of three members each (凯撒旅业
 * leading 旅游, 首开股份 leading 地产), the account holding 首开股份, one news
 * item, one owner rule, one card, the judgment and two book paragraphs.
 * `overrides` replace top-level keys.
 */
export function planEvidenceInput(overrides = {}) {
  const member = (symbol, name, boards) => ({
    symbol, name, boards, firstSeal: "09:42", lastSeal: "09:42", breaks: 0, shape: "换手板", sealWan: 12000, turnover: 8.1, changes: [10, 9.98],
  });
  return {
    date: TARGET_DATE,
    round: "close",
    at: "2026-12-18T12:40:00.000Z",
    market: {
      closes: [{ date: "2026-12-18", stage: "修复", because: "连板高度回升", reading: null, highLow: null }],
      today: [],
    },
    lines: [
      {
        name: "旅游", tags: ["旅游", "免税"], catalysts: ["旅游消费政策"], counts: [{ date: "2026-12-18", limitUps: 6 }],
        members: [member("sz000796", "凯撒旅业", 3), member("sz002707", "众信旅游", 2), member("sh600138", "中青旅", 1)],
        answer: { conclusion: "凯撒旅业是龙头", stage: "发酵" },
        identities: new Map([["sz000796", { owner: "总龙", model: "龙头", rule: "领涨" }]]),
      },
      {
        name: "地产", tags: ["地产"], catalysts: [], counts: [{ date: "2026-12-18", limitUps: 3 }],
        members: [member("sh600376", "首开股份", 1), member("sz000002", "万科A", 1), member("sh600048", "保利发展", 1)],
        answer: null,
        identities: new Map([["sh600376", { owner: null, model: "跟风", rule: "领涨" }]]),
      },
    ],
    forecast: null,
    auction: null,
    account: {
      cashCents: 80_000_00, totalCents: 100_000_00, positionPct: 20, stopped: false,
      positions: [{ symbol: "sh600376", name: "首开股份", qty: 1000, sellableQty: 1000, costCents: 372, rules: [], from: null }],
      orders: [],
    },
    closed: [],
    settings: { maxPositions: 5 },
    locks: { daily: false, drawdown: false },
    news: [{ time: "2026-12-18 20:10", title: "旅游消费政策出台" }],
    rules: {
      owner: ["退潮不接力"],
      judgment: { groups: [{ title: "看谁", items: [{ id: "role-top", text: "最高的那只" }] }], gaps: [] },
      cards: [{ stage: "修复", see: ["高度回升"], do: ["打最强的"], dont: ["追跟风"], draft: true }],
      book: [{ id: "P0480", text: "打板要打最强的。" }, { id: "P0646", text: "竞价看量。" }],
    },
    stocks: new Map([
      ["sz000796", { name: "凯撒旅业", prevCloseCents: 338 }],
      ["sz002707", { name: "众信旅游", prevCloseCents: 700 }],
      ["sh600138", { name: "中青旅", prevCloseCents: 1200 }],
      ["sh600376", { name: "首开股份", prevCloseCents: 372 }],
      ["sz000002", { name: "万科A", prevCloseCents: 650 }],
      ["sh600048", { name: "保利发展", prevCloseCents: 900 }],
      ["sz300750", { name: "宁德时代", prevCloseCents: 25000 }],
    ]),
    ownerVoided: [],
    missing: [],
    ...overrides,
  };
}

/**
 * A buy as validatePlan leaves it (the executor's tests write plans straight,
 * not through the model): 凯撒旅业 打板 at 3 成, only in 修复, with three ways to sell.
 */
export function cleanBuy(fields = {}) {
  return {
    id: "b1", symbol: "sz000796", name: "凯撒旅业", method: "打板", fraction: 3, modes: ["修复"],
    params: {}, require: [], voidIf: [],
    exits: [{ kind: "noSeal" }, { kind: "stop", pct: 5 }, { kind: "days", n: 3 }],
    why: [{ text: "旅游线的总龙，高度最高。", refs: ["L1-1"] }],
    line: "L1", identity: "总龙", ownerDiffers: null,
    ...fields,
  };
}

/** A checked Plan of the given buys and holds; 空仓 when there is no buy. */
export function cleanPlan({ buys = [cleanBuy()], holds = [], skips = [] } = {}) {
  return {
    stance: buys.length > 0 ? { act: "做", why: "修复期只做最强的一只。" } : { act: "空仓", why: "看不清，先不做。" },
    buys,
    holds: holds.map((hold) => ({ name: null, why: "拿着看它自己走。", ...hold })),
    skips,
  };
}

/** A version record of the plans' ledger for TARGET_DATE. */
export function versionRecord(plan, { version = 1, at = "2026-12-18T20:42:00+08:00", effectiveAt = at, round = "close" } = {}) {
  return { v: 1, kind: "version", id: `${TARGET_DATE}:v${version}`, at, date: TARGET_DATE, version, round, run: `run-${version}`, effectiveAt, plan };
}
