// The mode tab's service: today's plan from the evolution ledger (the mode the
// day starts from and each mode's row of budgets), the corrections on top of
// it, and the drill that stands in while there is no ledger.
// The mode is the market's to judge (2026-12-08): from 10:00 the server hands
// follow() the cycle reading every three minutes, and the mode in force
// follows it. The owner's one correction left is 放弃计划. A correction changes
// which row of the same frozen table the workbench shows as in force; it is
// kept in the workbench's own corrections.jsonl (one line each, never
// rewritten) and never reaches the ledger, which is only read.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRILL_DAYS, DRILL_QUOTES, writeDrill } from "./evolution-drill.mjs";
import { MODES, createEvolutionLedger, unreadable } from "./evolution-ledger.mjs";
import { getWorkbenchPhase, isKnownTradingDate } from "./market-calendar.mjs";
import { validateQuoteSymbols } from "./market-service.mjs";
import { STAGE_TO_MODE, conditionText, modeName, signalNote } from "./mode-words.js";
import { LedgerError } from "./trades-ledger.mjs";

const FILE = "corrections.jsonl";
// When the workbench's own quote watch saw each resting order of today's plan
// touch its limit: what 纠错对不对 needs to know which row was in force.
const TOUCHES = "touches.jsonl";
const WATCH_MS = 60_000;
const SETTINGS = "settings.json";
// How far the Shanghai index may fall on the day before the market page asks
// whether the plan still holds. settings.json's driftAlertPercent replaces it.
const DRIFT_ALERT_PERCENT = -1.5;
const RECENT_CHANGES = 6;
const MAX_QUOTED = 100;
const DAY_MS = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIONS = new Set(["switch", "abandon", "restore"]);
// Qualities whose numbers are not a price at all (as on the market board).
const UNPRICED = new Set(["missing", "invalid"]);
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export const NO_STORE = "还没有指定进化账本的位置（环境变量 LUNHUI_EVOLUTION_STORE）。";
const BAD_INPUT = "这次纠错的内容不对，刷新页面后再试。";
const BY_MARKET = "模式由市场判定，这里只能放弃计划。";
// The market is followed in the continuous session from 10:00 (before it the
// day's limit-ups have not sealed yet); a new mode needs the same reading
// twice in a row, and a switch holds for thirty minutes.
const FOLLOW_FROM = "10:00";
const HOLD_MS = 30 * 60_000;
const CONTINUOUS = new Set(["morning", "afternoon", "closing"]);
export const OPERATOR_TEXT = {
  param_patch: "改了参数", predicate_add: "加了一个条件", predicate_remove: "去掉了一个条件", allowed_states_patch: "改了允许的模式",
  exit_policy_patch: "改了卖出规则", ablate: "去掉了一部分规则",
};
export const SCOPE_TEXT = { state_rules: "判断模式的规则", allocation_config: "分预算的算法", agent: "复核这一层的配置" };

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const monthDay = (date) => date.slice(5);
const refuse = (message) => new LedgerError("CORRECTION_REFUSED", message);

/** Where the owner's evolution ledger is; null when the environment names none. */
export function resolveEvolutionStore(env = process.env) {
  return env.LUNHUI_EVOLUTION_STORE ? { store: env.LUNHUI_EVOLUTION_STORE, namespace: env.LUNHUI_EVOLUTION_NAMESPACE || "main" } : null;
}

function quotable(code) {
  try {
    validateQuoteSymbols([code]);
    return true;
  } catch {
    return false;
  }
}

