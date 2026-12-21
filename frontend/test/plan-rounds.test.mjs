import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createPlanBook, inForce } from "../plan-ledger.mjs";
import { ROUND_TIMES, createPlanRounds, targetOf } from "../plan-rounds.mjs";
import { goodPlan } from "./fixtures/plan-fixtures.mjs";
import { LAST_TRADING_DAY } from "./fixtures/calendar-edge.mjs";

const FRIDAY = "2026-12-18";
const MONDAY = "2026-12-21";
const at = (date, clock) => new Date(`${date}T${clock}+08:00`);

// A clock the test sets; the fake model moves it to when its answer is "received".
function clockAt(start) {
  let current = start;
  return { now: () => current, set: (when) => { current = when; } };
}

function fakeTimers() {
  const pending = [];
  return {
    pending,
    setTimeout: (fn, ms) => { const t = { fn, ms }; pending.push(t); return t; },
    clearTimeout: (t) => { const i = pending.indexOf(t); if (i >= 0) pending.splice(i, 1); },
  };
}

// A real plans' ledger in a temporary directory; a fake model, executor and evidence.
// `answers`: round → (request) => the model's answer (may move the clock first).
function setup(t, { start, answers = {}, settled = () => true, reviewed = () => true, calendar, dir } = {}) {
  const home = dir ?? mkdtempSync(join(tmpdir(), "plan-rounds-"));
  if (!dir) t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = createStore({ dir: home });
  const clock = clockAt(start);
  const book = createPlanBook({ store, now: clock.now });
  book.start();
  const requests = [];
  const adopted = [];
  const built = [];
  const logged = [];
  const model = {
    request: async (req) => {
      requests.push(req);
      const answer = answers[req.round];
      return answer ? answer(req, clock) : { status: "done", run: `run-${req.round}`, output: goodPlan() };
    },
  };
  const timers = fakeTimers();
  const rounds = createPlanRounds({
    model, book, timers,
    executor: { adopt: (version) => adopted.push(version) },
    evidence: async (round, date, when) => { built.push({ round, date, when }); return { v: 1, round, date }; },
    closeSettled: settled, reviewed,
    now: clock.now,
    ...(calendar ? { calendar } : {}),
    auctionOn: true, bookIds: ["P0480"],
    log: (line) => logged.push(line),
  });
  return { home, store, clock, book, rounds, requests, adopted, built, logged, timers };
}

const done = (receivedAt, output = goodPlan(), run = "run-x") => async (req, clock) => {
  clock.set(receivedAt);
  return { status: "done", run, output };
};

test("Friday evening's close round makes Monday's plan", async (t) => {
  const start = new Date("2026-12-18T07:40:00-05:00"); // Beijing 12-18 20:40
  const plan = goodPlan();
  const { rounds, book, requests, adopted, built } = setup(t, { start, answers: { close: done(at(FRIDAY, "20:44:10"), plan) } });
  assert.equal(targetOf("close", start), MONDAY);
  await rounds.tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].round, "close");
  assert.equal(requests[0].retry, true);
  assert.equal(requests[0].startBy.getTime(), at(FRIDAY, "21:30:00").getTime());
  assert.equal(requests[0].deadline.getTime(), at(FRIDAY, "21:58:00").getTime());
  assert.deepEqual(requests[0].bookIds, ["P0480"]);
  assert.equal(built[0].date, MONDAY);
  assert.equal(built[0].when, "2026-12-18T20:40:00+08:00", "the evidence's time in Beijing");
  const [version] = book.day(MONDAY).versions;
  assert.equal(version.date, "2026-12-21");
  assert.equal(version.version, 1);
  assert.equal(version.round, "close");
  assert.equal(version.effectiveAt, "2026-12-18T20:44:10+08:00");
  assert.deepEqual(version.plan.buys, plan.buys);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].id, "2026-12-21:v1");
  assert.deepEqual(book.day(MONDAY).rounds.map((r) => [r.round, r.ok]), [["close", true]]);
});

