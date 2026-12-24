import test from "node:test";
import assert from "node:assert/strict";
import { LEDGER_FILE, MAX_LINE_NAME, tagKey, foldLedger, lineOf, planDecision, planUndo } from "../line-ledger.mjs";

const meta = (n, extra = {}) => ({ id: `r${n}`, at: `2026-12-14T01:4${n}:00.000Z`, by: "model", run: "run1", why: "同一条线", evidence: ["c1"], ...extra });
const apply = (records, decision, m) => { const p = planDecision(foldLedger(records), decision, m); assert.ok(p.record, JSON.stringify(p)); return [...records, p.record]; };
const undo = (records, targetId, m) => { const p = planUndo(foldLedger(records), records, targetId, m); assert.ok(p.record, JSON.stringify(p)); return [...records, p.record]; };
const line = (id, name, extra = {}) => ({ kind: "line.create", line: { id, name, catalyst: "", events: [], links: [], pending: false, ...extra } });
const twoLines = () => apply(apply([], line("l1", "国产算力"), meta(1)), line("l2", "算力租赁"), meta(2));

test("constants", () => {
  assert.equal(LEDGER_FILE, "lines.jsonl");
  assert.equal(MAX_LINE_NAME, 12);
});

test("tagKey folds width, spaces and case", () => {
  assert.equal(tagKey("DeepSeek概念"), tagKey("ｄeepseek 概念"));
  assert.equal(tagKey(" 算 力　"), "算力");
  assert.equal(tagKey(null), "");
});

test("a tag bound to a line is found under any spelling", () => {
  let r = apply([], line("l1", "国产算力"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "DeepSeek概念", lineId: "l1" }, meta(2));
  const s = foldLedger(r);
  assert.equal(s.tags.get(tagKey("ｄeepseek 概念")).lineId, "l1");
  assert.equal(s.tags.get(tagKey("ｄeepseek 概念")).tag, "DeepSeek概念");
  assert.deepEqual(planDecision(s, { kind: "tag.bind", tag: "deepseek概念", lineId: "l1" }, meta(3)), { noop: true });
});

test("a record carries the meta, the decision and what it takes to describe and undo it", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l1" }, meta(3));
  const p = planDecision(foldLedger(r), { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(4));
  assert.deepEqual(p.record, {
    v: 1, id: "r4", at: "2026-12-14T01:44:00.000Z", by: "model", run: "run1", why: "同一条线", evidence: ["c1"],
    kind: "tag.bind", tag: "算力", lineId: "l2", lineName: "算力租赁",
    before: { lineId: "l1", lineName: "国产算力", generic: false },
  });
});

test("a merged line answers as the one it went into", () => {
  let r = twoLines();
  r = apply(r, { kind: "line.merge", from: "l2", into: "l1" }, meta(3));
  const s = foldLedger(r);
  assert.equal(lineOf(s, "l2").id, "l1");
  assert.equal(lineOf(s, "l1").id, "l1");
  assert.equal(s.lines.get("l2").mergedInto, "l1");
  assert.equal(lineOf(s, "nope"), null);
  assert.equal(r.at(-1).fromName, "算力租赁");
  assert.equal(r.at(-1).intoName, "国产算力");
  // merging the two again, either way round, changes nothing
  assert.deepEqual(planDecision(s, { kind: "line.merge", from: "l1", into: "l2" }, meta(4)), { noop: true });
});

test("undoing a binding puts the tag back and fixes it", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l1" }, meta(3));
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(4));
  r = undo(r, "r4", meta(5, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.tags.get(tagKey("算力")).lineId, "l1");
  assert.ok(s.fixed.has(tagKey("算力")));
  assert.ok(s.undone.has("r4"));
  assert.equal(planDecision(s, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(9)).refused, "这个标签的归属你撤回过，agent 不能再改。");
  assert.equal(planDecision(s, { kind: "tag.generic", tag: "算力" }, meta(9)).refused, "这个标签的归属你撤回过，agent 不能再改。");
  assert.ok(planDecision(s, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(9, { by: "owner" })).record);
});

test("undoing a first binding unbinds the tag", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l1" }, meta(3));
  r = undo(r, "r3", meta(4, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.tags.has(tagKey("算力")), false);
  assert.ok(s.fixed.has(tagKey("算力")));
});

