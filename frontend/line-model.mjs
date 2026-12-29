// When the naming model may run, and how its answers land.
//
// createLineModel keeps the daily cap: a count in the data store
// (line-model.json, { v: 1, date, runs, intraday, answers, taught }, date = Beijing date, reset
// on a new day; a damaged record counts as a full day). Every call of
// runLines is a run and is counted before it starts, a retry too; a skipped
// request starts nothing and counts nothing. One model run at a time: a
// request holds the model lane (model-lane.mjs, shared with the plan rounds)
// for its whole run; one that cannot take it at once (another run going or
// waiting, or 09:20–09:30 kept for the post-auction round) is skipped as
// busy, to be asked again later. Each try gets its own
// run id and directory (directory/<run>/, made by the runner, which writes
// evidence.json and output.json there);
// directories older than keepDays (by mtime) are removed at each request.
//
// Three kinds ask for a line's answer (runAnswer), and all count as answers:
//   "answer"  the evening round: does not queue, tried once more when it fails;
//   "teach"   a line judged again right after the owner taught it: queues for
//             the lane, asked once, and has a cap of its own too (taught);
//   "cold"    a line gone quiet, judged for the day of its answer on show: queues,
//             asked once.
// An answer never delays a plan round: it has until PLAN_LEAD_MS before the
// next round's latest start, or the auction round's opening (planAhead), half an hour without one, and does
// not start with less than MIN_ANSWER_MS of that left (looked at before every
// start, the second try's and after queueing too). Then, and when a plan
// round holds the lane or the auction window keeps it, the request is
// "waiting": nothing ran, ask again later. An answer the machine slept
// through is ended at the wake, as one out of time.
//
// createNamer asks the model whether it could run now (ready), and only then
// builds the evidence, asks the model, and hands the answer to the lines
// service as decisions by "model" with the run id that produced it.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { safeErrors } from "./analysis-service.mjs";
import { runHarnessAnswer, runHarnessLines } from "./harness/runner.mjs";
import { buildNamingEvidence, decisionsOf, isRealDate } from "./line-naming.mjs";
import { lineCounts } from "./line-groups.mjs";
import { ROUND_WHY, lineOf } from "./line-ledger.mjs";
import { previousTradingDates } from "./market-calendar.mjs";
import { createModelLane } from "./model-lane.mjs";
import { configuredOrReason, createRunsLedger, removeOldRuns, runWords, watchSleep } from "./model-runs.mjs";

export const COUNT_FILE = "line-model.json";
// One line a run the model made (a retry too), append-only:
//   { v: 1, at, day, kind: "intraday"|"close"|"answer", run, ok, code, taught? }
// `day`: the trading day the run's evidence is about (its `date`), else the
// Beijing day it ran; `code`: why it did not come through (null when it did);
// `taught`: true on a "teach" run, which the day's rounds leave out.
// Read by roundsOf(day), for the page to say how the model's day went.
export const RUNS_FILE = "line-model-runs.jsonl";
const RECENT_DAYS = 5;
const OFF = "模型关着。";
const BUSY = "上一轮还在跑。";
const AUCTION_KEPT = "09:20–09:30 留给竞价后那一轮。";
const PLAN_FIRST = "排在预案后面。";
const TAKEN = "模型一直被占着。";
const NOT_RUN = "模型这一轮没跑成。";
const ANSWER_KINDS = new Set(["answer", "teach", "cold"]);
// Those that wait their turn for the lane, and are asked only once.
const QUEUED = new Set(["teach", "cold"]);
const MAX_ANSWER_MS = 30 * 60_000, PLAN_LEAD_MS = 30_000, MIN_ANSWER_MS = 5 * 60_000, QUEUE_MS = 12 * 60_000;

const BEIJING_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

/** LUNHUI_LINES_MODEL: unset, "" or "on" → true; "off" → false; anything else is refused. */
export function parseLinesModelSwitch(value) {
  if (value === undefined || value === null || value === "" || value === "on") return true;
  if (value === "off") return false;
  throw new RangeError("LUNHUI_LINES_MODEL 只能写 on 或 off。");
}

