import test from "node:test";
import assert from "node:assert/strict";
import { LedgerError } from "../trades-ledger.mjs";
import { RULES_FILE, normalizeRule, foldRules, planRule, planVoid } from "../memory-rules.mjs";

const OP1 = "11111111-1111-4111-8111-111111111111";
const OP2 = "22222222-2222-4222-8222-222222222222";
const OP3 = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-10T01:02:03.000Z");
const mkIds = (prefix) => { let n = 0; return () => `${prefix}-${++n}`; };
const ctx = (prefix = "id") => ({ now: NOW, newId: mkIds(prefix) });
const refuses = (fn, code, message) => assert.throws(fn, (e) => e instanceof LedgerError && e.code === code && (message === undefined || e.message === message));
const bad = (input, message) => refuses(() => normalizeRule(input), "INVALID_RULE", message);

test("file name", () => assert.equal(RULES_FILE, "memory.jsonl"));

test("a rule is cleaned: trimmed text, stages in order, defaults filled", () => {
  assert.deepEqual(normalizeRule({ opId: OP1, text: "  修复只接在退潮之后。\r\n第二行 ", stages: ["回踩", "修复", "回踩"] }),
    { opId: OP1, text: "修复只接在退潮之后。\n第二行", stages: ["回踩", "修复"], by: "owner", note: null });
  assert.deepEqual(normalizeRule({ opId: OP1, text: "x" }).stages, ["不分阶段"]);
  assert.deepEqual(normalizeRule({ opId: OP1, text: "x", stages: [] }).stages, ["不分阶段"]);
  assert.equal(normalizeRule({ opId: OP1, text: "x", note: "   " }).note, null);
  assert.equal(normalizeRule({ opId: OP1, text: "x", note: " 来自复盘 ", by: "claude" }).note, "来自复盘");
  assert.equal(normalizeRule({ opId: OP1, text: "x", by: "claude" }).by, "claude");
});

test("each refusal gives its reason", () => {
  const keys = "记一条只能带操作标识、话、阶段、谁记的和来历。";
  bad(null, keys); bad([], keys); bad("x", keys);
  bad({ opId: OP1, text: "x", extra: 1 }, keys);
  bad({ opId: "nope", text: "x" }, "操作标识不对，刷新页面后再试。");
  bad({ text: "x" }, "操作标识不对，刷新页面后再试。");
  bad({ opId: OP1, text: "  \r\n " }, "话不能是空的。");
  bad({ opId: OP1 }, "话不能是空的。");
  bad({ opId: OP1, text: "x".repeat(301) }, "话最多 300 个字。");
  const stages = "阶段只能是：混沌、启动、发酵、回踩、高潮、分歧、震荡、退潮、修复、不分阶段。";
  bad({ opId: OP1, text: "x", stages: "回踩" }, stages);
  bad({ opId: OP1, text: "x", stages: ["回踩", 3] }, stages);
  bad({ opId: OP1, text: "x", stages: ["牛市"] }, stages);
  bad({ opId: OP1, text: "x", stages: ["不分阶段", "回踩"] }, "选了不分阶段，就不要再选别的阶段。");
  bad({ opId: OP1, text: "x", by: "me" }, "谁记的只能是你或 Claude。");
  bad({ opId: OP1, text: "x", note: "y".repeat(201) }, "来历最多 200 个字。");
});

test("a 300-character text is taken, 301 is not", () => {
  assert.equal(normalizeRule({ opId: OP1, text: "字".repeat(300) }).text.length, 300);
  bad({ opId: OP1, text: "字".repeat(301) });
  assert.equal(normalizeRule({ opId: OP1, text: "x", note: "y".repeat(200) }).note.length, 200);
});

