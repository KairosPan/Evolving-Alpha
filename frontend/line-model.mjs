// When the naming model may run, and how its answers land.
//
// createLineModel keeps the daily cap: a count in the data store
// (line-model.json, { v: 1, date, runs, intraday, answers }, date = Beijing date, reset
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
// createNamer asks the model whether it could run now (ready), and only then
// builds the evidence, asks the model, and hands the answer to the lines
// service as decisions by "model" with the run id that produced it.
import { randomUUID } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { safeErrors } from "./analysis-service.mjs";
import { runHarnessAnswer, runHarnessLines } from "./harness/runner.mjs";
import { buildNamingEvidence, decisionsOf, isRealDate } from "./line-naming.mjs";
import { lineCounts } from "./line-groups.mjs";
import { ROUND_WHY, lineOf } from "./line-ledger.mjs";
import { previousTradingDates } from "./market-calendar.mjs";
import { createModelLane } from "./model-lane.mjs";

export const COUNT_FILE = "line-model.json";
// One line a run the model made (a retry too), append-only:
//   { v: 1, at, day, kind: "intraday"|"close"|"answer", run, ok, code }
// `day`: the trading day the run's evidence is about (its `date`), else the
// Beijing day it ran; `code`: why it did not come through (null when it did).
// Read by roundsOf(day), for the page to say how the model's day went.
export const RUNS_FILE = "line-model-runs.jsonl";
// Why a run did not come through, in a few plain words; anything else is 运行出错.
export const RUN_WORDS = Object.freeze({
  HARNESS_BUDGET_EXCEEDED: "步数用完了",
  HARNESS_TIMEOUT: "超时了",
  HARNESS_RATE_LIMITED: "被限流或额度不够",
  HARNESS_AUTH_FAILED: "登录失效了",
  HARNESS_INCOMPLETE: "没交出答案",
  HARNESS_OUTPUT_LIMIT: "写得太长",
  INVALID_ANALYSIS: "没过校验",
  INVALID_MODEL: "模型设置不对",
  INVALID_CONTEXT: "证据不对",
});
const RUN_FAILED_WORDS = "运行出错";
const DAY_MS = 86_400_000;
const RECENT_DAYS = 5;
const OFF = "模型关着。";
const NO_LOGIN = "本项目的 Codex CLI 尚未登录。";
const BUSY = "上一轮还在跑。";
const AUCTION_KEPT = "09:20–09:30 留给竞价后那一轮。";
const NOT_RUN = "模型这一轮没跑成。";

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
  keepDays = 45,
  log = () => {},
  lane = createModelLane({ now }),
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
      const capped = { v: 1, date, runs: maxRunsPerDay, intraday: maxIntradayPerDay, answers: maxAnswersPerDay };
      try { store.writeJson(COUNT_FILE, capped); } catch { /* still counted as full */ }
      return capped;
    };
    let saved;
    try {
      saved = store.readJson(COUNT_FILE, null);
    } catch (error) {
      return full(error?.message ?? error);
    }
    if (saved === null) return { v: 1, date, runs: 0, intraday: 0, answers: 0 };
    const isCount = (x) => Number.isSafeInteger(x) && x >= 0;
    if (saved?.v !== 1 || typeof saved.date !== "string") return full("格式不对");
    if (saved.date !== date) return { v: 1, date, runs: 0, intraday: 0, answers: 0 };
    if (!isCount(saved.runs) || !isCount(saved.intraday)) return full("轮数不对");
    // A record from before the answers were counted has no `answers`: zero, not damaged.
    const answers = saved.answers === undefined ? 0 : saved.answers;
    if (!isCount(answers)) return full("答案次数不对");
    return { v: 1, date, runs: saved.runs, intraday: saved.intraday, answers };
  }

  // Why a run of this kind may not start now, or null.
  function capReason(kind, c) {
    if (kind === "answer") return c.answers >= maxAnswersPerDay ? `今天答案已经跑满 ${maxAnswersPerDay} 次。` : null;
    if (c.runs >= maxRunsPerDay) return `今天模型已经跑满 ${maxRunsPerDay} 轮。`;
    if (kind === "intraday" && c.intraday >= maxIntradayPerDay) return `今天盘中起名已经 ${maxIntradayPerDay} 轮。`;
    return null;
  }

  async function removeOld() {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") log(`旧的模型目录没清：${error?.message ?? error}`);
      return;
    }
    const cutoff = now().getTime() - keepDays * DAY_MS;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      try {
        const info = await lstat(path);
        if (info.isDirectory() && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
      } catch (error) {
        log(`旧的模型目录 ${entry.name} 没删掉：${error?.message ?? error}`);
      }
    }
  }

  const finish = (kind, answer) => {
    last = { at: now().toISOString(), kind, status: answer.status, reason: answer.reason ?? null };
    return answer;
  };

  // The runs file, read once; lines it cannot read are skipped.
  let runs = null;
  const isRun = (r) => r !== null && typeof r === "object" && r.v === 1 && typeof r.day === "string" && isRealDate(r.day) &&
    ["intraday", "close", "answer"].includes(r.kind) && typeof r.ok === "boolean";
  function runRecords() {
    if (runs) return runs;
    try {
      runs = store.readLines(RUNS_FILE).records.filter(isRun);
    } catch (error) {
      log(`模型的流水读不出来：${error?.message ?? error}`);
      runs = [];
    }
    return runs;
  }
  // A run on record; a record that cannot be written is said and the run goes on.
  function note(kind, evidence, run, code) {
    const day = typeof evidence?.date === "string" && isRealDate(evidence.date) ? evidence.date : today();
    const record = { v: 1, at: now().toISOString(), day, kind, run, ok: code === null, code };
    try {
      const kept = runRecords(); // read before the append, so the new line is not counted twice
      store.appendLine(RUNS_FILE, record);
      kept.push(record);
    } catch (error) {
      log(`模型这一轮的流水没记上（${run}）：${error?.message ?? error}`);
    }
  }

  async function attempt(kind, evidence, config) {
    const c = count();
    const blocked = capReason(kind, c);
    if (blocked) return { blocked };
    const isAnswer = kind === "answer";
    store.writeJson(COUNT_FILE, isAnswer
      ? { ...c, answers: c.answers + 1 }
      : { ...c, runs: c.runs + 1, intraday: c.intraday + (kind === "intraday" ? 1 : 0) });
    const run = String(newId());
    try {
      const result = await (isAnswer ? runAnswer : runLines)({
        evidence,
        runDirectory: join(directory, run),
        model: config.runtime?.model,
      });
      note(kind, evidence, run, result?.output !== undefined ? null : "HARNESS_INCOMPLETE");
      return { run, output: result?.output };
    } catch (error) {
      const code = Object.hasOwn(safeErrors, error?.code) ? error.code : "HARNESS_FAILED";
      log(`${isAnswer ? "答案" : "起名"}的模型这一轮没成（${run}） ${code}`);
      note(kind, evidence, run, code);
      return { run, error };
    }
  }

  // The configuration, or why it cannot be used ({ config } | { reason }).
  async function configured() {
    let config;
    try {
      config = await configure();
    } catch {
      config = { configured: false, code: "CONFIG_INVALID" };
    }
    if (config?.configured) return { config };
    return { reason: config?.code === "MISSING_CREDENTIAL" || !safeErrors[config?.code] ? NO_LOGIN : safeErrors[config.code] };
  }

  async function requestNow(kind, evidence) {
    await removeOld();
    if (!enabled) return { status: "skipped", reason: OFF };
    const blocked = capReason(kind, count());
    if (blocked) return { status: "skipped", reason: blocked };
    const { config, reason } = await configured();
    if (reason) return { status: "skipped", reason };
    const first = await attempt(kind, evidence, config);
    if (first.output !== undefined) return { status: "done", run: first.run, output: first.output };
    // Once more, if today's cap (runs, or answers for an answer) allows it.
    const second = await attempt(kind, evidence, config);
    if (second.blocked) return { status: "failed", run: first.run, reason: safeErrors[first.error?.code] ?? NOT_RUN };
    if (second.output !== undefined) return { status: "done", run: second.run, output: second.output };
    return { status: "failed", run: second.run, reason: safeErrors[second.error?.code] ?? NOT_RUN };
  }

  const checkKind = (kind) => {
    if (kind !== "intraday" && kind !== "close" && kind !== "answer") throw new TypeError("line model request kind must be intraday, close or answer");
  };
  const laneKind = (kind) => (kind === "answer" ? "answer" : "lines");
  // Why the lane turns this kind down now, in words, or null.
  const laneWords = (kind) => {
    const why = lane.refusal(laneKind(kind));
    return why === null ? null : why === "auction-only" ? AUCTION_KEPT : BUSY;
  };

  return {
    /**
     * Whether a request of this kind could start now, before any evidence is
     * built: the same checks as request, in the same order (busy, switch, cap,
     * login). { ok: true } or { ok: false, reason }; a "no" is kept as the last
     * answer, as a skipped request would be. It starts and counts nothing.
     */
    async ready(kind) {
      checkKind(kind);
      // Busy is said apart: a round turned down only because the lane was taken (or kept for
      // the auction round) may be asked again soon.
      const taken = laneWords(kind);
      if (taken) {
        finish(kind, { status: "skipped", reason: taken });
        return { ok: false, reason: taken, busy: true };
      }
      let reason = !enabled ? OFF : capReason(kind, count());
      if (!reason) reason = (await configured()).reason ?? null;
      if (!reason) return { ok: true };
      finish(kind, { status: "skipped", reason });
      return { ok: false, reason };
    },
    async request({ kind, evidence }) {
      checkKind(kind);
      const release = lane.tryHold(laneKind(kind));
      if (!release) return finish(kind, { status: "skipped", reason: laneWords(kind) ?? BUSY, busy: true });
      try {
        return finish(kind, await requestNow(kind, evidence));
      } finally {
        release();
      }
    },
    status() {
      const c = count();
      return { enabled, date: c.date, runs: c.runs, max: maxRunsPerDay, answers: c.answers, maxAnswers: maxAnswersPerDay, last };
    },
    /**
     * How the model's runs about trading day `day` went, from the runs file:
     * { day, today, tried, ok, failed, naming: { tried, ok }, answers: { tried, ok },
     *   reasons: plain words of the failed ones (newest first, each once), lastOk: the last run's, null without one }.
     * @throws {TypeError} when `day` is not a real YYYY-MM-DD day
     */
    roundsOf(day) {
      if (typeof day !== "string" || !isRealDate(day)) throw new TypeError("roundsOf needs a real YYYY-MM-DD day");
      const of = runRecords().filter((r) => r.day === day);
      const tally = (list) => ({ tried: list.length, ok: list.filter((r) => r.ok).length });
      const reasons = [];
      for (const r of [...of].reverse()) {
        if (r.ok) continue;
        const words = RUN_WORDS[r.code] ?? RUN_FAILED_WORDS;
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