export function createLineModel({
  store,
  directory,
  enabled = true,
  configure = loadAnalysisConfiguration,
  runLines = runHarnessLines,
  runAnswer = runHarnessAnswer,
  now = () => new Date(),
  newId = randomUUID,
  maxRunsPerDay = 8,
  maxIntradayPerDay = 3,
  maxAnswersPerDay = 12,
  maxTaughtPerDay = 4,
  keepDays = 45,
  log = () => {},
  timers = globalThis,
  lane = createModelLane({ now, timers }),
  // The time to leave the next plan round after an instant (plan-times.mjs): (at: Date) → Date, or null when none is to come.
  planAhead = () => null,
}) {
  let last = null;
  const today = () => BEIJING_DATE.format(now());

  // Today's count. A record that cannot be read, or is badly shaped, counts
  // as a full day (written so, which a new day then resets): the cap is never
  // lifted by a damaged file. Said once.
  let toldUnreadable = false;
  function count() {
    const date = today();
    const full = (why) => {
      if (!toldUnreadable) {
        toldUnreadable = true;
        log(`模型的轮数记录读不懂，今天先按跑满算：${why}`);
      }
      const capped = { v: 1, date, runs: maxRunsPerDay, intraday: maxIntradayPerDay, answers: maxAnswersPerDay, taught: maxTaughtPerDay };
      try { store.writeJson(COUNT_FILE, capped); } catch { /* still counted as full */ }
      return capped;
    };
    let saved;
    try {
      saved = store.readJson(COUNT_FILE, null);
    } catch (error) {
      return full(error?.message ?? error);
    }
    if (saved === null) return { v: 1, date, runs: 0, intraday: 0, answers: 0, taught: 0 };
    const isCount = (x) => Number.isSafeInteger(x) && x >= 0;
    if (saved?.v !== 1 || typeof saved.date !== "string") return full("格式不对");
    if (saved.date !== date) return { v: 1, date, runs: 0, intraday: 0, answers: 0, taught: 0 };
    if (!isCount(saved.runs) || !isCount(saved.intraday)) return full("轮数不对");
    // A record from before the answers (or the taught ones) were counted has no such number: zero, not damaged.
    const answers = saved.answers === undefined ? 0 : saved.answers;
    if (!isCount(answers)) return full("答案次数不对");
    const taught = saved.taught === undefined ? 0 : saved.taught;
    if (!isCount(taught)) return full("重判次数不对");
    return { v: 1, date, runs: saved.runs, intraday: saved.intraday, answers, taught };
  }

  // Why a run of this kind may not start now, or null.
  function capReason(kind, c) {
    if (ANSWER_KINDS.has(kind)) {
      if (c.answers >= maxAnswersPerDay) return `今天答案已经跑满 ${maxAnswersPerDay} 次。`;
      return kind === "teach" && c.taught >= maxTaughtPerDay ? `今天重判已经 ${maxTaughtPerDay} 次。` : null;
    }
    if (c.runs >= maxRunsPerDay) return `今天模型已经跑满 ${maxRunsPerDay} 轮。`;
    if (kind === "intraday" && c.intraday >= maxIntradayPerDay) return `今天盘中起名已经 ${maxIntradayPerDay} 轮。`;
    return null;
  }

  // How long an answer starting now may run, or null when too little is left before the next plan round.
  function answerTime() {
    const at = now();
    const plan = planAhead(at);
    const left = plan === null ? MAX_ANSWER_MS : Math.min(MAX_ANSWER_MS, plan.getTime() - PLAN_LEAD_MS - at.getTime());
    return left < MIN_ANSWER_MS ? null : left;
  }

  const removeOld = () => removeOldRuns({ directory, keepDays, now, log, label: "模型" });

  const finish = (kind, answer) => {
    last = { at: now().toISOString(), kind, status: answer.status, reason: answer.reason ?? null };
    return answer;
  };

  // The runs file, read once; lines it cannot read are skipped.
  const isRun = (r) => r !== null && typeof r === "object" && r.v === 1 && typeof r.day === "string" && isRealDate(r.day) &&
    ["intraday", "close", "answer"].includes(r.kind) && typeof r.ok === "boolean";
  const ledger = createRunsLedger({ store, file: RUNS_FILE, isRun, log, label: "模型" });
  const runRecords = ledger.records;
  // A run on record; a record that cannot be written is said and the run goes on.
  function note(kind, evidence, run, code) {
    const day = typeof evidence?.date === "string" && isRealDate(evidence.date) ? evidence.date : today();
    ledger.append({ v: 1, at: now().toISOString(), day, kind: ANSWER_KINDS.has(kind) ? "answer" : kind, run, ok: code === null, code, ...(kind === "teach" ? { taught: true } : {}) });
  }

  // One try, counted first: { run, output } | { run, error }, or, with nothing started, { blocked } (the cap) | { waiting }.
  async function attempt(kind, evidence, config) {
    const c = count();
    const blocked = capReason(kind, c);
    if (blocked) return { blocked };
    const isAnswer = ANSWER_KINDS.has(kind);
    const timeoutMs = isAnswer ? answerTime() : undefined;
    if (timeoutMs === null) return { waiting: true };
    store.writeJson(COUNT_FILE, isAnswer
      ? { ...c, answers: c.answers + 1, taught: c.taught + (kind === "teach" ? 1 : 0) }
      : { ...c, runs: c.runs + 1, intraday: c.intraday + (kind === "intraday" ? 1 : 0) });
    const run = String(newId());
    const slept = isAnswer ? watchSleep({ now, timers }) : null;
    try {
      const result = await (isAnswer ? runAnswer : runLines)({
        evidence,
        runDirectory: join(directory, run),
        model: config.runtime?.model,
        ...(slept ? { timeoutMs, signal: slept.signal } : {}),
      });
      note(kind, evidence, run, result?.output !== undefined ? null : "HARNESS_INCOMPLETE");
      return { run, output: result?.output };
    } catch (thrown) {
      const asleep = slept?.signal.aborted === true;
      const error = asleep ? { code: "HARNESS_TIMEOUT" } : thrown;
      const code = Object.hasOwn(safeErrors, error?.code) ? error.code : "HARNESS_FAILED";
      log(`${isAnswer ? "答案" : "起名"}的模型这一轮没成（${run}） ${code}${asleep ? "（电脑中途睡过，连接断了）" : ""}`);
      note(kind, evidence, run, code);
      return { run, error };
    } finally {
      slept?.stop();
    }
  }

  // The configuration, or why it cannot be used ({ config } | { reason }).
  const configured = () => configuredOrReason(configure);

  // Whether a run of this kind may start, the lane apart: { config }, or { refused } (the switch, the cap, the login, then the plan ahead).
  async function admit(kind) {
    const reason = !enabled ? OFF : capReason(kind, count());
    if (reason) return { refused: { status: "skipped", reason } };
    const { config, reason: unusable } = await configured();
    if (unusable) return { refused: { status: "skipped", reason: unusable } };
    if (ANSWER_KINDS.has(kind) && answerTime() === null) return { refused: { status: "waiting", reason: PLAN_FIRST } };
    return { config };
  }

  // With the lane held.
  async function runHeld(kind, evidence, config) {
    const first = await attempt(kind, evidence, config);
    if (first.blocked) return { status: "skipped", reason: first.blocked };
    if (first.waiting) return { status: "waiting", reason: PLAN_FIRST };
    if (first.output !== undefined) return { status: "done", run: first.run, output: first.output };
    const failed = (tried) => ({ status: "failed", run: tried.run, reason: safeErrors[tried.error?.code] ?? NOT_RUN });
    if (QUEUED.has(kind)) return failed(first);
    // Once more, if today's cap (runs, or answers for an answer) and the plan ahead allow it.
    const second = await attempt(kind, evidence, config);
    if (second.blocked || second.waiting) return failed(first);
    if (second.output !== undefined) return { status: "done", run: second.run, output: second.output };
    return failed(second);
  }

  // Runs with the lane taken at once, or why it was not.
  async function requestAtOnce(kind, evidence) {
    const release = lane.tryHold(laneKind(kind));
    if (!release) return laneRefusal(kind) ?? { status: "skipped", reason: BUSY, busy: true };
    try {
      await removeOld();
      const { config, refused } = await admit(kind);
      return refused ?? await runHeld(kind, evidence, config);
    } finally {
      release();
    }
  }

  const planHolds = () => lane.holder()?.kind.startsWith("plan-") === true;

  // Runs when its turn for the lane comes; one that could not run anyway does not queue.
  async function requestQueued(kind, evidence, started) {
    await removeOld();
    const { config, refused } = await admit(kind);
    if (refused) return refused;
    const release = await lane.wait(laneKind(kind), { until: new Date(now().getTime() + QUEUE_MS) });
    // Behind a plan round it is asked again later; behind anything else it had its time.
    if (!release) return planHolds() ? { status: "waiting", reason: PLAN_FIRST } : { status: "skipped", reason: TAKEN };
    try {
      started?.();
      return await runHeld(kind, evidence, config);
    } finally {
      release();
    }
  }

  const checkKind = (kind) => {
    if (kind !== "intraday" && kind !== "close" && !ANSWER_KINDS.has(kind)) throw new TypeError("line model request kind must be intraday, close, answer, teach or cold");
  };
  const laneKind = (kind) => (ANSWER_KINDS.has(kind) ? "answer" : "lines");
  // Why the lane turns this kind down now, as a request's answer, or null.
  // An answer waits for a plan round (the lane held by one, or kept for the
  // auction round); anything else is busy, to be asked again soon.
  const laneRefusal = (kind) => {
    const why = lane.refusal(laneKind(kind));
    if (why === null) return null;
    const kept = why === "auction-only";
    if (kind === "answer" && (kept || planHolds())) return { status: "waiting", reason: kept ? AUCTION_KEPT : PLAN_FIRST };
    return { status: "skipped", reason: kept ? AUCTION_KEPT : BUSY, busy: true };
  };

  return {
    /**
     * Whether a request of this kind could start now, before any evidence is
     * built: the same checks as request, in the same order (the lane, switch,
     * cap, login, the plan ahead); those that queue ("teach", "cold") are not
     * asked about the lane. { ok: true } or { ok: false, reason }, with
     * busy: true when only the lane was taken (worth asking again soon) or
     * wait: true when a plan round goes first; a "no" is kept as the last
     * answer, as a request's would be. It starts and counts nothing.
     */
    async ready(kind) {
      checkKind(kind);
      const refused = (QUEUED.has(kind) ? null : laneRefusal(kind)) ?? (await admit(kind)).refused;
      if (!refused) return { ok: true };
      finish(kind, refused);
      return { ok: false, reason: refused.reason, ...(refused.busy ? { busy: true } : {}), ...(refused.status === "waiting" ? { wait: true } : {}) };
    },
    /**
     * Run the model: { status: "done", run, output } | { status: "failed", run,
     * reason } | { status: "skipped", reason, busy? } | { status: "waiting", reason }
     * (a plan round goes first: nothing ran, ask again later). One that queues
     * calls `started` when the lane is its own.
     */
    async request({ kind, evidence }, { started } = {}) {
      checkKind(kind);
      return finish(kind, await (QUEUED.has(kind) ? requestQueued(kind, evidence, started) : requestAtOnce(kind, evidence)));
    },
    /** Whether a plan round goes before an answer as things stand: on the lane, ahead in its queue, or too near. */
    planFirst: () => lane.planFirst("answer") || answerTime() === null,
    status() {
      const c = count();
      return { enabled, date: c.date, runs: c.runs, max: maxRunsPerDay, answers: c.answers, maxAnswers: maxAnswersPerDay, last };
    },
    /**
     * How the model's runs about trading day `day` went, from the runs file:
     * { day, today, tried, ok, failed, naming: { tried, ok }, answers: { tried, ok },
     *   reasons: plain words of the failed ones (newest first, each once), lastOk: the last run's, null without one }.
     * The runs right after the owner taught something are left out: this is how the day's own rounds went.
     * @throws {TypeError} when `day` is not a real YYYY-MM-DD day
     */
    roundsOf(day) {
      if (typeof day !== "string" || !isRealDate(day)) throw new TypeError("roundsOf needs a real YYYY-MM-DD day");
      const of = runRecords().filter((r) => r.day === day && r.taught !== true);
      const tally = (list) => ({ tried: list.length, ok: list.filter((r) => r.ok).length });
      const reasons = [];
      for (const r of [...of].reverse()) {
        if (r.ok) continue;
        const words = runWords(r.code);
        if (!reasons.includes(words)) reasons.push(words);
      }
      const all = tally(of);
      return {
        day, today: day === today(), ...all, failed: all.tried - all.ok,
        naming: tally(of.filter((r) => r.kind !== "answer")), answers: tally(of.filter((r) => r.kind === "answer")),
        reasons, lastOk: of.length ? of.at(-1).ok : null,
      };
    },
  };
}

