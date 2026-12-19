import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { PLANS_FILE, createPlanBook, firstPlanDate, foldPlans, inForce, nextVersion } from "../plan-ledger.mjs";
import { goodPlan } from "./fixtures/plan-fixtures.mjs";

const DATE = "2026-12-21";
const at = (date, clock) => `${date}T${clock}+08:00`;
const base = (kind, id, when, date = DATE) => ({ v: 1, kind, id, at: when, date });

const version = (n, when, effectiveAt = when, plan = goodPlan(), round = "close") => ({
  ...base("version", `${DATE}:v${n}`, when), version: n, round, run: `run-${n}`, effectiveAt, plan,
});
const entry = (entryId, seq, state, clock, fields = {}) => ({
  ...base("entry", `${DATE}:${entryId}:${seq}`, at(DATE, clock)), entryId, state, why: "", ...fields,
});
const ORDER = `${DATE}:buy.p-20261221.v1-b1:1`;

// v1 after the close of 12-18, v2 before the open, v3 at midday effective 13:00.
const v1 = version(1, at("2026-12-18", "20:42:00"));
const v2 = version(2, at(DATE, "08:56:00"), at(DATE, "08:56:00"), goodPlan(), "pre");
const v3 = version(3, at(DATE, "12:49:59"), at(DATE, "13:00:00"), goodPlan(), "midday");

test("the plans file keeps to the store's names", () => {
  assert.equal(PLANS_FILE, "paper-plans.jsonl");
});

test("versions fold in order and the one in force is the latest effective by then", () => {
  const day = foldPlans([v1, v2, v3]).get(DATE);
  assert.deepEqual(day.versions.map((v) => v.version), [1, 2, 3]);
  assert.equal(inForce(day, at("2026-12-18", "20:41:59")), null);
  assert.equal(inForce(day, at("2026-12-18", "20:42:00")).version, 1);
  assert.equal(inForce(day, at(DATE, "08:55:59")).version, 1);
  assert.equal(inForce(day, at(DATE, "12:59:59")).version, 2);
  assert.equal(inForce(day, new Date(at(DATE, "13:00:00"))).version, 3);
  assert.equal(inForce(undefined, at(DATE, "13:00:00")), null);
  assert.equal(nextVersion(day), 4);
  assert.equal(nextVersion(undefined), 1);
});

test("the first plan date is the earliest target day with a version", () => {
  const later = { ...version(1, at(DATE, "20:42:00")), id: "2026-12-22:v1", date: "2026-12-22" };
  const roundOnly = { ...base("round", "2026-12-18:close:1", at("2026-12-17", "20:40:00"), "2026-12-18"),
    round: "close", try: 1, run: "r0", ok: false, code: "TIMEOUT", why: "超时" };
  assert.equal(firstPlanDate(foldPlans([later, roundOnly, v1])), DATE);
  assert.equal(firstPlanDate(foldPlans([roundOnly])), null);
});

test("rounds are kept in the order they came", () => {
  const r1 = { ...base("round", `${DATE}:pre:1`, at(DATE, "08:52:00")), round: "pre", try: 1, run: "r1", ok: false, code: "TIMEOUT", why: "超时" };
  const r2 = { ...base("round", `${DATE}:pre:2`, at(DATE, "08:56:00")), round: "pre", try: 2, run: "r2", ok: true, code: null, why: "" };
  const day = foldPlans([v1, r1, r2]).get(DATE);
  assert.deepEqual(day.rounds.map((r) => [r.round, r.try, r.ok]), [["pre", 1, false], ["pre", 2, true]]);
  assert.throws(() => foldPlans([{ ...r1, id: `${DATE}:pre:3`, try: 3 }]), RangeError);
});