test("the close round waits for naming and answers, but not past 21:30", async (t) => {
  const { rounds, clock, requests, timers } = setup(t, { start: at(FRIDAY, "20:40:00"), settled: () => false });
  await rounds.tick();
  clock.set(at(FRIDAY, "21:28:59"));
  await rounds.tick();
  assert.equal(requests.length, 0, "the naming and answers are not done");
  // The forced start is looked at exactly, a minute before 21:30, leaving time for the evidence and the lane.
  clock.set(at(FRIDAY, "21:28:50"));
  rounds.start();
  assert.deepEqual(timers.pending.map((x) => x.ms), [10_000], "21:29:00");
  rounds.stop();
  assert.equal(timers.pending.length, 0, "stopped: no timer left");
  clock.set(at(FRIDAY, "21:29:00"));
  await rounds.tick();
  assert.equal(requests.length, 1, "from 21:29:00 it goes without them");
  assert.equal(requests[0].round, "close");
  assert.equal(requests[0].startBy.getTime(), at(FRIDAY, "21:30:00").getTime());
});

test("the close round goes as soon as the close is settled, and not after 21:30", async (t) => {
  let settled = false;
  const { rounds, clock, requests } = setup(t, { start: at(FRIDAY, "20:29:59"), settled: () => settled });
  settled = true;
  await rounds.tick();
  assert.equal(requests.length, 0, "not before 20:30");
  clock.set(at(FRIDAY, "21:30:00"));
  await rounds.tick();
  assert.equal(requests.length, 0, "past its latest start");
  clock.set(at(FRIDAY, "20:31:00"));
  await rounds.tick();
  assert.equal(requests.length, 1);
});

test("the pre round starts from 08:50 and not after 09:08; a version arriving after 09:14 is dropped", async (t) => {
  const { rounds, clock, requests, book } = setup(t, {
    start: at(MONDAY, "08:49:59"),
    answers: { pre: done(at(MONDAY, "09:14:00")) },
  });
  await rounds.tick();
  assert.equal(requests.length, 0);
  clock.set(at(MONDAY, "09:08:00"));
  await rounds.tick();
  assert.equal(requests.length, 0, "09:08:00 is past its latest start");
  clock.set(at(MONDAY, "08:50:00"));
  await rounds.tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].startBy.getTime(), at(MONDAY, "09:08:00").getTime());
  assert.equal(requests[0].deadline.getTime(), at(MONDAY, "09:14:00").getTime());
  const day = book.day(MONDAY);
  assert.equal(day.versions.length, 0, "received at 09:14:00: not taken");
  assert.deepEqual(day.rounds.map((r) => [r.round, r.ok, r.why]), [["pre", false, "交晚了"]]);
});

test("the pre round's version received at 09:13:59 is taken", async (t) => {
  const { rounds, book } = setup(t, { start: at(MONDAY, "08:50:00"), answers: { pre: done(at(MONDAY, "09:13:59")) } });
  await rounds.tick();
  assert.equal(book.day(MONDAY).versions[0].effectiveAt, "2026-12-21T09:13:59+08:00");
});

// Monday with a close version (v1) and a pre version (v2) on record.
async function twoVersions(t, options) {
  const s = setup(t, { start: at(FRIDAY, "20:40:00"), ...options });
  s.clock.set(at(FRIDAY, "20:40:00"));
  await s.rounds.tick();
  s.clock.set(at(MONDAY, "08:50:00"));
  await s.rounds.tick();
  assert.equal(s.book.day(MONDAY).versions.length, 2);
  return s;
}

