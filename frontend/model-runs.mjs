// What the naming/answer model (line-model.mjs) and the plan model
// (plan-model.mjs) share about their runs: the plain words for why a run did
// not come through, the clean-up of old run directories, an append-only runs
// file read once, whether the Codex CLI can be used now, and whether the
// machine slept during a run.
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { safeErrors } from "./analysis-service.mjs";

const DAY_MS = 86_400_000;
// The clock looked at this often during a run; further apart than SLEPT_MS, the machine slept (runs lived through naps of 28 s).
const WATCH_MS = 10_000, SLEPT_MS = 120_000;
const NO_LOGIN = "本项目的 Codex CLI 尚未登录。";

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
export const RUN_FAILED_WORDS = "运行出错";
export const runWords = (code) => RUN_WORDS[code] ?? RUN_FAILED_WORDS;

/**
 * Remove the run directories under `directory` older than keepDays (by
 * mtime). A missing directory is nothing to do; anything else is said with
 * `label` ("模型" → "旧的模型目录没清：…") and never thrown.
 */
export async function removeOldRuns({ directory, keepDays, now, log, label }) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") log(`旧的${label}目录没清：${error?.message ?? error}`);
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
      log(`旧的${label}目录 ${entry.name} 没删掉：${error?.message ?? error}`);
    }
  }
}

/**
 * An append-only runs file in the data store, read once: records() the lines
 * `isRun` accepts (a file that cannot be read is said and counts as empty);
 * append(record) adds one (a line that cannot be written is said, with the
 * record's run, and the run goes on). `label` begins the words said.
 */
export function createRunsLedger({ store, file, isRun, log, label }) {
  let runs = null;
  function records() {
    if (runs) return runs;
    try {
      runs = store.readLines(file).records.filter(isRun);
    } catch (error) {
      log(`${label}的流水读不出来：${error?.message ?? error}`);
      runs = [];
    }
    return runs;
  }
  function append(record) {
    try {
      const kept = records(); // read before the append, so the new line is not counted twice
      store.appendLine(file, record);
      kept.push(record);
    } catch (error) {
      log(`${label}这一轮的流水没记上（${record.run}）：${error?.message ?? error}`);
    }
  }
  return { records, append };
}

/** The Codex configuration, or why it cannot be used now: { config } | { reason }. */
export async function configuredOrReason(configure) {
  let config;
  try {
    config = await configure();
  } catch {
    config = { configured: false, code: "CONFIG_INVALID" };
  }
  if (config?.configured) return { config };
  return { reason: config?.code === "MISSING_CREDENTIAL" || !safeErrors[config?.code] ? NO_LOGIN : safeErrors[config.code] };
}

/**
 * Watch the clock during a run: `signal` is aborted once the machine has slept
 * (the run's connection is dead by then, and it would wait on it till its
 * deadline). stop() ends the watch.
 */
export function watchSleep({ now, timers }) {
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
  return {
    signal: slept.signal,
    stop() { if (watch !== null) timers.clearTimeout(watch); },
  };
}
