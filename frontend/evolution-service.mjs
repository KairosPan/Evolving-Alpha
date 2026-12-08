// The evolution tab's two ledger pages. 今天: what the last daily run settled,
// what is still held, 纠错对不对, and what the system changed for the next
// plan. 改动: whether evolving helped (only the comparisons the engine wrote in
// its weekly report), the changes being tested, the versions, the playbook
// library and the ledger itself. The ledger is the mode tab's (the owner's,
// or the drill's while one is on), read with the same reader; nothing here
// writes anything. Every number is the ledger's, the weekly report's, or a
// quote's; 纠错对不对 is reconcile.mjs over the ledger's own day scores.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DRILL_QUOTES } from "./evolution-drill.mjs";
import { MODES } from "./evolution-ledger.mjs";
import { isKnownTradingDate } from "./market-calendar.mjs";
import { validateQuoteSymbols } from "./market-service.mjs";
import { NO_STORE, OPERATOR_TEXT, SCOPE_TEXT, wordChange } from "./mode-service.mjs";
import { entryRuleText, exitRuleText, modeName } from "./mode-words.js";
import { reconcileDay, summarize } from "./reconcile.mjs";

const PASSAGES = new URL("../references/lunhui/extracted.txt", import.meta.url);
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const MAX_QUOTED = 100;
const MINUS = "−";
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const EXIT_WORDS = { TIME: "到期", STOP: "止损", TAKE_PROFIT: "止盈" };
const UNFILLED_WORDS = {
  ABOVE_PLAN_BAND: "开盘高于买入上限，没买到。",
  PASSIVE_NOT_REACHED: "没碰到挂单价，没买到。",
  LIMIT_UP_AT_OPEN: "开盘就涨停，没买到。",
  NEAR_LIMIT_UP: "开盘离涨停太近，按规则不买。",
  LIMIT_DOWN_AT_OPEN: "开盘跌停，按规则不买。",
  PASSIVE_OUT_OF_BAND: "挂单价在当天涨跌停之外，没买到。",
  SUSPENDED: "停牌，没买到。",
  NO_BAR: "当天没有行情，没买到。",
};
const PHASE_WORDS = { G0: "格式检查", G1: "回看历史", G2: "用每天的新数据观察", OBSERVATION: "采纳后继续观察，变差就撤回" };
const STATUS_WORDS = { active: "在做", shadow: "还在观察", retired: "停掉了" };
const VERSION_WORDS = { PROMOTION: "采纳", ROLLBACK: "撤回", MONITOR: "监控调整" };
const SIGNOFF = "尺子和修订的签字状态工作台读不到，要在命令行看：npm run evolution -- status，签字材料在 docs/ruler/。";
const RECONCILE_NOTE = "这只是给你看的对照，不计入系统的评分。";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const monthDay = (date) => String(date).slice(5);
const yuan = (cents) => (cents / 100).toFixed(2);
// A ratio as a percent: binary noise dropped first, then half away from zero.
function percent(ratio, digits) {
  const scale = 10 ** digits;
  return (Math.round(Number((Math.abs(ratio) * 100 * scale).toPrecision(12))) / scale).toFixed(digits);
}
const signedPercent = (ratio, digits = 2) => {
  const text = percent(ratio, digits);
  return Number(text) === 0 ? `${text}%` : `${ratio < 0 ? MINUS : "+"}${text}%`;
};
const daysBefore = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);

function quotable(code) {
  try {
    validateQuoteSymbols([code]);
    return true;
  } catch {
    return false;
  }
}

let passages;
// Passage id -> its line in the extracted text of the book.
function passageText() {
  if (passages) return passages;
  passages = new Map();
  try {
    for (const line of readFileSync(PASSAGES, "utf8").split("\n")) {
      const found = /^\[(P\d{4})\]\s*(.*)$/.exec(line.trim());
      if (found) passages.set(found[1], found[2]);
    }
  } catch { /* the library shows ids without text */ }
  return passages;
}