test("a generic tag leaves its line, and undoing it brings the binding back", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "浙江国资", lineId: "l1" }, meta(3));
  r = apply(r, { kind: "tag.generic", tag: "浙江国资" }, meta(4));
  let s = foldLedger(r);
  assert.equal(s.tags.has(tagKey("浙江国资")), false);
  assert.equal(s.generic.get(tagKey("浙江国资")), "浙江国资");
  assert.deepEqual(planDecision(s, { kind: "tag.generic", tag: "浙江 国资" }, meta(5)), { noop: true });
  r = undo(r, "r4", meta(5, { by: "owner" }));
  s = foldLedger(r);
  assert.equal(s.generic.has(tagKey("浙江国资")), false);
  assert.equal(s.tags.get(tagKey("浙江国资")).lineId, "l1");
  assert.ok(s.fixed.has(tagKey("浙江国资")));
});

test("undoing a merge splits the lines and fixes the pair", () => {
  let r = twoLines();
  r = apply(r, { kind: "line.merge", from: "l2", into: "l1" }, meta(3));
  r = undo(r, "r3", meta(4, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(lineOf(s, "l2").id, "l2");
  assert.equal(s.lines.get("l2").mergedInto, null);
  assert.ok(s.fixedMerges.has("l2>l1"));
  assert.equal(planDecision(s, { kind: "line.merge", from: "l2", into: "l1" }, meta(5)).refused, "这两条线你拆开过，agent 不能再并。");
  assert.equal(planDecision(s, { kind: "line.merge", from: "l1", into: "l2" }, meta(5)).refused, "这两条线你拆开过，agent 不能再并。");
  assert.ok(planDecision(s, { kind: "line.merge", from: "l2", into: "l1" }, meta(5, { by: "owner" })).record);
});

test("a rename confirms a pending line, and undoing it brings both back", () => {
  let r = apply([], line("l1", "IT服务Ⅱ", { pending: true }), meta(1));
  let s = foldLedger(r);
  assert.equal(s.lines.get("l1").pending, true);
  r = apply(r, { kind: "line.rename", lineId: "l1", name: " 国产算力 " }, meta(2));
  s = foldLedger(r);
  assert.equal(s.lines.get("l1").name, "国产算力");
  assert.equal(s.lines.get("l1").pending, false);
  assert.deepEqual(r.at(-1).before, { name: "IT服务Ⅱ", pending: true });
  assert.deepEqual(planDecision(s, { kind: "line.rename", lineId: "l1", name: "国产算力" }, meta(3)), { noop: true });
  r = undo(r, "r2", meta(3, { by: "owner" }));
  s = foldLedger(r);
  assert.equal(s.lines.get("l1").name, "IT服务Ⅱ");
  assert.equal(s.lines.get("l1").pending, true);
});

test("a catalyst update is undone to what it was", () => {
  let r = apply([], line("l1", "国产算力", { catalyst: "旧的" }), meta(1));
  const events = [{ date: "2026-12-12", what: "发布会", evidence: ["c2"] }];
  const links = [{ label: "公告", url: "https://example.com/a" }];
  r = apply(r, { kind: "line.catalyst", lineId: "l1", catalyst: "新的", events, links }, meta(2));
  let s = foldLedger(r);
  assert.equal(s.lines.get("l1").catalyst, "新的");
  assert.deepEqual(s.lines.get("l1").events, events);
  assert.deepEqual(s.lines.get("l1").links, links);
  assert.deepEqual(planDecision(s, { kind: "line.catalyst", lineId: "l1", catalyst: "新的", events, links }, meta(3)), { noop: true });
  r = undo(r, "r2", meta(3, { by: "owner" }));
  s = foldLedger(r);
  assert.equal(s.lines.get("l1").catalyst, "旧的");
  assert.deepEqual(s.lines.get("l1").events, []);
});

test("undoing a new line takes it away, once what came after is undone", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(3));
  assert.deepEqual(planUndo(foldLedger(r), r, "r2", meta(4)), { refused: "这一处之后又改过，先撤回后来的那条。" });
  r = undo(r, "r3", meta(4, { by: "owner" }));
  r = undo(r, "r2", meta(5, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.lines.has("l2"), false);
  assert.equal(s.tags.has(tagKey("算力")), false);
  assert.equal(planDecision(s, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(6, { by: "owner" })).refused, "没有这条线。");
});

test("a theme link says who keeps it, and undoing it goes back", () => {
  let r = twoLines();
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent" }, meta(3));
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "owner" }, meta(4));
  let s = foldLedger(r);
  assert.deepEqual(s.themes.get("t1"), { lineId: "l1", owner: "owner" });
  assert.deepEqual(planDecision(s, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "owner" }, meta(5)), { noop: true });
  r = undo(r, "r4", meta(5, { by: "owner" }));
  s = foldLedger(r);
  assert.deepEqual(s.themes.get("t1"), { lineId: "l1", owner: "agent" });
  r = undo(r, "r3", meta(6, { by: "owner" }));
  assert.equal(foldLedger(r).themes.has("t1"), false);
});

