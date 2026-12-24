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
// run, a retry included. It has all the time left to its deadline when it gets
// the lane (the owner, 2026-12-24: no limits; one plan took 330 s to write on
// 2026-12-21 and the 180 s it then had threw it away); under 1 s it does not
// run. A run the machine slept through has a dead connection and would wait on
// it till the deadline: it is stopped at the wake, as a run out of time. A
// failed run is
// tried once more when the round allows it (`retry`; never the auction
// round), the cap allows it and there is still a second left to the
// deadline. Each try gets its own run id and directory (directory/<run>/,
// made by the runner, which writes evidence.json and plan.json there) and a
// line in plan-model-runs.jsonl; directories older than keepDays (by mtime)
// are removed at each request.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { safeErrors } from "./analysis-service.mjs";
import { beijing } from "./exchange-rules.mjs";
import { runHarnessPlan } from "./harness/runner.mjs";
import { isRealDate } from "./line-naming.mjs";
import { createModelLane } from "./model-lane.mjs";
import { configuredOrReason, createRunsLedger, removeOldRuns, runWords } from "./model-runs.mjs";
import { ROUNDS } from "./plan-contract.mjs";

export const PLAN_COUNT_FILE = "plan-model.json";
// One line a run the model made for a plan (a retry too), append-only:
//   { v: 1, at, day, round, run, ok, code, timeoutMs }
// `day`: the trading day the plan is for (the evidence's `date`), else the
// Beijing day it ran; `code`: why it did not come through (null when it did).
export const PLAN_RUNS_FILE = "plan-model-runs.jsonl";
export const MAX_PLAN_RUNS = 7;
const MIN_TIMEOUT_MS = 1000;
// The clock looked at this often during a run; further apart than SLEPT_MS, the machine slept (runs lived through naps of 28 s).
const WATCH_MS = 10_000, SLEPT_MS = 120_000;
const OFF = "预案的模型关着。";
const FULL = `今天预案已经跑满 ${MAX_PLAN_RUNS} 轮。`;
const TAKEN = "模型一直被占着。";
const TOO_LATE = "来不及了。";
const NOT_RUN = "模型这一轮没跑成。";
const UNCOUNTED = "预案的轮数记不上，这一轮先不跑。";
/** Skips that say nothing about the round itself (the lane was held, the count could not be written): it may be asked again. */
export const PASSING_SKIPS = Object.freeze([TAKEN, UNCOUNTED]);
// A failure of the model run itself (the harness, its time, the check of its plan) may be tried again;
// one turned down before the model was reached (INVALID_CONTEXT, INVALID_TIMEOUT, RUN_DIRECTORY_EXISTS…) gives the same twice.
const retried = (code) => typeof code === "string" && (code.startsWith("HARNESS_") || code === "INVALID_ANALYSIS");

/** LUNHUI_PLAN_MODEL: unset, "" or "on" → true; "off" → false; anything else is refused. */
export function parsePlanModelSwitch(value) {
  if (value === undefined || value === null || value === "" || value === "on") return true;
  if (value === "off") return false;
  throw new RangeError("LUNHUI_PLAN_MODEL 只能写 on 或 off。");
}

/** Why a run did not come through, in a few plain words (步数用完了, 超时了…); anything else is 运行出错. */
export const planRunWords = runWords;

const isDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());

