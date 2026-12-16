// When the naming model may run, and how its answers land.
//
// createLineModel keeps the daily cap: a count in the data store
// (line-model.json, { v: 1, date, runs, intraday, answers }, date = Beijing date, reset
// on a new day; a damaged record counts as a full day). Every call of
// runLines is a run and is counted before it starts, a retry too; a skipped
// request starts nothing and counts nothing. One request at a time per
// model: a second one while a run is going is skipped. Each try gets its own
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
import { buildNamingEvidence, decisionsOf } from "./line-naming.mjs";
import { lineCounts } from "./line-groups.mjs";
import { ROUND_WHY, lineOf } from "./line-ledger.mjs";
import { previousTradingDates } from "./market-calendar.mjs";

export const COUNT_FILE = "line-model.json";
const DAY_MS = 86_400_000;
const RECENT_DAYS = 5;
const OFF = "模型关着。";
const NO_LOGIN = "本项目的 Codex CLI 尚未登录。";
const BUSY = "上一轮还在跑。";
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
}) {
  let busy = false;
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
      return { run, output: result.output };
    } catch (error) {
      log(`${isAnswer ? "答案" : "起名"}的模型这一轮没成（${run}） ${Object.hasOwn(safeErrors, error?.code) ? error.code : "HARNESS_FAILED"}`);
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

  return {
    /**
     * Whether a request of this kind could start now, before any evidence is
     * built: the same checks as request, in the same order (busy, switch, cap,
     * login). { ok: true } or { ok: false, reason }; a "no" is kept as the last
     * answer, as a skipped request would be. It starts and counts nothing.
     */
    async ready(kind) {
      checkKind(kind);
      let reason = busy ? BUSY : !enabled ? OFF : capReason(kind, count());
      if (!reason) reason = (await configured()).reason ?? null;
      if (!reason) return { ok: true };
      finish(kind, { status: "skipped", reason });
      return { ok: false, reason };
    },
    async request({ kind, evidence }) {
      checkKind(kind);
      if (busy) return finish(kind, { status: "skipped", reason: BUSY });
      busy = true;
      try {
        return finish(kind, await requestNow(kind, evidence));
      } finally {
        busy = false;
      }
    },
    status() {
      const c = count();
      return { enabled, date: c.date, runs: c.runs, max: maxRunsPerDay, answers: c.answers, maxAnswers: maxAnswersPerDay, last };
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
 * live lines' names, the bound tags and the candidates' tags (two characters
 * or more, trimmed).
 */
export function namerWordsOf(themes, state, candidates) {
  const words = new Set(isList(themes).map((theme) => theme?.name));
  for (const line of state.lines.values()) if (line.mergedInto === null) words.add(line.name);
  for (const bound of state.tags.values()) words.add(bound.tag);
  for (const group of isList(candidates)) words.add(group?.tag);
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

// Strongest first: more limit-ups, then the longer leader streak.
const strength = (a, b) => (b.limitUpCount ?? 0) - (a.limitUpCount ?? 0) || (b.leader?.streak ?? 0) - (a.leader?.streak ?? 0);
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
  return {
    async name({ kind, date, at, candidates, state }) {
      if (!Array.isArray(candidates) || candidates.length === 0) return;
      // Nothing is gathered (news, rules) while the model could not run anyway.
      if (typeof model.ready === "function") {
        const ready = await model.ready(kind);
        if (!ready?.ok) {
          log(`起名这轮没用上模型（${kind === "intraday" ? "盘中" : "收盘后"}）：${ready?.reason}`);
          return;
        }
      }
      const evidence = buildNamingEvidence({
        date, at, state,
        candidates: [...candidates].sort(strength),
        recent: recent(date, state) ?? new Map(),
        members: membersOf(state),
        news: await gather("消息", () => news(date, { candidates, state })),
        rules: await gather("规矩", () => rules()),
      });
      const answer = await model.request({ kind, evidence });
      if (answer.status !== "done") {
        log(`起名这轮没用上模型（${kind === "intraday" ? "盘中" : "收盘后"}）：${answer.reason}`);
        return;
      }
      const decisions = decisionsOf(answer.output, evidence, { newId });
      // Each decision carries the model's own reason; which round it was stands in for one that has none.
      const why = kind === "intraday" ? ROUND_WHY.intraday : ROUND_WHY.close;
      // Filed under the day named, not the day the model ran (a review the morning after).
      const { refused } = await lines().decide(decisions, { by: "model", run: answer.run, why, day: date });
      for (const r of refused) log(`模型的决定账本没收（${answer.run}）：${r.reason}`);
    },
  };
}