test("the auction round runs only after the 09:25:30 review, and its version counts only when it arrives before 09:29:00", async (t) => {
  let looked = false;
  const s = await twoVersions(t, { reviewed: () => looked, answers: { auction: done(at(MONDAY, "09:28:59")) } });
  s.clock.set(at(MONDAY, "09:25:35"));
  await s.rounds.tick();
  assert.equal(s.requests.filter((r) => r.round === "auction").length, 0, "no review yet");
  looked = true;
  s.clock.set(at(MONDAY, "09:26:00"));
  await s.rounds.tick();
  const asked = s.requests.filter((r) => r.round === "auction");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].retry, false);
  assert.equal(asked[0].deadline.getTime(), at(MONDAY, "09:29:00").getTime());
  const v3 = s.book.day(MONDAY).versions[2];
  assert.equal(v3.version, 3);
  assert.equal(v3.effectiveAt, "2026-12-21T09:28:59+08:00");
  assert.equal(s.adopted.at(-1).id, "2026-12-21:v3");
});

test("an auction version received at 09:29:00 is not taken", async (t) => {
  const s = await twoVersions(t, { answers: { auction: done(at(MONDAY, "09:29:00")) } });
  s.clock.set(at(MONDAY, "09:25:35"));
  await s.rounds.tick();
  const day = s.book.day(MONDAY);
  assert.equal(day.versions.length, 2);
  const record = day.rounds.find((r) => r.round === "auction");
  assert.equal(record.ok, false);
  assert.equal(record.why, "交晚了");
  assert.equal(inForce(day, at(MONDAY, "09:29:00")).version, 2);
});

test("the auction round starts at 09:25:35 exactly, not at the next grid point", (t) => {
  const s = setup(t, { start: at(MONDAY, "09:25:31") });
  s.rounds.start();
  t.after(() => s.rounds.stop());
  assert.equal(s.timers.pending.at(-1).ms, 4_000);
});

test("no review (the service was down at 09:25–09:30): no auction round, the pre version stands", async (t) => {
  const s = await twoVersions(t, { reviewed: () => false });
  for (const clock of ["09:25:35", "09:26:00", "09:27:30", "09:27:59", "09:28:00", "09:29:30"]) {
    s.clock.set(at(MONDAY, clock));
    await s.rounds.tick();
  }
  assert.equal(s.requests.filter((r) => r.round === "auction").length, 0);
  const day = s.book.day(MONDAY);
  assert.equal(inForce(day, at(MONDAY, "09:30:00")).round, "pre");
  assert.equal(s.rounds.status().none, null);
});

test("a day with no version in force at 09:25:30 and no review: the auction round still starts", async (t) => {
  const s = setup(t, { start: at(MONDAY, "09:25:35"), reviewed: () => false, answers: { auction: done(at(MONDAY, "09:27:00")) } });
  await s.rounds.tick();
  assert.deepEqual(s.requests.map((r) => r.round), ["auction"]);
  const [version] = s.book.day(MONDAY).versions;
  assert.deepEqual([version.version, version.round], [1, "auction"]);
});

test("the midday version is recorded at once and takes effect at 13:00:00", async (t) => {
  const s = await twoVersions(t, { answers: { midday: done(at(MONDAY, "12:49:59")) } });
  s.clock.set(at(MONDAY, "11:35:00"));
  await s.rounds.tick();
  const asked = s.requests.find((r) => r.round === "midday");
  assert.equal(asked.startBy.getTime(), at(MONDAY, "12:45:00").getTime());
  assert.equal(asked.deadline.getTime(), at(MONDAY, "12:50:00").getTime());
  const day = s.book.day(MONDAY);
  const v3 = day.versions[2];
  assert.equal(v3.round, "midday");
  assert.equal(v3.at, "2026-12-21T12:49:59+08:00", "recorded when received");
  assert.equal(v3.effectiveAt, "2026-12-21T13:00:00+08:00");
  assert.equal(s.adopted.at(-1).id, "2026-12-21:v3", "handed to the executor at once");
  assert.equal(inForce(day, at(MONDAY, "12:59:59")).version, 2);
  assert.equal(inForce(day, at(MONDAY, "13:00:00")).version, 3);
});