test("undoing a theme change hands the theme to the owner", () => {
  let r = twoLines();
  const before = { id: "t1", name: "国产算力", members: ["000001"] };
  const after = { id: "t1", name: "国产算力", members: ["000001", "000002"] };
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "create", before: null, after: before }, meta(3));
  let s = foldLedger(r);
  assert.deepEqual(s.themes.get("t1"), { lineId: "l1", owner: "agent" });
  assert.deepEqual(s.last.get("t1"), before);
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "members", before, after }, meta(4));
  s = foldLedger(r);
  assert.deepEqual(s.last.get("t1"), after);
  r = undo(r, "r4", meta(5, { by: "owner" }));
  s = foldLedger(r);
  assert.equal(s.themes.get("t1").owner, "owner");
  assert.deepEqual(s.last.get("t1"), before);
});

test("retiring a theme leaves its ownership and empties what the agent last wrote", () => {
  let r = twoLines();
  const theme = { id: "t1", name: "游戏" };
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "create", before: null, after: theme }, meta(3));
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "retire", before: theme, after: null }, meta(4));
  const s = foldLedger(r);
  assert.deepEqual(s.themes.get("t1"), { lineId: "l1", owner: "agent" });
  assert.equal(s.last.get("t1"), null);
  assert.equal(s.last.has("t1"), true);
});

test("a name of 13 characters is refused", () => {
  const s = foldLedger(twoLines());
  const refused = "线的名字要有 1 到 12 个字。";
  assert.equal(planDecision(s, line("l3", "一二三四五六七八九十一二三"), meta(3)).refused, refused);
  assert.equal(planDecision(s, line("l3", "  "), meta(3)).refused, refused);
  assert.equal(planDecision(s, { kind: "line.rename", lineId: "l1", name: "一二三四五六七八九十一二三" }, meta(3)).refused, refused);
  assert.ok(planDecision(s, line("l3", "一二三四五六七八九十一二"), meta(3)).record);
});

test("a missing line is refused", () => {
  const s = foldLedger(twoLines());
  const refused = "没有这条线。";
  assert.equal(planDecision(s, { kind: "line.rename", lineId: "l9", name: "x" }, meta(3)).refused, refused);
  assert.equal(planDecision(s, { kind: "line.catalyst", lineId: "l9", catalyst: "", events: [], links: [] }, meta(3)).refused, refused);
  assert.equal(planDecision(s, { kind: "line.merge", from: "l9", into: "l1" }, meta(3)).refused, refused);
  assert.equal(planDecision(s, { kind: "tag.bind", tag: "算力", lineId: "l9" }, meta(3)).refused, refused);
  assert.equal(planDecision(s, { kind: "theme.link", themeId: "t1", lineId: "l9", owner: "agent" }, meta(3)).refused, refused);
});

test("a decision the ledger cannot read is refused, and so is a line id already taken", () => {
  const s = foldLedger(twoLines());
  assert.equal(planDecision(s, { kind: "line.paint" }, meta(3)).refused, "这个决定看不懂。");
  assert.equal(planDecision(s, { kind: "tag.bind", tag: " ", lineId: "l1" }, meta(3)).refused, "这个决定看不懂。");
  assert.equal(planDecision(s, null, meta(3)).refused, "这个决定看不懂。");
  assert.equal(planDecision(s, line("l1", "别的"), meta(3)).refused, "这条线已经有了。");
});

test("a record undone once cannot be undone again, nor can an undo", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l1" }, meta(3));
  r = undo(r, "r3", meta(4, { by: "owner" }));
  const s = foldLedger(r);
  assert.deepEqual(planUndo(s, r, "r3", meta(5)), { refused: "这一条已经撤回过了。" });
  assert.deepEqual(planUndo(s, r, "r4", meta(5)), { refused: "这一条已经撤回过了。" });
  assert.deepEqual(planUndo(s, r, "r99", meta(5)), { refused: "没有这条记录。" });
  assert.deepEqual(r.at(-1), { v: 1, id: "r4", at: "2026-12-14T01:44:00.000Z", by: "owner", run: "run1", why: "同一条线", evidence: ["c1"], kind: "undo", target: "r3" });
});