// One change of the ledger as a heading and a sentence. Only what the ledger
// records is said: what changed and for which playbook, never a reason.
export function wordChange({ date, kind, scope, title, operator, cause }) {
  const what = title ?? SCOPE_TEXT[scope] ?? "一处设置";
  if (kind === "pause") return { date, kind, head: "停用一个打法。", text: `${what}在所有模式下都暂时没有预算。` };
  if (kind === "resume") return { date, kind, head: "恢复一个打法。", text: `${what}重新拿到预算。` };
  if (kind === "withdraw")
    return { date, kind, head: "撤回一个改动。", text: `${what}${cause === "MONITOR" ? "触发了监控" : "采纳后变差"}，已经恢复原样。` };
  if (operator === "playbook_activate") return { date, kind, head: "启用一个打法。", text: `${what}通过检验，开始给预算。` };
  if (operator === "playbook_retire") return { date, kind, head: "停掉一个打法。", text: `${what}不再做了。` };
  return { date, kind, head: "采纳一个改动。", text: title ? `${title}${OPERATOR_TEXT[operator] ?? "有一处改动"}。` : `${what}改了。` };
}

// The owner's one correction: { opId, action: "abandon" }. A switch or a
// return to the plan is the market's now, and is refused with that reason.
function checkInput(input) {
  const bad = (message = BAD_INPUT) => new LedgerError("INVALID_CORRECTION", message);
  if (isPlainObject(input) && (input.action === "switch" || input.action === "restore")) throw bad(BY_MARKET);
  if (!isPlainObject(input) || Object.keys(input).some((key) => !["opId", "action"].includes(key))) throw bad();
  const { opId, action } = input;
  if (typeof opId !== "string" || !UUID_RE.test(opId) || action !== "abandon") throw bad();
  return { opId, action, to: null };
}

// A line of corrections.jsonl that this service could have written.
// Lines written before 2026-12-08 have no `by`: they were the owner's.
const isCorrection = (record) =>
  typeof record.id === "string" && typeof record.opId === "string" && typeof record.date === "string" && typeof record.at === "string" &&
  ACTIONS.has(record.action) && (record.to === null || MODES.includes(record.to)) && (record.from === null || MODES.includes(record.from)) &&
  (record.by === undefined || record.by === "owner" || (record.by === "market" && record.action === "switch"));
const byOf = (record) => record.by ?? "owner";

/**
 * @param {object} options
 * @param {object} options.store the workbench's data store
 * @param {{store: string, namespace: string}|null} [options.evolution] the
 * owner's ledger (from the environment when left out)
 * @param {{quotes: Function}} [options.market] prices for the plan's signals
 * @param {() => string} [options.drillRoot] a fresh directory for a drill ledger
 */