/**
 * Limit-ups per line on the last RECENT_DAYS closed trading days before `date`,
 * from the day book: Map<lineId, [{ date, limitUps }]>, newest day first. A day
 * not kept, or kept without reasons, is left out; a line appears only when it
 * had a limit-up on one of the days. The server passes
 * `(date, state) => recentLimitUps({ dayBook, date, state })` to createNamer.
 */
export function recentLimitUps({ dayBook, date, state, previousTradingDatesImpl = previousTradingDates, days = RECENT_DAYS }) {
  const out = new Map();
  if (!dayBook) return out;
  const kept = dayBook.days();
  const counted = [];
  for (const day of previousTradingDatesImpl(date, days)) {
    if (!dayBook.reasonsOf(day) || !kept.get(day)) continue;
    counted.push({ day, counts: lineCounts(kept.get(day).up, state) });
  }
  const ids = new Set(counted.flatMap(({ counts }) => [...counts.keys()]));
  for (const id of ids) out.set(id, counted.map(({ day, counts }) => ({ date: day, limitUps: counts.get(id) ?? 0 })));
  return out;
}

const isList = (value) => (Array.isArray(value) ? value : []);
const trimmedName = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * The names of the stocks on each line's themes, merges followed, each once:
 * Map<lineId, string[]>. Only the theme list is read (never the holdings).
 */
