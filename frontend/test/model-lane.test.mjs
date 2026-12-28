import test from "node:test";
import assert from "node:assert/strict";
import { AUCTION_ONLY, createModelLane } from "../model-lane.mjs";

// A clock and timers moved by hand: advance(ms) moves the clock and fires the timers that fall due, in order.
function manualTime(startIso) {
  let at = Date.parse(startIso);
  let next = 1;
  const pending = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = next++;
      pending.set(id, { fn, due: at + Math.max(0, ms) });
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
  };
  return {
    now: () => new Date(at),
    timers,
    pending: () => pending.size,
    advance(ms) {
      const end = at + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due || a[0] - b[0]);
        if (due.length === 0) break;
        const [id, t] = due[0];
        pending.delete(id);
        at = t.due;
        t.fn();
      }
      at = end;
    },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
// 2026-12-15 (a Tuesday), Beijing times.
const beijing = (time) => new Date(`2026-12-15T${time}+08:00`);

test("the auction-only window is 09:20:00 to 09:30:00, the end left out", () => {
  assert.deepEqual(AUCTION_ONLY, ["09:20:00", "09:30:00"]);
  assert.ok(Object.isFrozen(AUCTION_ONLY));
});

test("one at a time: a second tryHold is refused until release", () => {
  const time = manualTime("2026-12-15T11:00:00+08:00");
  const lane = createModelLane(time);
  assert.equal(lane.busy(), false);
  assert.equal(lane.holder(), null);
  const release = lane.tryHold("lines");
  assert.equal(typeof release, "function");
  assert.equal(lane.busy(), true);
  assert.deepEqual(lane.holder(), { kind: "lines", since: beijing("11:00:00").toISOString() });
  assert.equal(lane.tryHold("answer"), null);
  assert.equal(lane.tryHold("plan-midday"), null);
  assert.equal(lane.refusal("answer"), "busy");
  release();
  release(); // a second call gives nothing back twice
  assert.equal(lane.busy(), false);
  const again = lane.tryHold("answer");
  assert.equal(typeof again, "function");
  release(); // an old release does not free the lane held by another
  assert.equal(lane.holder().kind, "answer");
  again();
  assert.throws(() => lane.tryHold("other"), TypeError);
});

test("planFirst says whether a plan round goes before a kind, and changes nothing", async () => {
  const time = manualTime("2026-12-15T21:00:00+08:00");
  const lane = createModelLane(time);
  const until = beijing("21:30:00");
  const turns = [];
  const wait = (kind) => lane.wait(kind, { until }).then((release) => { turns.push(kind); return release; });
  assert.equal(lane.planFirst("answer"), false, "free");
  const naming = lane.tryHold("lines");
  assert.equal(lane.planFirst("answer"), false, "held by something else");
  const plan = wait("plan-close");
  assert.equal(lane.planFirst("answer"), true, "one waits already");
  const answer = wait("answer");
  assert.equal(lane.planFirst("answer"), true, "and it came first");
  naming();
  (await plan)();
  (await answer)();
  assert.deepEqual(turns, ["plan-close", "answer"]);
  // One that came after goes after.
  const again = lane.tryHold("lines");
  const mine = wait("answer"), later = wait("plan-pre");
  assert.equal(lane.planFirst("answer"), false);
  again();
  (await mine)();
  assert.equal(lane.planFirst("answer"), true, "held by one");
  (await later)();
  // Kept for the auction round.
  assert.equal(createModelLane(manualTime("2026-12-15T09:29:00+08:00")).planFirst("answer"), true);
  assert.equal(createModelLane({ ...manualTime("2026-12-15T09:29:00+08:00"), reserved: () => false }).planFirst("answer"), false);
  assert.throws(() => lane.planFirst("other"), TypeError);
});

test("waiters get the lane in the order they came", async () => {
  const time = manualTime("2026-12-15T21:00:00+08:00");
  const lane = createModelLane(time);
  const release = lane.tryHold("lines");
  const until = beijing("21:30:00");
  const got = [];
  const waits = ["plan-close", "plan-pre", "plan-midday"].map((kind) => lane.wait(kind, { until }).then((r) => { got.push(kind); return r; }));
  await settle();
  assert.deepEqual(got, []);
  // A tryHold while a plan round waits is refused; the waiter gets the lane at release.
  release();
  assert.equal(lane.tryHold("answer"), null);
  const first = await waits[0];
  assert.equal(lane.holder().kind, "plan-close");
  assert.equal(lane.tryHold("lines"), null, "refused while others still wait");
  first();
  const second = await waits[1];
  assert.equal(lane.holder().kind, "plan-pre");
  second();
  const third = await waits[2];
  third();
  assert.deepEqual(got, ["plan-close", "plan-pre", "plan-midday"]);
  assert.equal(lane.busy(), false);
  assert.equal(time.pending(), 0, "the waiters' timers are cleared once they get the lane");
  // A free lane is handed to a waiter at once.
  const now = await lane.wait("plan-close", { until });
  assert.equal(lane.holder().kind, "plan-close");
  now();
});