test("lines that are not records of this version are skipped", () => {
  assert.doesNotThrow(() => foldLedger([{ v: 2 }, "x", null, 7, [], { v: 1, kind: "line.paint", id: "z" }]));
  const r = twoLines();
  const s = foldLedger([{ v: 2, kind: "line.create", id: "q", line: { id: "l9", name: "x" } }, null, ...r, { v: 1, id: "u", kind: "undo", target: "nope" }, "junk"]);
  assert.deepEqual([...s.lines.keys()], ["l1", "l2"]);
  assert.equal(s.undone.size, 0);
  // a repeated record id counts once
  const again = foldLedger([...r, { ...r[1], line: { ...r[1].line, name: "别的" } }]);
  assert.equal(again.lines.get("l2").name, "算力租赁");
});

test("folding is deterministic and does not share objects with the records", () => {
  let r = apply([], line("l1", "国产算力", { events: [{ date: "2026-12-12", what: "x", evidence: [] }] }), meta(1));
  const a = foldLedger(r);
  a.lines.get("l1").events.push({ date: "x", what: "y", evidence: [] });
  const b = foldLedger(r);
  assert.equal(b.lines.get("l1").events.length, 1);
  assert.deepEqual(foldLedger(r), b);
});

test("an older record cannot be undone while a later one on the same tag stands", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "x", lineId: "l1" }, meta(4));
  r = apply(r, { kind: "tag.bind", tag: "X", lineId: "l2" }, meta(5));
  assert.deepEqual(planUndo(foldLedger(r), r, "r4", meta(6)), { refused: "这一处之后又改过，先撤回后来的那条。" });
  r = undo(r, "r5", meta(6, { by: "owner" }));
  assert.equal(foldLedger(r).tags.get(tagKey("x")).lineId, "l1");
  r = undo(r, "r4", meta(7, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.tags.has(tagKey("x")), false);
  assert.ok(s.fixed.has(tagKey("x")));
});

test("a later record on something else does not hold an undo back", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "x", lineId: "l1" }, meta(3));
  r = apply(r, { kind: "line.rename", lineId: "l1", name: "算力" }, meta(4));
  r = apply(r, { kind: "tag.bind", tag: "y", lineId: "l1" }, meta(5));
  assert.ok(planUndo(foldLedger(r), r, "r3", meta(6)).record);
  assert.ok(planUndo(foldLedger(r), r, "r4", meta(6)).record);
});

test("an older theme change cannot be undone while a later one stands", () => {
  let r = twoLines();
  const a = { id: "t1", name: "国产算力", members: ["000001"] };
  const b = { id: "t1", name: "国产算力", members: ["000001", "000002"] };
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "create", before: null, after: a }, meta(3));
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "members", before: a, after: b }, meta(4));
  assert.deepEqual(planUndo(foldLedger(r), r, "r3", meta(5)), { refused: "这一处之后又改过，先撤回后来的那条。" });
  r = undo(r, "r4", meta(5, { by: "owner" }));
  r = undo(r, "r3", meta(6, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.last.get("t1"), null);
  assert.equal(s.themes.get("t1").owner, "owner");
});

test("a merge holds back undoing either line's earlier change", () => {
  let r = twoLines();
  r = apply(r, { kind: "line.rename", lineId: "l2", name: "华为算力" }, meta(3));
  r = apply(r, { kind: "line.merge", from: "l2", into: "l1" }, meta(4));
  assert.equal(planUndo(foldLedger(r), r, "r3", meta(5)).refused, "这一处之后又改过，先撤回后来的那条。");
});

test("records carry the names on both sides", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "浙江国资", lineId: "l1" }, meta(3));
  r = apply(r, { kind: "tag.generic", tag: "浙江国资" }, meta(4));
  assert.deepEqual(r.at(-1).before, { lineId: "l1", lineName: "国产算力" });
  r = apply(r, { kind: "theme.link", themeId: "t1", themeName: "国产算力", lineId: "l1", owner: "agent" }, meta(5));
  r = apply(r, { kind: "theme.link", themeId: "t1", themeName: "国产算力", lineId: "l2", owner: "agent" }, meta(6));
  const link = r.at(-1);
  assert.equal(link.themeName, "国产算力");
  assert.equal(link.lineName, "算力租赁");
  assert.deepEqual(link.before, { lineId: "l1", lineName: "国产算力", owner: "agent" });
});

test("stray fields on a decision do not reach the record", () => {
  const s = foldLedger(twoLines());
  const p = planDecision(s, { kind: "line.merge", from: "l2", into: "l1", before: { evil: 1 }, v: 9, themeName: "x" }, meta(3));
  assert.deepEqual(p.record, { v: 1, id: "r3", at: "2026-12-14T01:43:00.000Z", by: "model", run: "run1", why: "同一条线", evidence: ["c1"],
    kind: "line.merge", from: "l2", into: "l1", fromName: "算力租赁", intoName: "国产算力" });
  const c = planDecision(s, { kind: "theme.change", themeId: "t1", themeName: 5, lineId: "l1", action: "create", before: null, after: {}, extra: 1 }, meta(3));
  assert.equal("themeName" in c.record, false);
  assert.equal("extra" in c.record, false);
});