export function createPlanModel({
  store,
  directory,
  lane,
  enabled = true,
  configure = loadAnalysisConfiguration,
  runPlan = runHarnessPlan,
  now = () => new Date(),
  timers = globalThis,
  newId = randomUUID,
  keepDays = 45,
  log = () => {},
}) {
  const modelLane = lane ?? createModelLane({ now });
  let last = null;
  const today = () => beijing(now()).date;

  // Today's count. A record that cannot be read, or is badly shaped, counts
  // as a full day (written so, which a new day then resets). Said once.
  let toldUnreadable = false;
  let toldUncounted = null; // the day the count could not be written was said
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

  const removeOld = () => removeOldRuns({ directory, keepDays, now, log, label: "预案运行" });

  // The runs file, read once; lines it cannot read are skipped.
  const isRun = (r) => r !== null && typeof r === "object" && r.v === 1 && typeof r.day === "string" && isRealDate(r.day) &&
    ROUNDS.includes(r.round) && typeof r.ok === "boolean";
  const ledger = createRunsLedger({ store, file: PLAN_RUNS_FILE, isRun, log, label: "预案模型" });
  const runRecords = ledger.records;
  // A run on record; a record that cannot be written is said and the run goes on.
  function note(round, evidence, run, code, timeoutMs) {
    const day = typeof evidence?.date === "string" && isRealDate(evidence.date) ? evidence.date : today();
    ledger.append({ v: 1, at: now().toISOString(), day, round, run, ok: code === null, code, timeoutMs });
  }

  // The configuration, or why it cannot be used ({ config } | { reason }).
  const configured = () => configuredOrReason(configure);

  // The time left to the deadline; null under 1 s.
  function budgetTo(deadline) {
    const left = Math.floor(deadline.getTime() - now().getTime());
    return left < MIN_TIMEOUT_MS ? null : left;
  }

  // One try: counted first; { run, output }, { run, error: { code, retry } }, or { uncounted } when the count cannot be written.
  async function attempt({ round, evidence, auctionOn, bookIds }, config, timeoutMs) {
    const c = count();
    try {
      store.writeJson(PLAN_COUNT_FILE, { ...c, runs: c.runs + 1 });
    } catch (error) {
      // Said once a day: the plan rounds may ask again at every look of the window.
      if (toldUncounted !== c.date) {
        toldUncounted = c.date;
        log(`预案模型的轮数没记上，这一轮不跑：${error?.message ?? error}`);
      }
      return { uncounted: true };
    }
    const run = String(newId());
    const slept = new AbortController();
    let seen = now().getTime(), watch = null;
    const look = () => {
      const at = now().getTime();
      if (at - seen > SLEPT_MS) return slept.abort();
      seen = at;
      watch = timers.setTimeout(look, WATCH_MS);
      watch?.unref?.();
    };
    look();
    try {
      const result = await runPlan({
        evidence,
        runDirectory: join(directory, run),
        timeoutMs,
        signal: slept.signal,
        model: config.runtime?.model,
        auctionOn,
        bookIds,
      });
      const ok = result?.output !== undefined;
      note(round, evidence, run, ok ? null : "HARNESS_INCOMPLETE", timeoutMs);
      return ok ? { run, output: result.output } : { run, error: { code: "HARNESS_INCOMPLETE", retry: true } };
    } catch (error) {
      const raw = slept.signal.aborted ? "HARNESS_TIMEOUT" : typeof error?.code === "string" ? error.code : null;
      const code = Object.hasOwn(safeErrors, raw) ? raw : "HARNESS_FAILED";
      log(`预案的模型这一轮没成（${run}） ${raw ?? code}${slept.signal.aborted ? "（电脑中途睡过，连接断了）" : ""}`);
      note(round, evidence, run, code, timeoutMs);
      // Only what the model run itself went through is tried again: the harness and the check of its plan.
      return { run, error: { code, retry: retried(raw) } };
    } finally {
      if (watch !== null) timers.clearTimeout(watch);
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
    if (first.uncounted) return { status: "skipped", reason: UNCOUNTED };
    if (first.output !== undefined) return { status: "done", run: first.run, output: first.output };
    // Once more, when the round allows it (never the auction round), the failure is the run's own,
    // the cap allows it and a second is left.
    if (retry !== true || round === "auction" || !first.error.retry || capReason()) return failed(first);
    const again = budgetTo(deadline);
    if (again === null) return failed(first);
    const second = await attempt(request, config, again);
    if (second.uncounted) return failed(first);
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
    const size = evidence?.size;
    if (size?.over === true && Number.isFinite(size.bytes) && Number.isFinite(size.budget)) {
      log(`预案证据有 ${Math.ceil(size.bytes / 1024)} KB，超过这一轮（${round}）的 ${Math.round(size.budget / 1024)} KB`);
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