// The trading day whose run should be in the ledger by now: today after the
// close, else the trading day before. Past the calendar a weekday counts.
function expectedRunDay(today, phase) {
  const trading = (date) => {
    const known = isKnownTradingDate(date);
    return known === null ? ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) : known;
  };
  if ((phase === "post" || phase === "unknown") && trading(today)) return today;
  for (let n = 1; n <= 20; n += 1) if (trading(daysBefore(today, n))) return daysBefore(today, n);
  return null;
}

function settledText(row) {
  if (row.status === "FILLED" && row.buy && row.sell) {
    const how = row.entry.mode === "PASSIVE_LIMIT" ? "挂单买在" : "开盘买在";
    const result = row.r > 0 ? `赚 ${percent(row.r, 1)}%` : row.r < 0 ? `亏 ${percent(row.r, 1)}%` : "不赚不亏";
    return `${monthDay(row.buy.date)} ${how} ${yuan(row.buy.cents)}，${monthDay(row.sell.date)} 开盘卖在 ${yuan(row.sell.cents)}（${EXIT_WORDS[row.sell.reason] ?? "卖出"}），${result}。`;
  }
  if (row.status === "UNFILLABLE") return row.tags.map((tag) => UNFILLED_WORDS[tag]).find(Boolean) ?? "没买到。";
  return "数据缺，这一笔算不出来。";
}

// One correction of a day in words. The mode is the market's since
// 2026-12-08 (by: "market"); lines without `by` are the owner's own switches.
function correctionWords({ at, action, to, by, stage }) {
  const what = action === "abandon" ? "你放弃了计划" : by === "market" ? `市场判定${stage ?? modeName(to)}`
    : action === "restore" ? "你回到盘前预案" : `你切到${modeName(to)}`;
  return `${CLOCK.format(new Date(at))} ${what}`;
}

// The two comparisons of a weekly report, read as the engine wrote them.
function readComparisons(text) {
  const literal = /现役 对 字面臂（前向 (\d+) 日）：日差 (\S+)\s+(\[[^\]]*\])\s+(\S+)/.exec(text);
  const cash = /现役 对 现金：(\S+)\s+(\[[^\]]*\])/.exec(text);
  const LITERAL = { 优于字面臂: "比照本宣科好", 劣于字面臂: "比照本宣科差" };
  const cashVerdict = (interval) => {
    const [lo, hi] = interval.slice(1, -1).split(",").map((part) => Number(part.trim().replace(MINUS, "-")));
    return lo > 0 ? "比拿着现金好" : hi < 0 ? "比拿着现金差" : "还不足以下结论";
  };
  return {
    literal: literal && { label: "比照本宣科", days: Number(literal[1]), mean: literal[2], interval: literal[3], verdict: LITERAL[literal[4]] ?? "还不足以下结论" },
    cash: cash && { label: "比拿着现金", days: null, mean: cash[1], interval: cash[2], verdict: cashVerdict(cash[2]) },
  };
}

/**
 * @param {object} options
 * @param {object} options.mode the mode service: ledgerSource() says which ledger and its corrections
 * @param {object} options.ledger the ledger reader the mode service uses
 * @param {{quotes: Function}} options.market prices of the signals still held
 * @param {object} options.store the workbench's data store (trades, for 你买了其中多少)
 */