test("a theme on a merged-away line can be linked to the line it went into", () => {
  let r = apply(twoLines(), { kind: "theme.link", themeId: "mine", lineId: "l2", owner: "owner" }, meta(3, { by: "owner" }));
  r = apply(r, { kind: "line.merge", from: "l2", into: "l1" }, meta(4, { by: "owner" }));
  r = apply(r, { kind: "theme.link", themeId: "mine", lineId: "l1", owner: "owner" }, meta(5, { by: "rule" }));
  assert.deepEqual(foldLedger(r).themes.get("mine"), { lineId: "l1", owner: "owner" });
  assert.deepEqual(planDecision(foldLedger(r), { kind: "theme.link", themeId: "mine", lineId: "l1", owner: "owner" }, meta(6)), { noop: true });
});

test("a record keeps the trading day it is about, when meta names a real one", () => {
  const d = { kind: "line.create", line: { id: "lx", name: "量子", catalyst: "", events: [], links: [], pending: false } };
  const at = "2026-12-11T23:30:00.000Z";
  assert.equal(planDecision(foldLedger([]), d, { id: "a", at, by: "model", day: "2026-12-11" }).record.day, "2026-12-11");
  assert.equal("day" in planDecision(foldLedger([]), d, { id: "b", at, by: "model" }).record, false);
  assert.equal("day" in planDecision(foldLedger([]), d, { id: "c", at, by: "model", day: "12-11" }).record, false);
});

test("a line's ignition is kept, and a model cannot move an ignition already set", () => {
  let r = apply([], line("l1", "量子科技"), meta(1));
  assert.equal(foldLedger(r).lines.get("l1").ignition, null);
  r = apply(r, { kind: "line.ignition", lineId: "l1", date: "2026-11-30" }, meta(2));
  assert.deepEqual(r.at(-1), {
    v: 1, id: "r2", at: "2026-12-14T01:42:00.000Z", by: "model", run: "run1", why: "同一条线", evidence: ["c1"],
    kind: "line.ignition", lineId: "l1", lineName: "量子科技", date: "2026-11-30", before: { date: null },
  });
  const s = foldLedger(r);
  assert.equal(s.lines.get("l1").ignition, "2026-11-30");
  assert.deepEqual(planDecision(s, { kind: "line.ignition", lineId: "l1", date: "2026-11-27" }, meta(3)), { refused: "起爆日已经定了，要改先撤回。" });
  assert.deepEqual(planDecision(s, { kind: "line.ignition", lineId: "l1", date: "2026-11-27" }, meta(3, { by: "rule" })), { refused: "起爆日已经定了，要改先撤回。" });
  assert.deepEqual(planDecision(s, { kind: "line.ignition", lineId: "l1", date: "2026-11-30" }, meta(3)), { noop: true });
  assert.equal(planDecision(s, { kind: "line.ignition", lineId: "l1", date: "2026-02-30" }, meta(3, { by: "owner" })).refused, "这个决定看不懂。");
  assert.equal(planDecision(s, { kind: "line.ignition", lineId: "nope", date: "2026-11-30" }, meta(3, { by: "owner" })).refused, "没有这条线。");
});

test("the owner can move an ignition already set", () => {
  let r = apply([], line("l1", "量子科技"), meta(1));
  r = apply(r, { kind: "line.ignition", lineId: "l1", date: "2026-11-27" }, meta(2));
  r = apply(r, { kind: "line.ignition", lineId: "l1", date: "2026-11-30" }, meta(3, { by: "owner" }));
  assert.deepEqual(r.at(-1).before, { date: "2026-11-27" });
  assert.equal(foldLedger(r).lines.get("l1").ignition, "2026-11-30");
});