test("a waiter gives up at until", async () => {
  const time = manualTime("2026-12-15T21:29:00+08:00");
  const lane = createModelLane(time);
  const release = lane.tryHold("answer");
  const waiting = lane.wait("plan-close", { until: beijing("21:30:00") });
  time.advance(59_999);
  await settle();
  assert.equal(lane.tryHold("lines"), null);
  time.advance(1);
  assert.equal(await waiting, null);
  release();
  assert.equal(lane.busy(), false, "a waiter that gave up does not get the lane");
  // An until already reached gives null at once, even on a free lane.
  assert.equal(await lane.wait("plan-close", { until: beijing("21:30:00") }), null);
  assert.equal(lane.busy(), false);
  assert.throws(() => lane.wait("plan-close", {}), TypeError);
  assert.throws(() => lane.wait("plan-close", { until: new Date("x") }), TypeError);
});

test("from 09:20 to 09:30 only the auction round may start; a naming run that started at 09:19 keeps the lane", async () => {
  const time = manualTime("2026-12-15T09:19:50+08:00");
  const lane = createModelLane(time);
  const naming = lane.tryHold("lines");
  assert.equal(typeof naming, "function");
  time.advance(70_000); // 09:21:00
  assert.equal(lane.holder().kind, "lines", "nothing is taken from a run already going");
  assert.equal(lane.tryHold("plan-auction"), null);
  const pre = lane.wait("plan-pre", { until: beijing("10:00:00") });
  const auction = lane.wait("plan-auction", { until: beijing("09:28:00") });
  let preGot = false;
  pre.then(() => { preGot = true; });
  naming();
  // The auction round goes ahead of the earlier waiter, kept back until 09:30.
  const auctionRelease = await auction;
  assert.equal(lane.holder().kind, "plan-auction");
  time.advance(4 * 60_000); // 09:25:00
  auctionRelease();
  await settle();
  assert.equal(preGot, false);
  assert.equal(lane.busy(), false);
  assert.equal(lane.tryHold("lines"), null);
  assert.equal(lane.refusal("lines"), "auction-only");
  assert.equal(lane.tryHold("answer"), null);
  time.advance(5 * 60_000 - 1); // 09:29:59.999
  await settle();
  assert.equal(preGot, false);
  time.advance(1); // 09:30:00
  const preRelease = await pre;
  assert.equal(lane.holder().kind, "plan-pre");
  preRelease();
  assert.equal(typeof lane.tryHold("lines"), "function", "from 09:30:00 the others may start");
});

test("in the auction window a free lane goes to the auction round only", () => {
  const time = manualTime("2026-12-15T09:20:00+08:00");
  const lane = createModelLane(time);
  for (const kind of ["lines", "answer", "plan-close", "plan-pre", "plan-midday"]) assert.equal(lane.tryHold(kind), null, kind);
  const release = lane.tryHold("plan-auction");
  assert.equal(typeof release, "function");
  assert.equal(lane.refusal("lines"), "busy", "held: busy is said before the window");
  release();
  // 09:19:59 is before the window.
  const early = createModelLane(manualTime("2026-12-15T09:19:59+08:00"));
  assert.equal(typeof early.tryHold("answer"), "function");
});

test("the window holds only on a day the server reserves (plan rounds on, a trading day)", async () => {
  const asked = [];
  const time = manualTime("2026-12-15T09:21:00+08:00");
  const off = createModelLane({ ...time, reserved: (at) => { asked.push(at.toISOString()); return false; } });
  const release = off.tryHold("answer");
  assert.equal(typeof release, "function", "not reserved: an owner-asked answer is not refused");
  assert.deepEqual(asked, [beijing("09:21:00").toISOString()]);
  release();
  const waited = await off.wait("lines", { until: beijing("09:28:00") });
  assert.equal(typeof waited, "function", "a queued naming gets the lane at once");
  waited();
  // Reserved, or a predicate that throws: kept back.
  assert.equal(createModelLane({ ...time, reserved: () => true }).refusal("answer"), "auction-only");
  assert.equal(createModelLane({ ...time, reserved: () => { throw new Error("no calendar"); } }).refusal("answer"), "auction-only");
  // Outside the window the predicate is not asked.
  const late = [];
  const after = createModelLane({ ...manualTime("2026-12-15T09:30:00+08:00"), reserved: () => { late.push(1); return true; } });
  assert.equal(typeof after.tryHold("lines"), "function");
  assert.deepEqual(late, []);
});
