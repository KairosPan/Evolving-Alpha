// When a plan round may run the model, and for how long (design §7.4; plan rules 24–26).
//
// createPlanModel keeps the plan's own daily cap, apart from naming and
// answers: a count in the data store (plan-model.json, { v: 1, date, runs },
// date = Beijing date, reset on a new day; a damaged record counts as a full
// day). Every call of runPlan is a run and is counted before it starts, a
// retry too; a skipped request starts nothing and counts nothing.
//
// A round queues for the model lane (model-lane.mjs, shared with naming and
// answers) until its latest start (`startBy`), and holds it for its whole
// run, a retry included. Its budget is the time left to its deadline when it
// gets the lane, at most 180 s; under 1 s it does not run. A failed run is
// tried once more when the round allows it (`retry`; never the auction
// round), the cap allows it and there is still a second left to the
// deadline. Each try gets its own run id and directory (directory/<run>/,
// made by the runner, which writes evidence.json and plan.json there) and a
// line in plan-model-runs.jsonl; directories older than keepDays (by mtime)
// are removed at each request.
import { randomUUID } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { safeErrors } from "./analysis-service.mjs";
import { runHarnessPlan } from "./harness/runner.mjs";
import { RUN_WORDS } from "./line-model.mjs";
import { isRealDate } from "./line-naming.mjs";
import { createModelLane } from "./model-lane.mjs";
import { ROUNDS } from "./plan-contract.mjs";

export const PLAN_COUNT_FILE = "plan-model.json";
// One line a run the model made for a plan (a retry too), append-only:
//   { v: 1, at, day, round, run, ok, code, timeoutMs }
// `day`: the trading day the plan is for (the evidence's `date`), else the
// Beijing day it ran; `code`: why it did not come through (null when it did).
export const PLAN_RUNS_FILE = "plan-model-runs.jsonl";
export const MAX_PLAN_RUNS = 7;
const MAX_TIMEOUT_MS = 180_000;
const MIN_TIMEOUT_MS = 1000;
const DAY_MS = 86_400_000;
const OFF = "预案的模型关着。";
const NO_LOGIN = "本项目的 Codex CLI 尚未登录。";
const FULL = `今天预案已经跑满 ${MAX_PLAN_RUNS} 轮。`;
const TAKEN = "模型一直被占着。";
const TOO_LATE = "来不及了。";
const NOT_RUN = "模型这一轮没跑成。";
const RUN_FAILED_WORDS = "运行出错";

const BEIJING_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

/** LUNHUI_PLAN_MODEL: unset, "" or "on" → true; "off" → false; anything else is refused. */
export function parsePlanModelSwitch(value) {
  if (value === undefined || value === null || value === "" || value === "on") return true;
  if (value === "off") return false;
  throw new RangeError("LUNHUI_PLAN_MODEL 只能写 on 或 off。");
}

/** Why a run did not come through, in a few plain words (步数用完了, 超时了…); anything else is 运行出错. */
export const planRunWords = (code) => RUN_WORDS[code] ?? RUN_FAILED_WORDS;

const isDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());