test("the same opId twice is one record; with other content it is a conflict", () => {
  const first = planRule([], { opId: OP1, text: "甲", stages: ["回踩"] }, ctx());
  assert.equal(first.duplicate, false);
  assert.deepEqual(first.record, { kind: "rule", id: "id-1", opId: OP1, recordedAt: NOW.toISOString(), text: "甲", stages: ["回踩"], by: "owner", note: null });
  const again = planRule([first.record], { opId: OP1, text: " 甲 ", stages: ["回踩", "回踩"] }, ctx());
  assert.equal(again.duplicate, true);
  assert.equal(again.record, first.record);
  for (const other of [{ text: "乙" }, { text: "甲", stages: ["高潮"] }, { text: "甲", stages: ["回踩"], by: "claude" }, { text: "甲", stages: ["回踩"], note: "n" }]) {
    refuses(() => planRule([first.record], { opId: OP1, ...other }, ctx()), "OPERATION_CONFLICT", "这个操作标识已经用过，内容不一样。");
  }
  // an opId used by a void is a conflict for a rule
  const v = planVoid([first.record], first.record.id, { opId: OP2 }, ctx("v")).record;
  refuses(() => planRule([first.record, v], { opId: OP2, text: "甲" }, ctx()), "OPERATION_CONFLICT");
});

test("void: a rule once; a missing id, a void, and a second void are refused", () => {
  const rule = planRule([], { opId: OP1, text: "甲" }, ctx()).record;
  const v = planVoid([rule], rule.id, { opId: OP2 }, ctx("v"));
  assert.equal(v.duplicate, false);
  assert.deepEqual(v.record, { kind: "void", id: "v-1", opId: OP2, recordedAt: NOW.toISOString(), targetId: rule.id });
  const log = [rule, v.record];
  const same = planVoid(log, rule.id, { opId: OP2 }, ctx());
  assert.equal(same.duplicate, true);
  assert.equal(same.record, v.record);
  refuses(() => planVoid(log, "other", { opId: OP2 }, ctx()), "OPERATION_CONFLICT", "这个操作标识已经用过，内容不一样。");
  refuses(() => planVoid([rule], "missing", { opId: OP2 }, ctx()), "RULE_NOT_FOUND", "没有这一条，刷新页面后再看。");
  refuses(() => planVoid(log, v.record.id, { opId: OP3 }, ctx()), "RULE_NOT_FOUND");
  refuses(() => planVoid(log, rule.id, { opId: OP3 }, ctx()), "ALREADY_VOIDED", "这一条已经作废了。");
  refuses(() => planVoid([rule], rule.id, { opId: "nope" }, ctx()), "INVALID_RULE", "操作标识不对，刷新页面后再试。");
  // a void's opId reused for a rule record's opId is a conflict
  refuses(() => planVoid([rule], rule.id, { opId: OP1 }, ctx()), "OPERATION_CONFLICT");
});

test("fold: newest first, voided gone, malformed lines and dangling voids counted in bad", () => {
  const r = (id, opId, at, extra = {}) => ({ kind: "rule", id, opId, recordedAt: at, text: id, stages: ["不分阶段"], by: "owner", note: null, ...extra });
  const a = r("a", OP1, "2026-12-01T00:00:00.000Z");
  const b = r("b", OP2, "2026-12-02T00:00:00.000Z");
  const c = r("c", OP3, "2026-12-03T00:00:00.000Z");
  const v = { kind: "void", id: "v", opId: "44444444-4444-4444-8444-444444444444", recordedAt: "2026-12-04T00:00:00.000Z", targetId: "b" };
  const dangling = { ...v, id: "v2", targetId: "zzz" };
  const voidOfVoid = { ...v, id: "v3", targetId: "v" };
  const junk = [null, 5, "x", { kind: "nope" }, { ...a, id: "j1", text: 3 }, { ...a, id: "j2", stages: ["牛市"] }, { ...a, id: "j3", by: "me" }, { ...a, id: "j4", note: 5 }, { ...a, id: "j5", opId: undefined }, { kind: "void", id: "j6" }];
  const out = foldRules([a, b, c, v, dangling, voidOfVoid, ...junk]);
  assert.deepEqual(out.rules.map((x) => x.id), ["c", "a"]);
  assert.deepEqual([...out.voided], ["b"]);
  assert.equal(out.bad, 2 + junk.length);
  assert.equal(out.byId.get("a"), a);
  assert.equal(out.byOp.get(OP2), b);
  assert.equal(out.byOp.get(v.opId), v);
  assert.equal(out.byId.has("j1"), false);
  assert.deepEqual(foldRules([]).rules, []);
});
