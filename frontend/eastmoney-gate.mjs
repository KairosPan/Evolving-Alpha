// One gate for every request to Eastmoney's pool pages (limit-up, limit-down,
// 炸板, yesterday's limit-ups). Those pages stop answering this machine when
// it asks too often (2026-12-08, about four a minute), whoever asks. So:
// - the requests go one at a time, at most three in any minute;
// - after any failure or time-out every pool request waits out a cool-down
//   instead of asking again.
// What the gate knows is kept in a file, so a restart does not forget a
// cool-down or the minute's count, and two workbenches on one machine count
// together.

const FILE = "pool-gate.json";
const COOL_MS = 600_000;
const MAX_ASKS = 3;
const WINDOW_MS = 60_000;
// Waits for room in the minute before giving up; another process may take the room first.
const MAX_WAITS = 2;

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The gate's file in a store (`getStore` is called at each read and write);
 * `file` names it, for a second source's gate kept apart from Eastmoney's.
 */
export const poolGateStateIn = (getStore, file = FILE) => ({
  read: () => getStore().readJson(file, null),
  write: (saved) => getStore().writeJson(file, saved),
});

/**
 * run(task) calls `task` when its turn comes and the minute has room, and
 * passes on what it answers. It rejects without asking, with code
 * POOL_COOLING while the gate cools, and with code POOL_BUSY when the minute
 * stays full after waiting. A task that fails starts the cool-down and its
 * error is passed on. coolingUntil() is the end of the cool-down in force, or
 * null.
 *
 * `state` ({ read, write }) is where the asks and the cool-down are kept; it
 * is read before every answer, so another process's asks and failures count
 * here too. A state that cannot be read or written does not stop the gate:
 * it goes on with what it has in memory.
 */
export function createPoolGate({
  now = () => new Date(),
  coolMs = COOL_MS,
  maxAsks = MAX_ASKS,
  windowMs = WINDOW_MS,
  state = null,
  sleep = realSleep,
  // The source, in its error messages.
  name = "东方财富",
} = {}) {
  let asks = [];
  let coolUntil = 0;
  let queue = Promise.resolve();
  const time = () => now().getTime();

  function load(at) {
    let saved = null;
    try {
      saved = state?.read() ?? null;
    } catch { /* what is in memory stands */ }
    if (saved?.v === 1 && Array.isArray(saved.asks)) {
      asks = saved.asks.filter(finite);
      // A cool-down cannot end later than one that starts now.
      coolUntil = finite(saved.coolUntil) && saved.coolUntil > 0 ? Math.min(saved.coolUntil, at + coolMs) : 0;
    }
    asks = asks.filter((t) => t <= at && at - t < windowMs).sort((a, b) => a - b);
  }
  function save() {
    try {
      state?.write({ v: 1, asks, coolUntil });
    } catch { /* kept in memory all the same */ }
  }
  const cooling = () => Object.assign(new Error(`${name}没回应，先停一会儿。`), { code: "POOL_COOLING" });

  async function ask(task) {
    for (let waits = 0; ; waits++) {
      const at = time();
      load(at);
      if (at < coolUntil) throw cooling();
      if (asks.length < maxAsks) {
        asks.push(at);
        save();
        break;
      }
      if (waits >= MAX_WAITS)
        throw Object.assign(new Error(`${name}这一分钟问够了，稍后再看。`), { code: "POOL_BUSY" });
      await sleep(asks[0] + windowMs - at);
    }
    try {
      return await task();
    } catch (error) {
      load(time());
      coolUntil = time() + coolMs;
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
    coolingUntil() {
      const at = time();
      load(at);
      return at < coolUntil ? new Date(coolUntil) : null;
    },
  };
}