export function createPlanModel({
  store,
  directory,
  lane,
  enabled = true,
  configure = loadAnalysisConfiguration,
  runPlan = runHarnessPlan,
  now = () => new Date(),
  newId = randomUUID,
  keepDays = 45,
  log = () => {},
}) {
  const modelLane = lane ?? createModelLane({ now });
  let last = null;
  const today = () => BEIJING_DATE.format(now());

  // Today's count. A record that cannot be read, or is badly shaped, counts
  // as a full day (written so, which a new day then resets). Said once.
  let toldUnreadable = false;
  function count() {
    const date = today();
    const full = (why) => {
      if (!toldUnreadable) {
        toldUnreadable = true;
        log(`预案模型的轮数记录读不懂，今天先按跑满算：${why}`);
      }
      const capped = { v: 1, date, runs: MAX_PLAN_RUNS };
      try { store.writeJson(PLAN_COUNT_FILE, capped); } catch { /* still counted as full */ }
      return capped;
    };
    let saved;
    try {
      saved = store.readJson(PLAN_COUNT_FILE, null);
    } catch (error) {
      return full(error?.message ?? error);
    }
    if (saved === null) return { v: 1, date, runs: 0 };
    if (saved?.v !== 1 || typeof saved.date !== "string") return full("格式不对");
    if (saved.date !== date) return { v: 1, date, runs: 0 };
    if (!Number.isSafeInteger(saved.runs) || saved.runs < 0) return full("轮数不对");
    return { v: 1, date, runs: saved.runs };
  }
  const capReason = () => (count().runs >= MAX_PLAN_RUNS ? FULL : null);

  async function removeOld() {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") log(`旧的预案运行目录没清：${error?.message ?? error}`);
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
        log(`旧的预案运行目录 ${entry.name} 没删掉：${error?.message ?? error}`);
      }
    }
  }

  // The runs file, read once; lines it cannot read are skipped.
  let runs = null;
  const isRun = (r) => r !== null && typeof r === "object" && r.v === 1 && typeof r.day === "string" && isRealDate(r.day) &&
    ROUNDS.includes(r.round) && typeof r.ok === "boolean";
  function runRecords() {
    if (runs) return runs;
    try {
      runs = store.readLines(PLAN_RUNS_FILE).records.filter(isRun);
    } catch (error) {
      log(`预案模型的流水读不出来：${error?.message ?? error}`);
      runs = [];
    }
    return runs;
  }
  // A run on record; a record that cannot be written is said and the run goes on.
  function note(round, evidence, run, code, timeoutMs) {
    const day = typeof evidence?.date === "string" && isRealDate(evidence.date) ? evidence.date : today();
    const record = { v: 1, at: now().toISOString(), day, round, run, ok: code === null, code, timeoutMs };
    try {
      const kept = runRecords(); // read before the append, so the new line is not counted twice
      store.appendLine(PLAN_RUNS_FILE, record);
      kept.push(record);
    } catch (error) {
      log(`预案模型这一轮的流水没记上（${run}）：${error?.message ?? error}`);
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

  // The time left to the deadline as a budget, at most 180 s; null under 1 s.
  function budgetTo(deadline) {
    const left = Math.min(MAX_TIMEOUT_MS, Math.floor(deadline.getTime() - now().getTime()));
    return left < MIN_TIMEOUT_MS ? null : left;
  }

  // One try: counted first; { run, output } or { run, error }.
  async function attempt({ round, evidence, auctionOn, bookIds }, config, timeoutMs) {
    const c = count();
    store.writeJson(PLAN_COUNT_FILE, { ...c, runs: c.runs + 1 });
    const run = String(newId());
    try {
      const result = await runPlan({
        evidence,
        runDirectory: join(directory, run),
        timeoutMs,
        model: config.runtime?.model,
        auctionOn,
        bookIds,
      });
      const ok = result?.output !== undefined;
      note(round, evidence, run, ok ? null : "HARNESS_INCOMPLETE", timeoutMs);
      return ok ? { run, output: result.output } : { run, error: { code: "HARNESS_INCOMPLETE" } };
    } catch (error) {
      const code = Object.hasOwn(safeErrors, error?.code) ? error.code : "HARNESS_FAILED";
      log(`预案的模型这一轮没成（${run}） ${code}`);
      note(round, evidence, run, code, timeoutMs);
      return { run, error: { code } };
    }
  }

  const failed = (tried) => {
    const code = tried.error?.code ?? "HARNESS_FAILED";
    return { status: "failed", run: tried.run, reason: safeErrors[code] ?? NOT_RUN, code };
  };

  async function runHeld(request, config) {
    const { round, deadline, retry } = request;
    // The cap again: other rounds may have run while this one waited.
    const blocked = capReason();
    if (blocked) return { status: "skipped", reason: blocked };
    const timeoutMs = budgetTo(deadline);
    if (timeoutMs === null) return { status: "skipped", reason: TOO_LATE };
    const first = await attempt(request, config, timeoutMs);
    if (first.output !== undefined) return { status: "done", run: first.run, output: first.output };
    // Once more, when the round allows it (never the auction round), the cap allows it and a second is left.
    if (retry !== true || round === "auction" || capReason()) return failed(first);
    const again = budgetTo(deadline);
    if (again === null) return failed(first);
    const second = await attempt(request, config, again);
    if (second.output !== undefined) return { status: "done", run: second.run, output: second.output };
    return failed(second);
  }

  async function requestNow(request) {
    const { round, evidence, startBy } = request;
    await removeOld();
    if (!enabled) return { status: "skipped", reason: OFF };
    const blocked = capReason();
    if (blocked) return { status: "skipped", reason: blocked };
    const { config, reason } = await configured();
    if (reason) return { status: "skipped", reason };
    if (evidence?.size?.over === true) {
      log(`预案证据有 ${Math.ceil(evidence.size.bytes / 1024)} KB，超过这一轮（${round}）的 ${Math.round(evidence.size.budget / 1024)} KB`);
    }
    if (now().getTime() >= startBy.getTime()) return { status: "skipped", reason: TOO_LATE };
    const release = await modelLane.wait(`plan-${round}`, { until: startBy });
    if (!release) return { status: "skipped", reason: TAKEN };
    try {
      return await runHeld(request, config);
    } finally {
      release();
    }
  }

  return {
    /**
     * Run the model for one plan round. `evidence` is the round's frozen
     * evidence (its `round` must be `round`); `startBy` the latest start
     * (the lane is waited for until then); `deadline` when the plan must be
     * in; `retry` whether a failed run may be tried once more; `auctionOn`
     * and `bookIds` go to the runner's check. Resolves to
     * { status: "done", run, output } | { status: "skipped", reason } |
     * { status: "failed", run, reason, code }.
     */
    async request({ round, evidence, startBy, deadline, retry = false, auctionOn = true, bookIds } = {}) {
      if (!ROUNDS.includes(round)) throw new TypeError(`plan model round must be one of ${ROUNDS.join(", ")}`);
      if (evidence?.round !== round) throw new TypeError("plan model evidence is for another round");
      if (!isDate(startBy) || !isDate(deadline)) throw new TypeError("plan model request needs startBy and deadline Dates");
      const answer = await requestNow({ round, evidence, startBy, deadline, retry, auctionOn, bookIds });
      last = { at: now().toISOString(), round, status: answer.status, reason: answer.reason ?? null };
      return answer;
    },
    status() {
      const c = count();
      return { enabled, date: c.date, runs: c.runs, max: MAX_PLAN_RUNS, last };
    },
    /**
     * How the plan runs for trading day `day` went, from the runs file:
     * { day, today, tried, ok, failed, rounds: { close|pre|auction|midday: { tried, ok } },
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
        const words = planRunWords(r.code);
        if (!reasons.includes(words)) reasons.push(words);
      }
      const all = tally(of);
      return {
        day, today: day === today(), ...all, failed: all.tried - all.ok,
        rounds: Object.fromEntries(ROUNDS.map((round) => [round, tally(of.filter((r) => r.round === round))])),
        reasons, lastOk: of.length ? of.at(-1).ok : null,
      };
    },
  };
}