test("a failed round leaves the version before it; with none, the day says why", async (t) => {
  const failed = async () => ({ status: "failed", run: "run-f", code: "HARNESS_BUDGET_EXCEEDED", reason: "x" });
  const s = await twoVersions(t, { answers: { auction: failed } });
  s.clock.set(at(MONDAY, "09:25:35"));
  await s.rounds.tick();
  const day = s.book.day(MONDAY);
  assert.equal(day.versions.length, 2);
  assert.equal(inForce(day, at(MONDAY, "09:29:30")).version, 2);
  assert.equal(s.rounds.status().none, null, "the pre version is in force");

  const lone = setup(t, { start: at(FRIDAY, "20:40:00"), answers: { close: failed, pre: failed } });
  await lone.rounds.tick();
  lone.clock.set(at(MONDAY, "08:50:00"));
  await lone.rounds.tick();
  assert.deepEqual(lone.book.day(MONDAY).rounds.map((r) => [r.round, r.ok, r.code]), [["close", false, "HARNESS_BUDGET_EXCEEDED"], ["pre", false, "HARNESS_BUDGET_EXCEEDED"]]);
  lone.clock.set(at(MONDAY, "09:20:00"));
  assert.equal(lone.rounds.status().none, "今天没有预案：模型这一轮没成（步数用完了）");
});

test("a skipped round says the model's reason; a skip that says nothing of the round is asked again", async (t) => {
  const s = setup(t, { start: at(MONDAY, "08:50:00"), answers: { pre: async () => ({ status: "skipped", reason: "预案的模型关着。" }) } });
  await s.rounds.tick();
  assert.equal(s.rounds.status().none, "今天没有预案：预案的模型关着。");
  s.clock.set(at(MONDAY, "08:50:30"));
  await s.rounds.tick();
  assert.equal(s.requests.length, 1, "switched off is on record: not asked again");

  for (const reason of ["模型一直被占着。", "预案的轮数记不上，这一轮先不跑。"]) {
    let n = 0;
    const p = setup(t, { start: at(MONDAY, "08:50:00"), answers: { pre: async () => (++n === 1 ? { status: "skipped", reason } : { status: "done", run: "r2", output: goodPlan() }) } });
    await p.rounds.tick();
    assert.equal(p.book.day(MONDAY).rounds.length, 0, reason);
    assert.equal(p.rounds.status().none, `今天没有预案：${reason}`, "still said, from memory");
    p.clock.set(at(MONDAY, "08:50:30"));
    await p.rounds.tick();
    assert.equal(p.requests.length, 2, reason);
    assert.equal(p.book.day(MONDAY).versions.length, 1, reason);
  }
});

test("evidence that cannot be made is no record: the next look builds it again, said once", async (t) => {
  const big = setup(t, { start: at(MONDAY, "11:35:00") });
  let builds = 0;
  const rounds = createPlanRounds({
    model: { request: async () => ({ status: "done", run: "r", output: goodPlan() }) }, book: big.book, executor: { adopt() {} },
    evidence: async (round, date) => {
      builds += 1;
      if (builds < 3) throw new RangeError(`证据裁到底还有 ${209 + builds} KB，超过 200 KB 的上限`);
      return { v: 1, round, date };
    },
    now: big.clock.now, timers: fakeTimers(), log: (line) => big.logged.push(line),
  });
  await rounds.tick();
  big.clock.set(at(MONDAY, "11:35:30"));
  await rounds.tick();
  assert.equal(big.book.day(MONDAY).rounds.length, 0);
  assert.equal(big.logged.filter((line) => line.includes("KB")).length, 1, "said once, whatever its message");
  assert.equal(rounds.status().none, "今天没有预案：证据没做出来，这一轮还没跑。");
  big.clock.set(at(MONDAY, "11:36:00"));
  await rounds.tick();
  assert.equal(builds, 3);
  assert.equal(big.book.day(MONDAY).versions.length, 1);
});