export function lineMembersOf(themes, state) {
  const out = new Map();
  for (const theme of isList(themes)) {
    const line = lineOf(state, state.themes.get(theme?.id)?.lineId);
    if (!line) continue;
    const names = out.get(line.id) ?? [];
    for (const member of [...isList(theme.cores), ...isList(theme.followers)]) {
      const name = trimmedName(member?.name);
      if (name && !names.includes(name)) names.push(name);
    }
    out.set(line.id, names);
  }
  return out;
}

/**
 * The words a flash must mention to reach the namer: the themes' names, the
 * live lines' names, the bound tags and the candidates' tags (a family's
 * all, and the neighbours handed with them; two characters or more, trimmed).
 */
export function namerWordsOf(themes, state, candidates) {
  const words = new Set(isList(themes).map((theme) => theme?.name));
  for (const line of state.lines.values()) if (line.mergedInto === null) words.add(line.name);
  for (const bound of state.tags.values()) words.add(bound.tag);
  for (const group of isList(candidates)) {
    words.add(group?.tag);
    // A family's other tags and the neighbours handed with it.
    for (const tag of isList(group?.tags)) words.add(tag);
    for (const near of isList(group?.neighbors)) words.add(near?.tag);
  }
  return [...new Set([...words].map(trimmedName).filter((word) => [...word].length >= 2))];
}

