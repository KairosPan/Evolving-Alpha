// One cool-down for every request to Eastmoney's pool pages (limit-up,
// limit-down, 炸板, yesterday's limit-ups). Those pages stop answering this
// machine when it asks too often (2026-12-08, about four a minute); after
// any failure or time-out every pool request waits out the cool-down
// instead of asking again. Kept in memory: one process, one gate.
const COOL_MS = 600_000;

/**
 * run(task) calls `task` unless the gate is cooling, when it rejects at once
 * with code POOL_COOLING and asks nothing. A task that fails starts the
 * cool-down and its error is passed on; one that succeeds changes nothing.
 * coolingUntil() is the end of the cool-down in force, or null.
 */
export function createPoolGate({ now = () => new Date(), coolMs = COOL_MS } = {}) {
  let until = -Infinity;
  const time = () => now().getTime();
  return {
    async run(task) {
      if (time() < until)
        throw Object.assign(new Error("东方财富没回应，先停一会儿。"), { code: "POOL_COOLING" });
      try {
        return await task();
      } catch (error) {
        until = time() + coolMs;
        throw error;
      }
    },
    coolingUntil: () => (time() < until ? new Date(until) : null),
  };
}