export function createModeService({
  store,
  evolution = resolveEvolutionStore(),
  ledger = createEvolutionLedger(),
  market,
  now = () => new Date(),
  getPhase = getWorkbenchPhase,
  drillRoot = () => mkdtempSync(join(tmpdir(), "lunhui-drill-")),
  writeDrillImpl = writeDrill,
  timers = globalThis,
}) {
  // The drill in force: its directory, the day it plans for, and its corrections.
  let drill = null;
  // The market reading as follow() last counted it: { date, mode, count, seen },
  // `seen` the time the counted figures were read.
  let pending = { date: null, mode: null, count: 0, seen: null };
  // Without a plan the market's mode is only kept here: { date, mode, stage, because, since }.
  let unplanned = null;
  // Corrections are applied one at a time.
  let tail = Promise.resolve();

  function endDrill() {
    if (!drill) return;
    rmSync(drill.dir, { recursive: true, force: true });
    drill = null;
  }
  // The day a drill plans for: today when it is (or may be) a trading day, else the next one.
  function drillPlanDate(today, session) {
    if (isKnownTradingDate(today) !== false) return today;
    if (session?.nextTradingDate) return session.nextTradingDate;
    for (let at = Date.parse(`${today}T00:00:00Z`) + DAY_MS; ; at += DAY_MS)
      if (![0, 6].includes(new Date(at).getUTCDay())) return new Date(at).toISOString().slice(0, 10);
  }
  // The trading days before `planDate`, oldest first; past the calendar a weekday counts as one.
  function drillDays(planDate) {
    const days = [];
    for (let at = Date.parse(`${planDate}T00:00:00Z`) - DAY_MS; days.length < DRILL_DAYS; at -= DAY_MS) {
      const date = new Date(at).toISOString().slice(0, 10);
      const known = isKnownTradingDate(date);
      if (known === true || (known === null && ![0, 6].includes(new Date(at).getUTCDay()))) days.unshift(date);
    }
    return days;
  }
  async function startDrill(planDate) {
    const dir = drillRoot();
    let seeded;
    try {
      seeded = await writeDrillImpl({ dir, days: drillDays(planDate), planDate });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw Object.assign(new Error(`合成演练没能生成。${String(error?.message ?? "")}`.trim()), { httpStatus: 503, code: "DRILL_UNAVAILABLE" });
    }
    // The drill's own past corrections and touches come with it; they are in no file.
    drill = { dir, planDate, corrections: [...(seeded?.corrections ?? [])], touches: seeded?.touches ?? new Map() };
  }

  function readCorrections() {
    if (drill) return { records: drill.corrections, damaged: 0 };
    const { records, damaged } = store.readLines(FILE);
    const kept = records.filter(isCorrection);
    return { records: kept, damaged: damaged + records.length - kept.length };
  }

  // Everything the answers below are worked out from, read once.
  async function read() {
    const time = now();
    const { phase, date: today, session } = getPhase(time);
    // A drill follows the calendar: on a new day it starts over for that day.
    // One that cannot be made again is over, and the owner's own state is read.
    if (drill && drill.planDate !== drillPlanDate(today, session)) {
      endDrill();
      try {
        await startDrill(drillPlanDate(today, session));
      } catch { /* no drill any more */ }
    }
    const nothing = { time, phase, today, kind: "none", ledgerDay: null, plan: null, changes: [] };
    const source = drill ? { store: drill.dir, namespace: "main" } : evolution;
    if (!source) return { ...nothing, problem: { code: "NO_STORE", message: NO_STORE } };
    const book = await ledger.read(source.store, source.namespace);
    if (book.problem) return { ...nothing, problem: book.problem };

    const kind = drill ? "drill" : "ledger";
    let plan;
    try {
      if (drill) plan = book.planFor(drill.planDate);
      else {
        const later = book.latestPlanDate && book.latestPlanDate > today ? book.planFor(book.latestPlanDate) : null;
        plan = phase === "post" || phase === "unknown" ? later ?? book.planFor(today) : book.planFor(today) ?? later;
      }
    } catch (error) {
      // A table the ledger's own records cannot explain: said, not guessed around.
      return { ...nothing, kind, ledgerDay: book.lastDay, problem: unreadable(error) };
    }
    if (!plan) {
      const message = book.latestPlanDate
        ? `账本停在 ${monthDay(book.lastDay)}，没有今天（${monthDay(today)}）的预案。跑完当天的 daily 之后这里才有。`
        : `账本刚建立（${monthDay(book.lastDay)}），还没有冻结过预算表。跑一次 daily 之后这里才有预案。`;
      return { ...nothing, kind, ledgerDay: book.lastDay, problem: { code: "BEHIND", message } };
    }

    const isToday = Boolean(drill) || plan.date === today;
    // Before 9:15, and for a later day's plan, the plan is not in force yet.
    const inForce = Boolean(drill) || (isToday && phase !== "pre");
    const { records, damaged } = readCorrections();
    const corrections = inForce ? records.filter((record) => record.date === plan.date) : [];
    const last = corrections.at(-1);
    const current = last ? last.to : plan.base;
    const canCorrect = Boolean(drill) || (isToday && phase === "mid");
    let whyNot = null;
    if (!canCorrect) {
      if (!isToday) whyNot = `这是 ${monthDay(plan.date)} 的预案，到那天 9:15 之后才能放弃。`;
      else if (phase === "pre") whyNot = "9:15 开始才能放弃计划。";
      else if (phase === "unknown") whyNot = "交易日历缺失，按盘后处理，今天不能放弃计划。";
      else whyNot = "已经收盘，今天不能再放弃计划。";
    }
    let status = "preview";
    if (inForce) {
      if (current === null) status = "abandoned";
      else if (!last) status = "on-plan";
      else if (byOf(last) === "market") status = "market";
      else status = current === plan.base ? "on-plan" : "corrected";
    }
    const lastMarket = corrections.findLast((record) => byOf(record) === "market");
    return {
      time, phase, today, kind, problem: null, ledgerDay: book.lastDay, plan, changes: book.changes,
      isToday, corrections, damaged, allRecords: records,
      current, abandoned: current === null, status, canCorrect, whyNot,
      market: lastMarket ? { mode: lastMarket.to, stage: lastMarket.stage ?? null, because: lastMarket.because ?? null, since: lastMarket.at } : null,
    };
  }

  // Without a plan: the market's mode of today, as follow() last set it.
  const unplannedOf = (today) => (unplanned?.date === today
    ? { mode: unplanned.mode, stage: unplanned.stage, because: unplanned.because, since: unplanned.since } : null);

  function present(s) {
    const { plan } = s;
    return {
      servedAt: s.time.toISOString(),
      phase: s.phase,
      date: s.today,
      source: s.kind,
      problem: s.problem,
      ledgerDay: s.ledgerDay,
      // Without a plan the market's mode is the session's: outside it the page shows a close's reading.
      market: plan ? s.market ?? null : s.phase === "mid" ? unplannedOf(s.today) : null,
      plan: plan && {
        date: plan.date, isToday: s.isToday, frozenOn: plan.frozenOn,
        base: plan.base, current: s.current, abandoned: s.abandoned,
        status: s.status, canCorrect: s.canCorrect, whyNot: s.whyNot,
        allObserving: plan.playbooks.every((playbook) => playbook.status === "shadow"),
        modes: MODES.map((id) => ({
          id,
          name: modeName(id),
          budget: Math.round(plan.rows[id].reduce((sum, row) => sum + row.share, 0) * 1e6) / 1e6,
          playbooks: plan.rows[id].map(({ playbookId, share, reason }) => ({ id: playbookId, share, reason })),
        })),
        playbooks: plan.playbooks,
        corrections: s.corrections.map((record) => ({
          id: record.id, at: record.at, clock: CLOCK.format(new Date(record.at)), action: record.action, from: record.from, to: record.to,
          by: byOf(record), stage: record.stage ?? null,
        })),
        damaged: s.damaged,
        signals: plan.signals,
        changes: s.changes.slice(0, RECENT_CHANGES).map(wordChange),
      },
    };
  }

  const view = async () => present(await read());

  async function apply({ opId, action, to }) {
    const s = await read();
    const existing = (s.allRecords ?? readCorrections().records).find((record) => record.opId === opId);
    if (existing) {
      if (existing.action !== action || (action === "switch" && existing.to !== to))
        throw new LedgerError("OPERATION_CONFLICT", "这个操作标识已经记过另一次纠错，刷新页面后再试。");
      return { correction: existing, duplicate: true, view: present(s) };
    }
    if (!s.plan) throw refuse(s.problem?.message ?? "现在没有预案可以放弃。");
    if (!s.canCorrect) throw refuse(s.whyNot);
    if (s.abandoned) throw refuse("计划已经放弃了。");
    const correction = {
      id: randomUUID(), opId, at: s.time.toISOString(), date: s.plan.date, action, by: "owner",
      from: s.current, to: null, base: s.plan.base, frozenOn: s.plan.frozenOn, versionId: s.plan.versionId,
    };
    if (drill) drill.corrections.push(correction);
    else store.appendLine(FILE, correction);
    return { correction, duplicate: false, view: await view() };
  }
  /**
   * Records the owner's one correction, { opId, action: "abandon" }. Rejects
   * with LedgerError: INVALID_CORRECTION (anything else, a switch or a return
   * to the plan included: the mode is the market's), CORRECTION_REFUSED (not
   * in the session, no plan, or already given up) or OPERATION_CONFLICT (the
   * opId was used for another). The same operation sent again answers the
   * first record, `duplicate` true.
   */
  async function correct(input) {
    const checked = checkInput(input);
    const run = tail.then(() => apply(checked));
    tail = run.catch(() => {});
    return run;
  }

  async function followNow(stage, because, at, dataAt) {
    const nothing = { switched: false, to: null };
    const { phase, date: today, session } = getPhase(at);
    if (phase !== "mid" || !CONTINUOUS.has(session?.status) || CLOCK.format(at) < FOLLOW_FROM) return nothing;
    const mode = typeof stage === "string" && Object.hasOwn(STAGE_TO_MODE, stage) ? STAGE_TO_MODE[stage] : null;
    // A reading that cannot tell neither counts nor breaks the count.
    if (!mode) return nothing;
    // Figures read before 10:00 (Eastmoney silent since) are no look of the
    // session, and the same figures looked at again are not a second look.
    const seen = dataAt == null ? null : new Date(dataAt);
    if (seen) {
      if (!Number.isFinite(seen.getTime()) || getPhase(seen).date !== today || CLOCK.format(seen) < FOLLOW_FROM) return nothing;
      if (pending.date === today && pending.seen !== null && seen.getTime() <= pending.seen) return nothing;
    }
    if (pending.date !== today) pending = { date: today, mode, count: 0, seen: null };
    else if (pending.mode !== mode) pending = { ...pending, mode, count: 0 };
    pending.count += 1;
    if (seen) pending.seen = seen.getTime();
    if (pending.count < 2) return nothing;
    const s = await read();
    const why = typeof because === "string" ? because : null;
    if (s.plan) {
      if (!s.isToday || !s.canCorrect || s.abandoned || s.current === mode) return nothing;
      if (s.market && at.getTime() - Date.parse(s.market.since) < HOLD_MS) return nothing;
      const record = {
        id: randomUUID(), opId: randomUUID(), at: at.toISOString(), date: s.plan.date, action: "switch", by: "market",
        from: s.current, to: mode, stage, because: why, base: s.plan.base, frozenOn: s.plan.frozenOn, versionId: s.plan.versionId,
      };
      if (drill) drill.corrections.push(record);
      else store.appendLine(FILE, record);
      return { switched: true, to: mode };
    }
    const held = unplanned?.date === today ? unplanned : null;
    if (held?.mode === mode || (held && at.getTime() - Date.parse(held.since) < HOLD_MS)) return nothing;
    unplanned = { date: today, mode, stage, because: why, since: at.toISOString() };
    return { switched: true, to: mode };
  }
  /**
   * One look at the market: `stage` is the cycle reading's (cycle-reading.mjs,
   * null when it cannot tell), `because` its reason, `at` the time of the look,
   * `dataAt` when the figures it was read from were read (cycle-service.mjs):
   * figures from before 10:00, or no newer than the last look's, do not count.
   * Only in the continuous session from 10:00, and not once the plan is given
   * up. A mode other than the one in force is switched to when two looks in a
   * row read it and the last switch is at least thirty minutes old. With a
   * plan the switch is a correction by the market (in the drill's memory while
   * one is on); without one it is kept in memory only. Answers { switched, to }.
   */
  async function follow({ stage = null, because = null, at = now(), dataAt = null } = {}) {
    const run = tail.then(() => followNow(stage, because, at, dataAt));
    tail = run.catch(() => {});
    return run;
  }

  /**
   * Switches the drill on or off and answers the view after it. It takes its
   * turn with the corrections, so two requests to start make one drill.
   */
  async function setDrill(on) {
    if (typeof on !== "boolean") throw new RangeError("演练只能开或者关。");
    const run = tail.then(async () => {
      if (!on) endDrill();
      else if (!drill) {
        const { date, session } = getPhase(now());
        await startDrill(drillPlanDate(date, session));
      }
      return view();
    });
    tail = run.catch(() => {});
    return run;
  }

  // Why a signal's playbook has no budget in the row in force; null when it has.
  const reasonIn = (s, playbookId) =>
    s.abandoned
      ? (s.plan.playbooks.find((playbook) => playbook.id === playbookId)?.status === "shadow" ? "observing" : null)
      : s.plan.rows[s.current].find((row) => row.playbookId === playbookId)?.reason ?? null;
  const pricesOf = (quote) => {
    const priced = Boolean(quote) && !UNPRICED.has(quote.quality);
    const number = (key) => (priced && finite(quote[key]) ? quote[key] : null);
    return { last: number("last"), changePercent: number("changePercent"), low: number("low") };
  };
  const nameOf = (quote, code) => (typeof quote?.name === "string" && quote.name.trim() && quote.name !== code ? quote.name : code);
  const quotableCodes = (plan) => [...new Set(plan.signals.map((signal) => signal.code).filter(quotable))].slice(0, MAX_QUOTED);

  /**
   * The plan's signals with their prices: one request for the codes the quote
   * source takes, none for a drill (it has its own). Never rejects: without
   * prices the signals still list, `quoteState` "unavailable"; when the plan
   * itself cannot be read there are none to list.
   */
  async function signals() {
    let s;
    try {
      s = await read();
    } catch {
      return { servedAt: now().toISOString(), date: null, quoteState: "unavailable", signals: [] };
    }
    const answer = { servedAt: s.time.toISOString(), date: s.plan?.date ?? null, quoteState: null, signals: [] };
    if (!s.plan?.signals.length) return answer;
    let bySymbol = DRILL_QUOTES;
    if (s.kind === "drill") answer.quoteState = "drill";
    else {
      bySymbol = new Map();
      const codes = quotableCodes(s.plan);
      if (codes.length) {
        try {
          const response = await market.quotes(codes);
          answer.quoteState = typeof response?.cache?.state === "string" ? response.cache.state : "unavailable";
          if (answer.quoteState !== "unavailable")
            for (const quote of response.quotes ?? []) if (typeof quote?.symbol === "string") bySymbol.set(quote.symbol, quote);
        } catch {
          answer.quoteState = "unavailable";
        }
      }
    }
    answer.signals = s.plan.signals.map(({ signalId, code }) => {
      const quote = bySymbol.get(code);
      return { signalId, code, name: nameOf(quote, code), ...pricesOf(quote), quality: quote?.quality ?? null, qualityLabel: quote?.qualityLabel ?? null };
    });
    return answer;
  }

  /**
   * For the market board: `symbols`, the signal codes to quote with the
   * board's own, and rows(quoteOf), each signal as a board row with its
   * playbook, its buying condition, and a note saying where it stands under
   * the row in force. A drill gives no codes, prices its rows itself and marks
   * each as a drill's.
   */
  async function boardSignals() {
    const s = await read();
    if (!s.plan) return { symbols: [], rows: () => [] };
    const drilled = s.kind === "drill";
    const titles = new Map(s.plan.playbooks.map((playbook) => [playbook.id, playbook.title]));
    return {
      symbols: drilled ? [] : quotableCodes(s.plan),
      rows: (quoteOf) => s.plan.signals.map((signal) => {
        const quote = drilled ? DRILL_QUOTES.get(signal.code) : quoteOf(signal.code);
        const prices = pricesOf(quote);
        return {
          symbol: signal.code, name: nameOf(quote, signal.code), kind: "signal", last: prices.last, changePercent: prices.changePercent,
          quality: quote?.quality ?? null, qualityLabel: quote?.qualityLabel ?? null,
          drill: drilled,
          playbook: titles.get(signal.playbookId) ?? signal.playbookId,
          condition: conditionText(signal.entry),
          note: signalNote({ reason: reasonIn(s, signal.playbookId), abandoned: s.abandoned, entry: signal.entry, quote: prices }),
        };
      }),
    };
  }

  function driftLine() {
    try {
      const value = store.readJson(SETTINGS, {})?.driftAlertPercent;
      return finite(value) && value < 0 ? value : DRIFT_ALERT_PERCENT;
    } catch {
      return DRIFT_ALERT_PERCENT;
    }
  }
  /**
   * Whether the market page should ask if the plan still holds: in the
   * session, not given up, and the index down by the line or more.
   * { changePercent, threshold, mode, modeName, byMarket } (the mode in force,
   * and whether the market set it), or null. Never for a drill: the index is
   * real and the drill's plan is not.
   */
  async function driftAlert(changePercent) {
    if (!finite(changePercent)) return null;
    const s = await read();
    if (!s.plan || s.kind === "drill" || s.phase !== "mid" || !["on-plan", "market"].includes(s.status)) return null;
    const threshold = driftLine();
    return changePercent <= threshold ? { changePercent, threshold, mode: s.current, modeName: modeName(s.current), byMarket: s.status === "market" } : null;
  }

  // ---- the touch watch ----
  // In the session, once a minute, the resting orders of today's real plan
  // that have not been seen touched yet are quoted in one request. The first
  // look that finds the day's low at or under the limit is kept, with the
  // last look that did not (null when there was none since the workbench
  // started). Nothing is kept for an order never seen touched.
  const untouchedAt = new Map(); // signalId -> ISO time of the last look that saw it untouched
  let watchTimer = null;

  /** The first touch the watch kept for each signal of `date`: Map signalId -> { from, to }. */
  function touchesFor(date) {
    if (drill) return new Map(drill.touches.get(date) ?? []);
    const found = new Map();
    for (const record of store.readLines(TOUCHES).records) {
      if (record.date !== date || typeof record.signalId !== "string" || typeof record.to !== "string" || found.has(record.signalId)) continue;
      found.set(record.signalId, { from: typeof record.from === "string" ? record.from : null, to: record.to });
    }
    return found;
  }
  /** One look. Never rejects. */
  async function watchOnce() {
    try {
      const s = await read();
      if (s.kind !== "ledger" || !s.plan || !s.isToday || s.phase !== "mid") return;
      const seen = touchesFor(s.plan.date);
      const resting = s.plan.signals.filter((signal) => signal.entry.mode === "PASSIVE_LIMIT" && quotable(signal.code) && !seen.has(signal.signalId));
      if (!resting.length) return;
      const response = await market.quotes([...new Set(resting.map((signal) => signal.code))].slice(0, MAX_QUOTED));
      const at = s.time.toISOString();
      const bySymbol = new Map((response?.quotes ?? []).map((quote) => [quote?.symbol, quote]));
      for (const signal of resting) {
        const quote = bySymbol.get(signal.code);
        // Only a quote of today, not late, says anything about today's low.
        if (!quote || !["current", "close"].includes(quote.quality)) continue;
        const limit = signal.entry.limitCents / 100;
        const low = finite(quote.low) ? quote.low : finite(quote.last) ? quote.last : null;
        if (low === null) continue;
        if (low <= limit) {
          store.appendLine(TOUCHES, { date: s.plan.date, signalId: signal.signalId, code: signal.code, limitCents: signal.entry.limitCents, from: untouchedAt.get(signal.signalId) ?? null, to: at });
          untouchedAt.delete(signal.signalId);
        } else untouchedAt.set(signal.signalId, at);
      }
    } catch { /* the next look tries again */ }
  }
  function startWatch() {
    if (watchTimer !== null) return;
    const tick = async () => {
      await watchOnce();
      if (watchTimer !== null) watchTimer = timers.setTimeout(tick, WATCH_MS);
    };
    watchTimer = true;
    tick();
  }
  function stopWatch() {
    if (watchTimer !== null && watchTimer !== true) timers.clearTimeout(watchTimer);
    watchTimer = null;
  }

  /**
   * The ledger the evolution tab reads: the drill's while one is on, else the
   * owner's (kind "none" without one), with the corrections and touches kept
   * for it, and the clock and phase of this read.
   */
  async function ledgerSource() {
    const s = await read();
    const source = drill ? { kind: "drill", store: drill.dir, namespace: "main" }
      : evolution ? { kind: "ledger", store: evolution.store, namespace: evolution.namespace } : { kind: "none", store: null, namespace: null };
    return { ...source, time: s.time, phase: s.phase, today: s.today, corrections: readCorrections().records, touchesFor };
  }

  return {
    view, correct, follow, setDrill, signals, boardSignals, driftAlert, touchesFor, watchOnce, startWatch, stopWatch, ledgerSource,
    close() {
      stopWatch();
      endDrill();
    },
  };
}