/**
 * The news the namer reads: the KOLs' posts, and the flashes that mention one
 * of `words` (a flash kept only because it names a held stock stays out),
 * with only the fields handed on.
 */
export function namerNewsOf(items, words) {
  const mentions = (item) => words.some((word) => String(item.title ?? "").includes(word) || String(item.summary ?? "").includes(word));
  return isList(items)
    .filter((item) => item?.kind === "kol" || (item?.kind === "flash" && mentions(item)))
    .map(({ kind, time, source, title, summary, url }) => ({ kind, time, source, title, summary, url }));
}

// Strongest first: more stocks reached, more limit-ups, then the longer leader streak.
// A candidate handed with its neighbours goes by the stocks it reaches with them (line-neighbors.mjs).
const reachOf = (g) => (Number.isFinite(g.reach) ? g.reach : g.limitUpCount ?? 0);
// One handed early (not over the bar on its own) comes after the ones that are, so it never pushes one of them past the round's eight.
const strength = (a, b) => (a.early === true) - (b.early === true) || reachOf(b) - reachOf(a) || (b.limitUpCount ?? 0) - (a.limitUpCount ?? 0) || (b.leader?.streak ?? 0) - (a.leader?.streak ?? 0);
const shortLineId = () => randomUUID().replaceAll("-", "").slice(0, 12);