test("entry states follow their latest record", () => {
  const day = foldPlans([
    v1,
    entry("v1-b1", 1, "waiting", "09:00:00"),
    entry("v1-b1", 2, "paused", "10:00:00", { why: "这条暂停（现在是退潮）" }),
    entry("v1-b1", 3, "waiting", "11:30:00"),
    entry("v1-b1", 4, "placed", "11:31:00", { orderId: ORDER }),
  ]).get(DATE);
  const e = day.entries.get("v1-b1");
  assert.equal(e.state, "placed");
  assert.equal(e.at, at(DATE, "11:31:00"));
  assert.equal(e.seq, 4);
  assert.deepEqual(e.orderIds, [ORDER]);
  assert.equal(day.owners.get(ORDER), "v1-b1");
  assert.throws(() => foldPlans([v1, entry("v1-b1", 1, "sleeping", "09:00:00")]), RangeError);
});

test("adopt moves an order to the new entry; a drop is kept until the order is gone", () => {
  const other = `${DATE}:buy.p-20261221.v1-b2:1`;
  const adopt = { ...base("adopt", `${DATE}:adopt:${ORDER}:v2`, at(DATE, "08:56:01")), orderId: ORDER, entryId: "v2-b1", version: 2, origin: "buy.p-20261221.v1-b1" };
  const drop = { ...base("drop", `${DATE}:drop:${other}`, at(DATE, "08:56:01")), orderId: other, why: "新一版没有这一条" };
  const day = foldPlans([
    v1,
    entry("v1-b1", 1, "placed", "08:00:00", { orderId: ORDER }),
    entry("v1-b2", 1, "placed", "08:00:00", { orderId: other }),
    v2, adopt, drop,
    v3, entry("v3-b1", 1, "waiting", "13:00:00"),
  ]).get(DATE);
  assert.equal(day.owners.get(ORDER), "v2-b1");
  assert.deepEqual(day.entries.get("v2-b1").orderIds, [ORDER]);
  assert.deepEqual(day.entries.get("v1-b1").orderIds, []);
  // The adopted order's exits go under the order's own origin (preflight S15).
  assert.deepEqual(day.adopted.get(ORDER), { entryId: "v2-b1", version: 2, origin: "buy.p-20261221.v1-b1" });
  assert.equal(day.drops.get(other), "新一版没有这一条");
  assert.equal(day.owners.get(other), "v1-b2");
  // An adopt whose origin is not the order's own, or into a version not there, is broken.
  assert.throws(() => foldPlans([v1, v2, { ...adopt, origin: "buy.p-20261221.v2-b1" }]), RangeError);
  assert.throws(() => foldPlans([v1, { ...adopt }]), RangeError);
});

test("an owner's void marks the entry and the symbol", () => {
  const one = { ...base("ownerVoid", "owner:op-1", at(DATE, "10:05:00")), opId: "op-1", entryId: "v1-b1", version: 1, symbols: ["sz000796"], why: "所有者作废" };
  const day = foldPlans([v1, entry("v1-b1", 1, "placed", "10:00:00", { orderId: ORDER }), one]).get(DATE);
  assert.equal(day.entries.get("v1-b1").state, "void");
  assert.equal(day.entries.get("v1-b1").why, "所有者作废");
  assert.deepEqual(day.entries.get("v1-b1").orderIds, [ORDER]);
  assert.deepEqual([...day.voidedSymbols], ["sz000796"]);
  assert.deepEqual(day.ownerVoids, [{ opId: "op-1", entryId: "v1-b1", version: 1, why: "所有者作废", at: one.at, symbols: ["sz000796"] }]);
});

