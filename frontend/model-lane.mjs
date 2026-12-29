// One model run at a time, for naming, answers and plan rounds.
//
// A run holds the lane from start to end and gives it back with the release
// function it was handed. tryHold takes the lane only when it is free and
// nobody who could take it is waiting (naming and answers use it: turned down,
// they keep their own retries). wait queues: on a release the lane goes
// straight to the oldest waiter allowed to start then; one still waiting at
// its `until` gets null. Nothing is ever taken from a run already going.
//
// On a day the plan rounds run (`reserved`, from the server: rounds on and a
// trading day), from 09:20:00 to 09:29:59 Beijing only the post-auction plan
// round ("plan-auction") may start; the others keep their place in the queue
// and get their turn from 09:30:00. A run started before 09:20 keeps the lane.
// On any other day the window keeps nothing back.
// The machine clock is US Eastern: every time here is read in Beijing.

export const AUCTION_ONLY = Object.freeze(["09:20:00", "09:30:00"]); // [from, to)

const KINDS = new Set(["lines", "answer", "plan-close", "plan-pre", "plan-auction", "plan-midday"]);
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const BEIJING_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });

const checkKind = (kind) => {
  if (!KINDS.has(kind)) throw new TypeError(`model lane kind must be one of ${[...KINDS].join(", ")}`);
};
const inAuctionOnly = (date) => {
  const time = BEIJING_TIME.format(date);
  return time >= AUCTION_ONLY[0] && time < AUCTION_ONLY[1];
};
// Today's 09:30:00 Beijing, as an instant (Beijing keeps no summer time).
const auctionOnlyEnds = (date) => {
  const day = Math.floor((date.getTime() + BEIJING_OFFSET_MS) / 86_400_000) * 86_400_000;
  const [h, m, s] = AUCTION_ONLY[1].split(":").map(Number);
  return day - BEIJING_OFFSET_MS + ((h * 60 + m) * 60 + s) * 1000;
};

/**
 * reserved(at: Date) → whether the auction window holds on the day of `at`
 * (default: every day — a lane built without the server's word keeps it).
 */
export function createModelLane({ now = () => new Date(), timers = globalThis, reserved = () => true } = {}) {
  let held = null; // { kind, since } while a run holds the lane
  const queue = []; // [{ kind, resolve, timer }], oldest first
  let wakeTimer = null; // to 09:30:00, while waiters are kept back by the auction window

  const kept = (at) => {
    if (!inAuctionOnly(at)) return false;
    try {
      return reserved(at) === true;
    } catch {
      return true; // a day that cannot be told is kept for the auction round
    }
  };
  const mayStart = (kind, at) => kind === "plan-auction" || !kept(at);

  function take(kind) {
    const token = { kind, since: now().toISOString() };
    held = token;
    let given = false;
    return function release() {
      if (given) return;
      given = true;
      if (held === token) held = null;
      dispatch();
    };
  }

  // Hand a free lane to the oldest waiter allowed to start now; if all of them
  // are kept back by the auction window, look again at 09:30:00.
  function dispatch() {
    if (held !== null || queue.length === 0) return;
    const at = now();
    const index = queue.findIndex((w) => mayStart(w.kind, at));
    if (index === -1) {
      if (wakeTimer === null) {
        const delay = Math.max(0, auctionOnlyEnds(at) - at.getTime());
        wakeTimer = timers.setTimeout(() => { wakeTimer = null; dispatch(); }, delay);
        wakeTimer?.unref?.();
      }
      return;
    }
    const [waiter] = queue.splice(index, 1);
    if (waiter.timer !== null) timers.clearTimeout(waiter.timer);
    waiter.resolve(take(waiter.kind));
  }

  /** Why `kind` could not take the lane now: "busy", "auction-only", or null. */
  function refusal(kind) {
    checkKind(kind);
    dispatch(); // a waiter the clock has just let through goes first
    if (held !== null) return "busy";
    const at = now();
    if (!mayStart(kind, at)) return "auction-only";
    if (queue.some((w) => mayStart(w.kind, at))) return "busy";
    return null;
  }

  return {
    /** Whether a run holds the lane. */
    busy: () => held !== null,
    /** The run holding the lane, { kind, since }, or null. */
    holder: () => (held === null ? null : { ...held }),
    refusal,
    /** Whether a plan round goes before `kind` as things stand: it holds the lane, came to the queue first, or has the window kept for it. Changes nothing. */
    planFirst(kind) {
      checkKind(kind);
      const isPlan = (run) => run.kind.startsWith("plan-");
      if (held !== null && isPlan(held)) return true;
      const mine = queue.findIndex((w) => w.kind === kind);
      return (mine === -1 ? queue : queue.slice(0, mine)).some(isPlan) || !mayStart(kind, now());
    },
    /** The lane at once: a release function, or null (held, someone waiting, or 09:20–09:30 on a reserved day). */
    tryHold(kind) {
      return refusal(kind) === null ? take(kind) : null;
    },
    /**
     * Queue for the lane, first come first served: resolves to a release
     * function, or to null when it is not this one's turn before `until`
     * (an `until` already past gives null at once).
     */
    wait(kind, { until } = {}) {
      checkKind(kind);
      if (!(until instanceof Date) || Number.isNaN(until.getTime())) throw new TypeError("model lane wait needs an until Date");
      const left = until.getTime() - now().getTime();
      if (left <= 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiter = { kind, resolve, timer: null };
        waiter.timer = timers.setTimeout(() => {
          const index = queue.indexOf(waiter);
          if (index === -1) return;
          queue.splice(index, 1);
          resolve(null);
        }, left);
        waiter.timer?.unref?.();
        queue.push(waiter);
        dispatch();
      });
    },
  };
}