export function createNamer({
  model,
  lines,
  news = async () => [],
  rules = async () => [],
  recent = () => new Map(),
  // The names of the stocks on each line's themes: (state) => Map<lineId, string[]>.
  members = () => new Map(),
  newId = shortLineId,
  log = () => {},
}) {
  async function gather(what, fn) {
    try {
      const value = await fn();
      return Array.isArray(value) ? value : [];
    } catch (error) {
      log(`起名用的${what}没取到：${error?.message ?? error}`);
      return [];
    }
  }
  function membersOf(state) {
    try {
      const value = members(state);
      return value instanceof Map ? value : new Map();
    } catch (error) {
      log(`起名用的线上股票没取到：${error?.message ?? error}`);
      return new Map();
    }
  }
  const when = (kind) => (kind === "intraday" ? "盘中" : "收盘后");
  return {
    /**
     * Name the candidates. Resolves to how the round went: { status: "none" }
     * (nothing to name), "skipped" (the model would not run: off, no login,
     * the day's cap), "busy" (another run was going: worth asking again),
     * "failed" (the model ran and did not come through) or "done", with the
     * model's reason and run id where there are.
     */
    async name({ kind, date, at, candidates, state, others = [] }) {
      if (!Array.isArray(candidates) || candidates.length === 0) return { status: "none" };
      // Nothing is gathered (news, rules) while the model could not run anyway.
      if (typeof model.ready === "function") {
        const ready = await model.ready(kind);
        if (!ready?.ok) {
          log(`起名这轮没用上模型（${when(kind)}）：${ready?.reason}`);
          return { status: ready?.busy === true ? "busy" : "skipped", reason: ready?.reason ?? null };
        }
      }
      const evidence = buildNamingEvidence({
        date, at, state,
        // The regular ones strongest first; the new words after them, in the order given.
        candidates: [...candidates.filter((g) => !g?.newWord).sort(strength), ...candidates.filter((g) => g?.newWord)],
        recent: recent(date, state) ?? new Map(),
        members: membersOf(state),
        news: await gather("消息", () => news(date, { candidates, state })),
        rules: await gather("规矩", () => rules()),
        others: Array.isArray(others) ? others : [],
      });
      const answer = await model.request({ kind, evidence });
      if (answer.status !== "done") {
        log(`起名这轮没用上模型（${when(kind)}）：${answer.reason}`);
        if (answer.status === "failed") return { status: "failed", run: answer.run ?? null, reason: answer.reason ?? null };
        return { status: answer.busy === true ? "busy" : "skipped", reason: answer.reason ?? null };
      }
      const decisions = decisionsOf(answer.output, evidence, { newId });
      // Each decision carries the model's own reason; which round it was stands in for one that has none.
      const why = kind === "intraday" ? ROUND_WHY.intraday : ROUND_WHY.close;
      // Filed under the day named, not the day the model ran (a review the morning after).
      const { refused } = await lines().decide(decisions, { by: "model", run: answer.run, why, day: date });
      for (const r of refused) log(`模型的决定账本没收（${answer.run}）：${r.reason}`);
      return { status: "done", run: answer.run };
    },
  };
}
