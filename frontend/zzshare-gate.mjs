// One gate for every request to zzshare (api.zizizaizai.com: the 开盘啦口径
// limit-up reasons, and later its Tonghuashun concept boards). It is a third
// party's open interface, asked anonymously; the gate keeps the asks polite
// and never works around a refusal:
// - one ask at a time, at least 3.5 seconds apart (the spacing measured on
//   2026-12-17, when 31 asks went through without a refusal);
// - at most 40 asks a Beijing day;
// - any failure (no connection, time-out, a status other than 200, a wrong
//   `code`, a wrong shape) cools the gate for 30 minutes;
// - three failures in a Beijing day stop it until the next day;
// - a 406 is taken as a fault of ours (the request is not what the source
//   wants): it stops the gate for the rest of the day.
// What the gate knows is kept in a file in the cache directory, so a restart
// does not forget it and two workbenches on one machine count together.

const FILE = "zzshare-gate.json";
const HOUR_MS = 3_600_000;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The Beijing calendar date of an instant (the machine runs on New York time).
const beijingDay = (ms) => new Date(ms + 8 * HOUR_MS).toISOString().slice(0, 10);

/** The gate's file in a store (`getStore` is called at each read and write). */
export const zzshareGateStateIn = (getStore, file = FILE) => ({
  read: () => getStore().readJson(file, null),
  write: (saved) => getStore().writeJson(file, saved),
});

/**
 * run(task) calls `task` when its turn comes, and passes on what it answers.
 * Without asking it rejects with code ZZ_COOLING (in a cool-down), ZZ_DAY_FULL
 * (the day's asks are used) or ZZ_STOPPED (stopped for the day). A task that
 * fails counts a failure, starts the cool-down, and its error is passed on.
 * status() is { day, asks, failures, coolUntil, stopped, lastAt }.
 */
export function createZzshareGate({
  now = () => new Date(),
  state = null,
  sleep = realSleep,
  spacingMs = 3500,
  maxPerDay = 40,
  coolMs = 30 * 60_000,
  maxFailures = 3,
  name = "zzshare",
} = {}) {
  let held = { day: null, asks: 0, failures: 0, coolUntil: 0, stopped: false, lastAt: 0 };
  let queue = Promise.resolve();
  const time = () => now().getTime();

  // The saved state, read before every answer, as of the Beijing day of `at`.
  function load(at) {
    let saved = null;
    try { saved = state?.read() ?? null; } catch { /* what is in memory stands */ }
    if (saved?.v === 1) {
      held = {
        day: typeof saved.day === "string" ? saved.day : null,
        asks: count(saved.asks),
        failures: count(saved.failures),
        // A cool-down cannot end later than one that starts now.
        coolUntil: finite(saved.coolUntil) && saved.coolUntil > 0 ? Math.min(saved.coolUntil, at + coolMs) : 0,
        stopped: saved.stopped === true,
        lastAt: finite(saved.lastAt) && saved.lastAt <= at ? saved.lastAt : 0,
      };
    }
    const day = beijingDay(at);
    if (held.day !== day) held = { ...held, day, asks: 0, failures: 0, stopped: false };
  }
  function save() {
    try { state?.write({ v: 1, ...held }); } catch { /* kept in memory all the same */ }
  }
  const refuse = (code, message) => Object.assign(new Error(message), { code });

  async function ask(task) {
    let at = time();
    load(at);
    if (held.stopped) throw refuse("ZZ_STOPPED", `${name}今天停了，明天再问。`);
    if (at < held.coolUntil) throw refuse("ZZ_COOLING", `${name}没回应，先停一会儿。`);
    if (held.asks >= maxPerDay) throw refuse("ZZ_DAY_FULL", `${name}今天问够了 ${maxPerDay} 次。`);
    const wait = held.lastAt + spacingMs - at;
    if (wait > 0) {
      await sleep(wait);
      at = time();
      load(at);
      // Another process may have asked, failed or used the day meanwhile.
      if (held.stopped) throw refuse("ZZ_STOPPED", `${name}今天停了，明天再问。`);
      if (at < held.coolUntil) throw refuse("ZZ_COOLING", `${name}没回应，先停一会儿。`);
      if (held.asks >= maxPerDay) throw refuse("ZZ_DAY_FULL", `${name}今天问够了 ${maxPerDay} 次。`);
    }
    held.asks += 1;
    held.lastAt = at;
    save();
    try {
      return await task();
    } catch (error) {
      const end = time();
      load(end);
      held.failures += 1;
      held.coolUntil = end + coolMs;
      if (held.failures >= maxFailures || error?.status === 406) held.stopped = true;
      save();
      throw error;
    }
  }

  return {
    run(task) {
      const turn = queue.then(() => ask(task));
      queue = turn.catch(() => {});
      return turn;
    },
    status() {
      const at = time();
      load(at);
      return { ...held, coolUntil: at < held.coolUntil ? held.coolUntil : null };
    },
  };
}