test("undo of line.ignition brings the date before back", () => {
  let r = apply([], line("l1", "量子科技"), meta(1));
  r = apply(r, { kind: "line.ignition", lineId: "l1", date: "2026-11-27" }, meta(2));
  r = apply(r, { kind: "line.ignition", lineId: "l1", date: "2026-11-30" }, meta(3, { by: "owner" }));
  // A catalyst written after it does not hold the ignition's undo back.
  r = apply(r, { kind: "line.catalyst", lineId: "l1", catalyst: "新的", events: [], links: [] }, meta(4));
  r = undo(r, "r3", meta(5, { by: "owner" }));
  let s = foldLedger(r);
  assert.equal(s.lines.get("l1").ignition, "2026-11-27");
  assert.equal(s.lines.get("l1").catalyst, "新的");
  assert.deepEqual(planUndo(s, r, "r2", meta(6, { by: "owner" })).record?.target, "r2");
  r = undo(r, "r2", meta(6, { by: "owner" }));
  s = foldLedger(r);
  assert.equal(s.lines.get("l1").ignition, null);
  // Once undone, a model may set it again.
  assert.ok(planDecision(s, { kind: "line.ignition", lineId: "l1", date: "2026-11-30" }, meta(7)).record);
});

test("a theme change may adopt a role or write an ignition, and undoing it keeps the keeper", () => {
  let r = twoLines();
  const before = { id: "t1", name: "量子科技" };
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent" }, meta(3, { by: "rule" }));
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "role", before, after: { ...before, x: 1 } }, meta(4, { by: "owner" }));
  r = apply(r, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "ignition", before: { ...before, x: 1 }, after: { ...before, x: 2 } }, meta(5));
  assert.deepEqual(foldLedger(r).last.get("t1"), { ...before, x: 2 });
  r = undo(r, "r5", meta(6, { by: "owner" }));
  r = undo(r, "r4", meta(7, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.themes.get("t1").owner, "agent");
  assert.deepEqual(s.last.get("t1"), before);
});

// ---- decisions a session records (by "session") ----

const FIXED_TAG = "这个标签的归属你撤回过，agent 不能再改。";
const FIXED_THEME = "这个题材归谁管是你定的，agent 不能再改。";

test("a session's decision is its own on the record and is held back as the model's is", () => {
  let r = twoLines();
  r = apply(r, { kind: "tag.bind", tag: "算力", lineId: "l1" }, meta(3, { by: "session", run: null, why: "六只涨停都写着算力" }));
  assert.deepEqual([r.at(-1).by, r.at(-1).why], ["session", "六只涨停都写着算力"]);
  r = apply(r, { kind: "line.merge", from: "l2", into: "l1" }, meta(4, { by: "session" }));
  r = undo(r, "r4", meta(5, { by: "owner" }));
  r = undo(r, "r3", meta(6, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.tags.has(tagKey("算力")), false, "undone, the tag is unbound as with the model's");
  assert.deepEqual(planDecision(s, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(7, { by: "session" })), { refused: FIXED_TAG });
  assert.deepEqual(planDecision(s, { kind: "line.merge", from: "l2", into: "l1" }, meta(7, { by: "session" })), { refused: "这两条线你拆开过，agent 不能再并。" });
  assert.ok(planDecision(s, { kind: "tag.bind", tag: "算力", lineId: "l2" }, meta(7, { by: "owner" })).record, "the owner is not held back");
  // An ignition already set is the owner's to move, as with the model.
  let lit = apply(twoLines(), { kind: "line.ignition", lineId: "l1", date: "2026-12-01" }, meta(3));
  assert.deepEqual(planDecision(foldLedger(lit), { kind: "line.ignition", lineId: "l1", date: "2026-12-02" }, meta(4, { by: "session" })), { refused: "起爆日已经定了，要改先撤回。" });
  assert.throws(() => planDecision(foldLedger([]), line("l1", "x"), meta(1, { by: "someone" })), TypeError);
});

test("a theme handed to the agent keeps the theme as it stood, so the hand-edit check starts from it", () => {
  let r = twoLines();
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "owner" }, meta(3, { by: "rule" }));
  const theme = { id: "t1", name: "JEPA", cores: [{ symbol: "sh600000", name: "浦发银行", role: "龙头" }] };
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent", theme }, meta(4, { by: "session" }));
  assert.deepEqual(r.at(-1).theme, theme);
  assert.deepEqual(r.at(-1).before, { lineId: "l1", lineName: "国产算力", owner: "owner" });
  const s = foldLedger(r);
  assert.deepEqual(s.themes.get("t1"), { lineId: "l1", owner: "agent" });
  assert.deepEqual(s.last.get("t1"), theme);
  // A theme of another id, or one handed back to the owner, is not kept.
  const other = planDecision(foldLedger(r), { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "owner", theme }, meta(5, { by: "session" }));
  assert.equal("theme" in other.record, false);
  const wrong = planDecision(foldLedger(twoLines()), { kind: "theme.link", themeId: "t2", lineId: "l1", owner: "agent", theme }, meta(5, { by: "session" }));
  assert.equal("theme" in wrong.record, false);
});

