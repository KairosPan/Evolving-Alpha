// One gate for every read of the daily-bar source. The source cuts this
// machine off (HTTP 501, for about 40 minutes) once it has answered some fifty
// requests in a short while, whoever in the workbench asked: the theme board,
// a leader's daily K, an analysis run, a second workbench on another port. So
// the reads are counted in one place, and after a refusal nothing is sent at
// all until the cool-down is over. What the gate knows is kept in a file, so a
// restart does not start the count again and two workbenches on one machine
// count together.

const FILE = "daily-gate.json";
// Forty an hour, all readers together. Cut-offs seen: on about the 50th
// request within four minutes (2026-12-07 morning), and at 50-odd within half
// an hour (the same afternoon: 40 in one round, the rest daily K reads).
const MAX_READS = 40;
const WINDOW_MS = 3_600_000;
// A cut-off seen in the morning was over 39 minutes later; reads sent during
// it are refused too and may keep it going.
const COOLDOWN_MS = 2_400_000;

const finite = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * The gate's file in a store (`getStore` is called at each read and write);
 * `file` names it, for a second source's gate kept apart from Tencent's.
 */
export const gateStateIn = (getStore, file = FILE) => ({
  read: () => getStore().readJson(file, null),
  write: (saved) => getStore().writeJson(file, saved),
});

/**
 * @param {object} [options]
 * @param {number} [options.maxReads] reads admitted within `windowMs`
 * @param {number} [options.cooldownMs] how long nothing is admitted after refuse()
 * @param {() => number} [options.now] the clock, in milliseconds
 * @param {{read: () => object|null, write: (saved: object) => void}} [options.state]
 * where the count is kept. Read before every answer, so another process's
 * reads and refusals count here too. A state that cannot be read or written
 * does not stop the gate: it goes on with what it has in memory.
 *
 * admit() answers { ok: true } and counts the read, or { ok: false, reason:
 * "refused" | "budget", until } (the time from which a read may be admitted
 * again) and counts nothing. refuse() is for the source answering with an HTTP
 * error. status() is { reads, refusedUntil }.
 */
export function createDailyBarGate({ maxReads = MAX_READS, windowMs = WINDOW_MS, cooldownMs = COOLDOWN_MS, now = Date.now, state = null } = {}) {
  if (!Number.isInteger(maxReads) || maxReads < 1 || ![windowMs, cooldownMs].every((ms) => finite(ms) && ms > 0))
    throw new RangeError("日线总闸的额度和时长必须是正数。");
  let reads = [];
  let refusedUntil = 0;

  // The file is the count when it can be read; reads outside the window are dropped.
  function load(time) {
    let saved = null;
    try {
      saved = state?.read() ?? null;
    } catch { /* what is in memory stands */ }
    if (saved?.v === 1 && Array.isArray(saved.reads)) {
      reads = saved.reads.filter(finite);
      // A cool-down cannot end later than one that starts now.
      refusedUntil = finite(saved.refusedUntil) && saved.refusedUntil > 0 ? Math.min(saved.refusedUntil, time + cooldownMs) : 0;
    }
    reads = reads.filter((at) => at <= time && time - at < windowMs).sort((a, b) => a - b);
  }
  function save() {
    try {
      state?.write({ v: 1, reads, refusedUntil });
    } catch { /* counted in memory all the same */ }
  }

  return {
    admit() {
      const time = now();
      load(time);
      if (time < refusedUntil) return { ok: false, reason: "refused", until: refusedUntil };
      if (reads.length >= maxReads) return { ok: false, reason: "budget", until: reads[0] + windowMs };
      reads.push(time);
      save();
      return { ok: true };
    },
    refuse() {
      const time = now();
      load(time);
      refusedUntil = time + cooldownMs;
      save();
    },
    status() {
      load(now());
      return { reads: reads.length, refusedUntil };
    },
  };
}