test("void and done are final for the day; a buy whose condition lapsed may wait and go again", () => {
  const one = { ...base("ownerVoid", "owner:op-1", at(DATE, "10:05:00")), opId: "op-1", entryId: "v1-b1", version: 1, symbols: ["sz000796"], why: "所有者作废" };
  assert.throws(() => foldPlans([v1, entry("v1-b1", 1, "waiting", "10:00:00"), one, entry("v1-b1", 2, "placed", "10:06:00", { orderId: ORDER })]), RangeError);
  assert.throws(() => foldPlans([v1, entry("v1-b1", 1, "void", "13:00:00", { why: "换了新一版" }), entry("v1-b1", 2, "waiting", "13:01:00")]), RangeError);
  assert.throws(() => foldPlans([v1, entry("v1-b1", 1, "done", "14:57:00"), entry("v1-b1", 2, "waiting", "14:58:00")]), RangeError);
  const second = `${DATE}:buy.p-20261221.v1-b1:2`;
  const day = foldPlans([
    v1,
    entry("v1-b1", 1, "waiting", "09:30:00"),
    entry("v1-b1", 2, "placed", "10:00:00", { orderId: ORDER }),
    entry("v1-b1", 3, "waiting", "10:10:00", { why: "还要满足的条件不再成立" }),
    entry("v1-b1", 4, "placed", "10:20:00", { orderId: second }),
  ]).get(DATE);
  assert.equal(day.entries.get("v1-b1").state, "placed");
  assert.deepEqual(day.entries.get("v1-b1").orderIds, [ORDER, second]);
});

test("the symbols an owner's void takes off come from the version's plan", () => {
  const voidOf = (entryId, symbols) => ({ ...base("ownerVoid", "owner:op-3", at(DATE, "10:05:00")), opId: "op-3", entryId, version: 1, symbols, why: "所有者作废" });
  assert.throws(() => foldPlans([v1, voidOf("v1-b1", ["sh600376"])]), RangeError);
  assert.throws(() => foldPlans([v1, voidOf("v1-b2", [])]), RangeError);
  assert.throws(() => foldPlans([v1, voidOf("v1-h1", [])]), /a hold cannot be voided/);
  const skipped = foldPlans([v1, voidOf("v1-s1", [])]).get(DATE);
  assert.equal(skipped.voidedSymbols.size, 0);
  assert.deepEqual(skipped.ownerVoids.map((o) => o.entryId), ["v1-s1"]);
  assert.throws(() => foldPlans([v1, entry("v0-b1", 1, "waiting", "09:00:00")]), RangeError);
  assert.throws(() => foldPlans([v1, entry("v1-x1", 1, "waiting", "09:00:00")]), RangeError);
});

test("the owner's void of a whole version voids every buy of it and its symbols stay off that day", () => {
  const plan = goodPlan();
  plan.buys.push({ ...plan.buys[0], id: "b2", symbol: "sh600001" });
  const whole = { ...base("ownerVoid", "owner:op-2", at(DATE, "09:00:00")), opId: "op-2", entryId: null, version: 1, symbols: ["sz000796", "sh600001"], why: "所有者作废整份" };
  const day = foldPlans([
    version(1, at("2026-12-18", "20:42:00"), undefined, plan), entry("v1-b1", 1, "waiting", "08:00:00"), whole,
    // A later version with the same stock, and its entry, do not bring the voided stock back.
    v2, entry("v2-b1", 1, "waiting", "09:00:00"),
  ]).get(DATE);
  assert.equal(day.entries.get("v1-b1").state, "void");
  assert.equal(day.entries.get("v1-b2").state, "void");
  assert.equal(day.entries.get("v2-b1").state, "waiting");
  assert.deepEqual([...day.voidedSymbols].sort(), ["sh600001", "sz000796"]);
  assert.equal(inForce(day, at(DATE, "09:30:00")).version, 2);
});

test("reviews are kept by entry, and the day's review is known even with nothing to review", () => {
  const review = { ...base("review", `${DATE}:review:v1-b1`, at(DATE, "09:25:30")), entryId: "v1-b1", holds: false, why: "看不清" };
  const day = foldPlans([v1, review]).get(DATE);
  assert.deepEqual(day.reviews.get("v1-b1"), { holds: false, why: "看不清" });
  assert.equal(day.reviewedAt, at(DATE, "09:25:30"));
  const none = { ...base("review", `${DATE}:review`, at(DATE, "09:25:33")), entryId: null, holds: true, why: "没有要复核的" };
  const empty = foldPlans([none]).get(DATE);
  assert.equal(empty.reviewedAt, at(DATE, "09:25:33"));
  assert.equal(empty.reviews.size, 0);
  assert.throws(() => foldPlans([{ ...none, id: `${DATE}:review:null` }]), RangeError);
});