test("who keeps a theme, once the owner said it or undid an agent's say, is not the agent's to change", () => {
  let r = twoLines();
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "owner" }, meta(3, { by: "rule" }));
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent" }, meta(4, { by: "session" }));
  r = undo(r, "r4", meta(5, { by: "owner" }));
  let s = foldLedger(r);
  assert.equal(s.themes.get("t1").owner, "owner");
  assert.deepEqual(planDecision(s, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent" }, meta(6, { by: "session" })), { refused: FIXED_THEME });
  assert.deepEqual(planDecision(s, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent" }, meta(6, { by: "model" })), { refused: FIXED_THEME });
  // The rules still keep the link on the line it moved to.
  assert.ok(planDecision(s, { kind: "theme.link", themeId: "t1", lineId: "l2", owner: "owner" }, meta(6, { by: "rule" })).record);
  // The owner says it himself: from then on no session moves it either way.
  r = apply(r, { kind: "theme.link", themeId: "t2", lineId: "l2", owner: "agent" }, meta(6, { by: "rule" }));
  r = apply(r, { kind: "theme.link", themeId: "t2", lineId: "l2", owner: "owner" }, meta(7, { by: "owner" }));
  s = foldLedger(r);
  assert.deepEqual(planDecision(s, { kind: "theme.link", themeId: "t2", lineId: "l2", owner: "agent" }, meta(8, { by: "session" })), { refused: FIXED_THEME });
  assert.ok(planDecision(s, { kind: "theme.link", themeId: "t2", lineId: "l2", owner: "agent" }, meta(8, { by: "owner" })).record);
});

// --- 按词归（盘后新词第二段） ---
import { wordIn, isMatchWord } from "../line-ledger.mjs";

test("wordIn: English as a whole word, a hyphen a break; Han by containing", () => {
  assert.equal(wordIn("JEPA", "参股考拉悠然（JEPA概念）"), true);
  assert.equal(wordIn("JEPA", "WA-JEPA世界模型"), true);
  assert.equal(wordIn("jepa", "JEPA"), true);
  assert.equal(wordIn("MATCH", "MATCHING法案"), false);
  assert.equal(wordIn("JEPA", "JEPAX"), false);
  assert.equal(wordIn("稀土", "稀土永磁"), true);
  assert.equal(wordIn("", "x"), false);
  assert.equal(isMatchWord("JEPA"), true);
  assert.equal(isMatchWord("A-B"), false);
  assert.equal(isMatchWord("AB"), false);
  assert.equal(isMatchWord("光"), false);
  assert.equal(isMatchWord("卫星"), true);
});

test("a word bound by the word: folded with match, not a noop over a plain bind, undone back to it", () => {
  let r = apply([], line("l1", "JEPA·世界模型"), meta(1));
  r = apply(r, { kind: "tag.bind", tag: "JEPA", lineId: "l1" }, meta(2));
  assert.equal(foldLedger(r).tags.get("jepa").match, undefined);
  const p = planDecision(foldLedger(r), { kind: "tag.bind", tag: "JEPA", lineId: "l1", match: "word" }, meta(3));
  assert.ok(p.record);
  assert.equal(p.record.match, "word");
  assert.deepEqual(p.record.before, { lineId: "l1", lineName: "JEPA·世界模型", generic: false });
  r = [...r, p.record];
  assert.equal(foldLedger(r).tags.get("jepa").match, "word");
  assert.deepEqual(planDecision(foldLedger(r), { kind: "tag.bind", tag: "jepa", lineId: "l1", match: "word" }, meta(4)), { noop: true });
  // A plain bind to the same line leaves the word bind as it is (only an undo takes it back).
  assert.deepEqual(planDecision(foldLedger(r), { kind: "tag.bind", tag: "JEPA", lineId: "l1" }, meta(4)), { noop: true });
  r = undo(r, "r3", meta(5, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.tags.get("jepa").lineId, "l1");
  assert.equal(s.tags.get("jepa").match, undefined);
});

test("undoing a word bind that replaced a word bind puts the word bind back", () => {
  let r = apply(apply([], line("l1", "甲"), meta(1)), line("l2", "乙"), meta(2));
  r = apply(r, { kind: "tag.bind", tag: "JEPA", lineId: "l1", match: "word" }, meta(3));
  const p = planDecision(foldLedger(r), { kind: "tag.bind", tag: "JEPA", lineId: "l2" }, meta(4));
  assert.deepEqual(p.record.before, { lineId: "l1", lineName: "甲", generic: false, match: "word" });
  r = undo([...r, p.record], "r4", meta(5, { by: "owner" }));
  assert.deepEqual(foldLedger(r).tags.get("jepa"), { tag: "JEPA", lineId: "l1", match: "word" });
});

test("a word too short, or another match, is refused", () => {
  const r = apply([], line("l1", "甲"), meta(1));
  for (const tag of ["AB", "光", "A-B"])
    assert.equal(planDecision(foldLedger(r), { kind: "tag.bind", tag, lineId: "l1", match: "word" }, meta(2)).refused, "按词归的词要英文至少 3 个字符、汉字至少 2 个字。");
  assert.equal(planDecision(foldLedger(r), { kind: "tag.bind", tag: "JEPA", lineId: "l1", match: "tag" }, meta(2)).refused, "这个决定看不懂。");
});

test("a record keeps where it came from (origin) when the meta has a whole one", () => {
  const origin = { kind: "newWord", word: "JEPA", record: "w1" };
  const p = planDecision(foldLedger([]), line("l1", "甲"), meta(1, { origin }));
  assert.deepEqual(p.record.origin, origin);
  assert.equal(Object.hasOwn(planDecision(foldLedger([]), line("l1", "甲"), meta(1, { origin: { kind: "newWord", record: "w1" } })).record, "origin"), false);
  assert.equal(Object.hasOwn(planDecision(foldLedger([]), line("l1", "甲"), meta(1)).record, "origin"), false);
});

// 2026-12-18: a theme deleted from the list (DELETE /api/themes/:id) ends its link on record.
test("a theme unlinked is no longer linked, is kept as deleted by whom, and cannot be undone", () => {
  let r = twoLines();
  r = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l1", owner: "agent", theme: { id: "t1", name: "甲" } }, meta(3));
  r = apply(r, { kind: "line.merge", from: "l1", into: "l2" }, meta(4));
  const p = planDecision(foldLedger(r), { kind: "theme.unlink", themeId: "t1", themeName: "甲" }, meta(5, { by: "owner" }));
  assert.deepEqual(
    { kind: p.record.kind, themeId: p.record.themeId, themeName: p.record.themeName, lineId: p.record.lineId, lineName: p.record.lineName, before: p.record.before },
    { kind: "theme.unlink", themeId: "t1", themeName: "甲", lineId: "l2", lineName: "算力租赁", before: { lineId: "l1", lineName: "算力租赁", owner: "agent" } },
  );
  r = [...r, p.record];
  const s = foldLedger(r);
  assert.equal(s.themes.has("t1"), false);
  assert.equal(s.last.has("t1"), false);
  assert.deepEqual(s.removed.get("t1"), { lineId: "l2", owner: "agent", by: "owner" });
  // Nothing linked: nothing to end.
  assert.deepEqual(planDecision(s, { kind: "theme.unlink", themeId: "t1" }, meta(6, { by: "owner" })), { noop: true });
  assert.equal(planUndo(s, r, "r5", meta(7, { by: "owner" })).refused, "删掉的题材要回来，在名单里重新加。");
  // Nor can an earlier record about the theme be undone once it is gone.
  assert.ok(planUndo(s, r, "r3", meta(7, { by: "owner" })).refused);
  // Linked again (put back on the list): no longer deleted.
  const back = apply(r, { kind: "theme.link", themeId: "t1", lineId: "l2", owner: "owner" }, meta(8, { by: "rule" }));
  assert.equal(foldLedger(back).removed.has("t1"), false);
  assert.equal(foldLedger(back).themes.get("t1").owner, "owner");
});

test("teach is kept on a record", () => {
  const s = foldLedger(twoLines());
  const plan = (teach) => planDecision(s, { kind: "theme.change", themeId: "t1", lineId: "l1", action: "role", before: { id: "t1" }, after: { id: "t1" } }, meta(3, { by: "owner", teach })).record;
  assert.equal(plan("op-1").teach, "op-1");
  for (const bad of [undefined, null, "", 7, {}]) assert.equal(Object.hasOwn(plan(bad), "teach"), false);
});

test("undoing an edit of a theme no line is linked to makes no link", () => {
  const edit = { kind: "theme.change", themeId: "t1", lineId: null, action: "edit", before: { id: "t1", name: "旧" }, after: { id: "t1", name: "新" } };
  let r = apply([], edit, meta(1, { by: "owner" }));
  assert.equal(foldLedger(r).last.get("t1").name, "新");
  r = undo(r, "r1", meta(2, { by: "owner" }));
  const s = foldLedger(r);
  assert.equal(s.themes.has("t1"), false);
  assert.equal(s.fixedThemes.has("t1"), false);
  assert.equal(s.last.get("t1").name, "旧");
});