export function createEvolutionService({ mode, ledger, market, store, now = () => new Date() }) {
  async function open() {
    const source = await mode.ledgerSource();
    const head = { servedAt: now().toISOString(), source: source.kind, date: source.today, phase: source.phase };
    if (source.kind === "none") return { head, problem: { code: "NO_STORE", message: NO_STORE } };
    const book = await ledger.read(source.store, source.namespace);
    return { head, source, book, problem: book.problem };
  }

  // Prices of the codes still held: the drill's own, or one quote request. Never rejects.
  async function pricesFor(source, codes) {
    if (source.kind === "drill") return DRILL_QUOTES;
    const asked = [...new Set(codes.filter(quotable))].slice(0, MAX_QUOTED);
    if (!asked.length) return new Map();
    try {
      const response = await market.quotes(asked);
      if (response?.cache?.state === "unavailable") return new Map();
      return new Map((response?.quotes ?? []).filter((quote) => !["missing", "invalid"].includes(quote?.quality)).map((quote) => [quote.symbol, quote]));
    } catch {
      return new Map();
    }
  }

  function buyOf(row, quote, today) {
    if (row.entry.mode === "PASSIVE_LIMIT") return { price: row.entry.limitCents / 100, how: "挂单价" };
    if (row.decisionDate !== today) return { price: null, how: "买入价要等结算才知道" };
    // Only a quote of today carries today's open (the drill's own quotes are today's).
    const todays = quote && (quote.quality === undefined || ["current", "close"].includes(quote.quality));
    if (!todays || !finite(quote.open)) return { price: null, how: "今天的开盘价还没拿到" };
    if (finite(row.entry.upperBoundCents) && quote.open > row.entry.upperBoundCents / 100)
      return { price: null, how: `今天开盘 ${quote.open.toFixed(2)} 高于上限 ${yuan(row.entry.upperBoundCents)}，照规则买不到` };
    return { price: quote.open, how: "今天开盘价" };
  }

  function tomorrowOf(book) {
    const date = book.latestPlanDate;
    if (!date) return null;
    const latest = book.planFor(date);
    const before = book.planDates.filter((day) => day < date).at(-1);
    const previous = before ? book.planFor(before) : null;
    const shareIn = (plan, playbookId, mode) => plan?.rows[mode].find((row) => row.playbookId === playbookId)?.share ?? 0;
    const shares = [];
    for (const playbook of latest.playbooks)
      for (const mode of MODES) {
        const from = shareIn(previous, playbook.id, mode), to = shareIn(latest, playbook.id, mode);
        if (Math.abs(to - from) > 1e-12) shares.push({ title: playbook.title, mode: modeName(mode), from, to });
      }
    return { date, shares, changes: book.changes.filter((change) => change.date === date).map(wordChange) };
  }

  function reconcileOf(book, source) {
    const byDate = new Map();
    const from = daysBefore(source.today, WINDOW_DAYS);
    for (const record of source.corrections) {
      if (record.date > source.today || record.date <= from) continue;
      byDate.set(record.date, [...(byDate.get(record.date) ?? []), record]);
    }
    const days = [];
    for (const date of [...byDate.keys()].sort().reverse()) {
      const records = byDate.get(date).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      let inputs;
      try {
        inputs = book.dayInputs(date);
      } catch {
        inputs = null;
      }
      if (!inputs) continue;
      const corrections = records.map(({ at, to }) => ({ at, to }));
      const day = book.k === null
        ? { date, status: "no-k", plan: null, corrected: null, uncertain: 0 }
        : reconcileDay({ ...inputs, date, k: book.k, corrections, touches: source.touchesFor(date) });
      days.push({ ...day, base: inputs.base, corrections: records.map(correctionWords) });
    }
    const done = days.filter((day) => day.status === "done");
    const verdictOf = (day) => (day.corrected - day.plan > 1e-12 ? "better" : day.corrected - day.plan < -1e-12 ? "worse" : "same");
    const latest = done[0] && (() => {
      const day = done[0], verdict = verdictOf(day), diff = Math.abs(day.corrected - day.plan);
      const outcome = verdict === "same" ? "两边一样。" : `这次纠错${verdict === "better" ? "多赚了" : "少赚了"} ${percent(diff, 2)}%。`;
      const uncertain = day.uncertain ? `有 ${day.uncertain} 个挂单信号不知道碰到挂单价时是哪个模式，两边都按 0 算。` : "";
      return {
        date: day.date, plan: day.plan, corrected: day.corrected, uncertain: day.uncertain, verdict,
        text: `照盘前预案（${modeName(day.base)}）是 ${signedPercent(day.plan)}，照盘中纠错（${day.corrections.join("，")}）是 ${signedPercent(day.corrected)}，${outcome}${uncertain}`,
      };
    })();
    const headOf = (day) => {
      if (day.status === "pending") return "等结算";
      if (day.status === "incomplete") return "数据不全";
      if (day.status === "no-k") return "对不了账";
      const verdict = verdictOf(day), diff = percent(Math.abs(day.corrected - day.plan), 2);
      return verdict === "same" ? "一样" : `${verdict === "better" ? "多赚" : "少赚"} ${diff}%`;
    };
    const textOf = (day) => {
      const what = `${day.corrections.join("，")}。`;
      if (day.status === "pending") return `${what}那天的信号还没结算完。`;
      if (day.status === "incomplete") return `${what}那天有信号的数据不全，引擎没有算出那天的得分。`;
      if (day.status === "no-k") return `${what}账本用的尺子在工作台找不到，不知道每个打法取几个信号。`;
      return `${what}照预案 ${signedPercent(day.plan)}，照纠错 ${signedPercent(day.corrected)}。${day.uncertain ? `有 ${day.uncertain} 个挂单信号两边都按 0 算。` : ""}`;
    };
    return {
      k: book.k,
      days: days.map((day) => ({ date: day.date, status: day.status, head: headOf(day), text: textOf(day) })),
      latest: latest ?? null,
      waiting: days.filter((day) => day.status === "pending").map(({ date, corrections }) => ({ date, corrections })),
      incomplete: days.filter((day) => day.status === "incomplete").map(({ date }) => ({ date })),
      unknownSlots: days.some((day) => day.status === "no-k"),
      summary: summarize(days.filter((day) => day.status !== "no-k")),
      note: RECONCILE_NOTE,
    };
  }

  // Signals of the last thirty days, and how many of them the owner bought:
  // a buy of the same code on the signal's decision day, not voided.
  function boughtOf(book, source) {
    if (source.kind !== "ledger") return null;
    const from = daysBefore(source.today, WINDOW_DAYS);
    const signals = book.signals().filter((signal) => signal.decisionDate && signal.decisionDate <= source.today && signal.decisionDate > from);
    const { records } = store.readLines("trades.jsonl");
    const voided = new Set(records.filter((record) => record.kind === "void").map((record) => record.targetId));
    const buys = new Set(records.filter((record) => record.kind === "trade" && record.side === "buy" && !voided.has(record.id)).map((record) => `${record.symbol}|${record.tradeDate}`));
    return { days: WINDOW_DAYS, signals: signals.length, bought: signals.filter((signal) => buys.has(`${signal.code}|${signal.decisionDate}`)).length };
  }

  /** 今天. Never writes; the only request out is one quote request for the signals still held. */
  async function today() {
    const { head, source, book, problem } = await open();
    if (problem) return { ...head, problem };
    const runDay = book.runnerDays.at(-1);
    const expected = expectedRunDay(source.today, source.phase);
    const behind = expected && runDay < expected
      ? { expected, message: `账本停在 ${monthDay(runDay)}，${expected === source.today ? `今天（${monthDay(expected)}）` : `${monthDay(expected)} `}的还没跑。跑完当天的 daily，这一页才会更新。` }
      : null;

    const settledRows = book.settledOn(runDay).map((row) => ({ ...row, name: row.code, text: settledText(row) }));
    const filled = settledRows.filter((row) => row.status === "FILLED" && finite(row.r));
    // Bought on their decision day: before today's session, today's are not bought yet.
    const held = book.unsettled().filter((row) => row.decisionDate && (row.decisionDate < source.today || (row.decisionDate === source.today && source.phase !== "pre")));
    const prices = await pricesFor(source, held.map((row) => row.code));
    const waiting = held.map((row) => {
      const quote = prices.get(row.code);
      const buy = buyOf(row, quote, source.today);
      const last = finite(quote?.last) ? quote.last : null;
      const name = typeof quote?.name === "string" && quote.name.trim() ? quote.name : row.code;
      return {
        signalId: row.signalId, code: row.code, name, title: row.title, decisionDate: row.decisionDate, entry: row.entry, buy, last,
        changePercent: finite(quote?.changePercent) ? quote.changePercent : null,
        vsBuy: finite(buy.price) && last !== null ? (last - buy.price) / buy.price : null,
      };
    });
    const tomorrow = tomorrowOf(book);
    const counted = (tomorrow?.shares.length ?? 0) + (tomorrow?.changes.length ?? 0);
    const results = settledRows.length
      ? `${monthDay(runDay)} 的 daily 结算了 ${settledRows.length} 个信号，买到 ${filled.length} 个${filled.length ? `，平均每笔 ${signedPercent(filled.reduce((sum, row) => sum + row.r, 0) / filled.length, 1)}` : ""}`
      : `${monthDay(runDay)} 的 daily 没有结算到信号`;
    const plans = tomorrow ? (counted ? `为 ${monthDay(tomorrow.date)} 改了 ${counted} 处。` : `${monthDay(tomorrow.date)} 的预算没有变。`) : "";
    return {
      ...head, problem: null, ledgerDay: runDay, behind,
      headline: `${results}；${plans}`,
      settled: { date: runDay, rows: settledRows },
      waiting,
      reconcile: reconcileOf(book, source),
      tomorrow,
      bought: boughtOf(book, source),
    };
  }

  function comparisonOf(book, source) {
    const report = book.reports[0];
    if (!report) return { week: null, verified: false, literal: null, cash: null, adaptive: null, note: "引擎还没写过周报：每周最后一个交易日的 daily 才写。" };
    const file = join(source.store, "evolution", source.namespace, report.path);
    if (!existsSync(file)) return { week: report.isoWeek, verified: false, literal: null, cash: null, note: "账本记着这份周报，但文件不在了。" };
    const bytes = readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex") !== report.sha256)
      return { week: report.isoWeek, verified: false, literal: null, cash: null, note: "周报文件在写进账本之后被改动过，这里不显示它的数。可以在命令行用 report 重新生成。" };
    return { week: report.isoWeek, verified: true, ...readComparisons(bytes.toString("utf8")), note: `数取自引擎 ${report.isoWeek} 的周报，前端不重算。误差范围跨过 0 的一律写"还不足以下结论"。` };
  }

  /** 改动. Never writes, and asks nothing of the network. */
  async function changes() {
    const { head, source, book, problem } = await open();
    if (problem) return { ...head, problem };
    const titles = new Map(book.library.map((playbook) => [playbook.id, playbook.title]));
    const scopeTitle = (scope) => (scope.startsWith("playbook:") ? titles.get(scope.slice(9)) ?? scope.slice(9) : SCOPE_TEXT[scope] ?? scope);
    const monitor = book.monitors.ADAPTIVE_VS_STATIC;
    const reportFile = (report) => join(source.store, "evolution", source.namespace, report.path);
    const verified = (report) => existsSync(reportFile(report)) && createHash("sha256").update(readFileSync(reportFile(report))).digest("hex") === report.sha256;
    const passageOf = passageText();
    return {
      ...head, problem: null, ledgerDay: book.runnerDays.at(-1),
      comparison: comparisonOf(book, source),
      adaptive: monitor?.stat ? { date: monitor.date, days: monitor.stat.n, mean: monitor.stat.mean, note: "只有均值，没有误差范围" } : null,
      inFlight: book.inFlight.map((item) => ({
        title: item.title ?? SCOPE_TEXT[item.scope] ?? item.scope,
        what: item.operator === "playbook_activate" ? "启用" : item.operator === "playbook_retire" ? "停掉" : OPERATOR_TEXT[item.operator] ?? "一处改动",
        stage: PHASE_WORDS[item.phase] ?? item.phase, since: item.registeredOn, promotedOn: item.promotedOn, maxDays: item.maxDays,
      })),
      versions: book.versions.map((version) => ({
        ordinal: version.ordinal, date: version.effectiveDate,
        text: version.reason === "GENESIS" ? "账本建立" : `${VERSION_WORDS[version.reason] ?? "改动"}：${version.changed.map(scopeTitle).join("、")}`,
      })),
      library: book.library.map((playbook) => ({
        id: playbook.id, title: playbook.title, status: playbook.status, statusText: STATUS_WORDS[playbook.status] ?? playbook.status,
        entryText: entryRuleText(playbook.entry), exitText: exitRuleText(playbook.exit), modes: playbook.allowedStates.map(modeName),
        passages: playbook.sources.map((id) => ({ id, text: passageOf.get(id) ?? "" })),
      })),
      ledger: { days: book.runnerDays, reports: book.reports.map((report) => ({ isoWeek: report.isoWeek, date: report.date, verified: verified(report) })) },
      signoff: SIGNOFF,
    };
  }

  return { today, changes };
}