test("a round on record is not run again after a restart", async (t) => {
  const first = setup(t, { start: at(MONDAY, "08:50:00") });
  await first.rounds.tick();
  assert.equal(first.requests.length, 1);
  // A failed round counts as run too.
  first.clock.set(at(MONDAY, "11:35:00"));
  const failing = setup(t, { start: at(MONDAY, "11:35:00"), dir: first.home, answers: { midday: async () => ({ status: "failed", code: "HARNESS_TIMEOUT" }) } });
  await failing.rounds.tick();
  assert.equal(failing.requests.length, 1);

  const again = setup(t, { start: at(MONDAY, "09:00:00"), dir: first.home });
  await again.rounds.tick();
  again.clock.set(at(MONDAY, "11:40:00"));
  await again.rounds.tick();
  assert.equal(again.requests.length, 0);
  assert.equal(again.book.day(MONDAY).versions.length, 1);
});

test("a version on record without its round record (a crash between the two) is not run again", async (t) => {
  const first = setup(t, { start: at(MONDAY, "08:50:00") });
  first.book.append({
    v: 1, kind: "version", id: `${MONDAY}:v1`, at: "2026-12-21T08:52:00+08:00", date: MONDAY, version: 1, round: "pre",
    run: "r1", effectiveAt: "2026-12-21T08:52:00+08:00", plan: goodPlan(),
  });
  const again = setup(t, { start: at(MONDAY, "08:55:00"), dir: first.home });
  await again.rounds.tick();
  assert.equal(again.requests.length, 0);
  assert.equal(again.book.day(MONDAY).rounds.length, 0);
});

test("a round going is not started twice by the next look", async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const s = setup(t, { start: at(MONDAY, "08:50:00"), answers: { pre: async () => { await held; return { status: "done", run: "r", output: goodPlan() }; } } });
  const first = s.rounds.tick();
  await new Promise((resolve) => setImmediate(resolve));
  s.clock.set(at(MONDAY, "08:50:30"));
  await Promise.race([s.rounds.tick(), new Promise((resolve) => setImmediate(resolve))]);
  assert.deepEqual(s.rounds.status().running, ["pre"]);
  release();
  await first;
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.rounds.status().running, []);
});

test("past the calendar nothing runs and status says so", async (t) => {
  // The calendar does not cover today.
  const s = setup(t, { start: at(MONDAY, "08:50:00"), calendar: { isKnownTradingDate: () => null } });
  await s.rounds.tick();
  assert.equal(s.requests.length, 0);
  assert.equal(s.rounds.status().note, "交易日历缺失，预案停了");
  assert.equal(s.rounds.status().none, "今天没有预案：交易日历缺失，预案停了");
  // The last trading day is covered, the next one is not: no close round.
  const last = setup(t, { start: at(LAST_TRADING_DAY, "20:40:00") });
  assert.equal(targetOf("close", at(LAST_TRADING_DAY, "20:40:00")), null);
  await last.rounds.tick();
  assert.equal(last.requests.length, 0);
  assert.equal(last.rounds.status().note, "交易日历缺失，预案停了");
  assert.ok(last.logged.some((line) => line.includes("交易日历缺失")));
});

test("on a day that is not a trading day no round runs", async (t) => {
  const saturday = "2026-12-19";
  assert.equal(targetOf("pre", at(saturday, "08:50:00")), null);
  const s = setup(t, { start: at(saturday, "20:40:00") });
  await s.rounds.tick();
  s.clock.set(at(saturday, "08:50:00"));
  await s.rounds.tick();
  assert.equal(s.requests.length, 0);
  assert.equal(s.rounds.status().note, null);
});

test("ROUND_TIMES are the design's", () => {
  assert.deepEqual(ROUND_TIMES.close, { from: "20:30:00", startBy: "21:30:00", deadline: "21:58:00", retry: true });
  assert.equal(ROUND_TIMES.auction.retry, false);
  assert.equal(ROUND_TIMES.midday.effective, "13:00:00");
});