test("the same id twice is counted once", () => {
  const day = foldPlans([
    v1, { ...v1, run: "another" },
    entry("v1-b1", 1, "waiting", "09:00:00"),
    entry("v1-b1", 1, "void", "09:01:00"),
  ]).get(DATE);
  assert.equal(day.versions.length, 1);
  assert.equal(day.versions[0].run, "run-1");
  assert.equal(day.entries.get("v1-b1").state, "waiting");
});

test("a version 3 with no version 2 is broken", () => {
  assert.throws(() => foldPlans([v1, v3]), RangeError);
  assert.throws(() => foldPlans([v2]), RangeError);
  assert.throws(() => foldPlans([{ ...v1, id: `${DATE}:v9` }]), RangeError);
  assert.throws(() => foldPlans([{ ...v1, effectiveAt: "soon" }]), RangeError);
});

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "plan-ledger-"));
  return { dir, store: createStore({ dir, fs }), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("createPlanBook appends to paper-plans.jsonl and refuses a damaged file as unreadable", () => {
  const { dir, store, done } = tempStore();
  try {
    const now = () => new Date(at(DATE, "09:00:00"));
    const book = createPlanBook({ store, now });
    assert.throws(() => book.append(v1), /not started/);
    book.start();
    assert.equal(book.readable(), true);
    assert.equal(book.error(), null);
    assert.equal(book.append(v1), true);
    assert.equal(book.append(v1), false);
    // A record without its own time takes the clock's.
    const { at: _, ...untimed } = entry("v1-b1", 1, "waiting", "09:00:00");
    assert.equal(book.append(untimed), true);
    assert.equal(book.day(DATE).entries.get("v1-b1").at, at(DATE, "09:00:00"));
    // The book fills an owner's void's symbols in from the plan, and keeps its own copy of what it appended.
    const voiding = { ...base("ownerVoid", "owner:op-9", at(DATE, "09:01:00")), opId: "op-9", entryId: "v1-b1", version: 1, why: "所有者作废" };
    assert.equal(book.append(voiding), true);
    voiding.why = "changed afterwards";
    assert.deepEqual(book.day(DATE).ownerVoids.map((o) => o.why), ["所有者作废"]);
    assert.deepEqual([...book.day(DATE).voidedSymbols], ["sz000796"]);
    assert.throws(() => book.append(entry("v1-b1", 2, "placed", "09:02:00", { orderId: ORDER })), RangeError);
    assert.throws(() => book.append(v3), RangeError);
    assert.equal(book.day("2026-12-22").versions.length, 0);
    assert.equal(nextVersion(book.day(DATE)), 2);
    const lines = readFileSync(join(dir, PLANS_FILE), "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[2]).symbols, ["sz000796"]);

    // Read again from the file: the same fold.
    const again = createPlanBook({ store, now });
    again.start();
    assert.deepEqual(again.day(DATE), book.day(DATE));
    assert.equal(again.all().size, 1);

    // A half-written last line: unreadable, nothing appended.
    writeFileSync(join(dir, PLANS_FILE), `${lines.join("\n")}\n{"v":1,"kind":"ent`);
    const damaged = createPlanBook({ store, now });
    damaged.start();
    assert.equal(damaged.readable(), false);
    assert.match(damaged.error(), /1 行读不出来/);
    assert.throws(() => damaged.append(v2), /读不出来/);
    assert.ok(readFileSync(join(dir, PLANS_FILE), "utf8").endsWith('{"v":1,"kind":"ent'));
  } finally {
    done();
  }
});

test("createPlanBook refuses a ledger whose versions do not follow on", () => {
  const { dir, store, done } = tempStore();
  try {
    writeFileSync(join(dir, PLANS_FILE), `${JSON.stringify(v1)}\n${JSON.stringify(v3)}\n`);
    const book = createPlanBook({ store, now: () => new Date() });
    book.start();
    assert.equal(book.readable(), false);
    assert.match(book.error(), /预案账本读不出来/);
  } finally {
    done();
  }
});
