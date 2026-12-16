import test from "node:test";
import assert from "node:assert/strict";
import { buildNamingEvidence, validateNaming, decisionsOf, NAMING_HINT, EXAMPLE_WHY } from "../line-naming.mjs";
import { foldLedger, planDecision } from "../line-ledger.mjs";

const meta = (n) => ({ id: `r${n}`, at: "2026-12-14T01:40:00.000Z", by: "model", run: null, why: "", evidence: [] });
const apply = (records, decision, n) => { const p = planDecision(foldLedger(records), decision, meta(n)); assert.ok(p.record, JSON.stringify(p)); return [...records, p.record]; };
const line = (id, name, pending = false) => ({ kind: "line.create", line: { id, name, catalyst: "催化", events: [], links: [], pending } });
const stock = (symbol, name, streak, reasons) => ({ symbol, name, streak, reasons });

function ledgerState() {
  let r = apply([], line("l1", "国产算力"), 1);
  r = apply(r, { kind: "tag.bind", tag: "华为昇腾", lineId: "l1" }, 2);
  r = apply(r, line("l2", "旧名字", true), 3);
  r = apply(r, line("l3", "并掉的"), 4);
  r = apply(r, { kind: "line.merge", from: "l3", into: "l1" }, 5);
  return foldLedger(r);
}
const candidate = (tag, members, extra = {}) => ({ key: `tag:${tag}`, lineId: null, name: tag, tag, candidate: true, limitUpCount: members.length, leader: members[0], members, ...extra });
const CANDIDATES = [
  candidate("DeepSeek概念", [stock("sh600797", "浙大网新", 3, ["DeepSeek概念", "智算云服务"]), stock("sz000409", "云鼎科技", 2, ["DeepSeek概念", "智能矿山"])]),
  candidate("量子科技", [stock("sz000818", "航锦科技", 2, ["量子科技"])]),
];
const NEWS = [
  { time: "2026-12-14 09:10", source: "新浪7×24", title: "国产算力利好政策出台，多地智算中心加速建设并落地新的订单", summary: "摘要", url: "https://example.cn/a" },
  { time: "2026-12-13 20:00", source: "淘股吧·行者", title: "量子科技催化", summary: "", url: "http://example.cn/b" },
  { time: "2026-12-09 20:00", source: "旧", title: "太旧了", summary: "", url: null },
];
const EVIDENCE = buildNamingEvidence({ date: "2026-12-14", at: "2026-12-14T01:40:00.000Z", candidates: CANDIDATES, state: ledgerState(), news: NEWS, rules: ["规则一"] });

const good = () => ({ candidates: [
  { id: "c1", decision: "continues", lineId: "l1", events: [], tags: ["DeepSeek概念", "智算云服务"], why: "和国产算力是同一批股票", evidence: ["c1", "l:l1", "n1"] },
  { id: "c2", decision: "generic", events: [], tags: [], why: "太泛", evidence: [] },
], merges: [], renames: [] });
const expectError = (fn, category) => assert.throws(fn, (e) => e instanceof RangeError && e.category === category && typeof e.message === "string" && e.message !== "");

test("a well-formed answer passes and becomes decisions in order", () => {
  const out = validateNaming(JSON.stringify(good()), EVIDENCE);
  assert.deepEqual(decisionsOf(out, EVIDENCE, { newId: () => "x" }).map((d) => [d.kind, d.tag ?? d.line?.name]),
    [["tag.bind", "DeepSeek概念"], ["tag.bind", "智算云服务"], ["tag.generic", "量子科技"]]);
});

test("the decisions are accepted by the ledger", () => {
  const a = good();
  a.candidates[1] = { id: "c2", decision: "new", name: "量子科技", catalyst: "量子催化", events: [{ date: "2026-12-13", what: "消息", evidence: ["n2"] }], tags: ["量子科技"], why: "新题材", evidence: ["c2", "n2"] };
  a.renames = [{ lineId: "l2", name: "新名字", why: "认出来了", evidence: ["l:l2"] }];
  a.merges = [{ from: "l2", into: "l1", why: "同一个", evidence: ["l:l1", "l:l2"] }];
  const decisions = decisionsOf(validateNaming(a, EVIDENCE), EVIDENCE, { newId: () => "q1" });
  assert.deepEqual(decisions.map((d) => d.kind), ["line.create", "tag.bind", "tag.bind", "tag.bind", "line.rename", "line.merge"]);
  // Replay on the same two lines the evidence was built from.
  let r = apply([], line("l1", "国产算力"), 1);
  r = apply(r, line("l2", "旧名字", true), 2);
  decisions.forEach((d, i) => { r = apply(r, d, 10 + i); });
  const now = foldLedger(r);
  assert.equal(now.lines.get("q1").name, "量子科技");
  assert.equal(now.tags.get("量子科技").lineId, "q1");
  assert.equal(now.lines.get("l2").mergedInto, "l1");
});

test("a new line needs a name of at most twelve characters and a news item behind it", () => {
  const a = good();
  a.candidates[0] = { id: "c1", decision: "new", name: "一二三四五六七八九十一二三", catalyst: "催化", events: [], tags: ["DeepSeek概念"], why: "新", evidence: ["c1", "n1"] };
  expectError(() => validateNaming(a, EVIDENCE), "SCHEMA");
  a.candidates[0].name = "算力新线";
  a.candidates[0].evidence = ["c1"];
  expectError(() => validateNaming(a, EVIDENCE), "REFERENCE");
  a.candidates[0].evidence = ["c1", "n1"];
  assert.ok(validateNaming(a, EVIDENCE));
  a.candidates[0].catalyst = "";
  expectError(() => validateNaming(a, EVIDENCE), "SCHEMA");
});

test("a line or a tag that is not in the evidence is refused", () => {
  const a = good();
  a.candidates[0].lineId = "l9";
  expectError(() => validateNaming(a, EVIDENCE), "REFERENCE");
  const b = good();
  b.candidates[0].tags = ["DeepSeek概念", "量子科技"];
  expectError(() => validateNaming(b, EVIDENCE), "REFERENCE");
  const c = good();
  c.candidates[0].tags = ["智算云服务"];
  expectError(() => validateNaming(c, EVIDENCE), "REFERENCE");
  const d = good();
  d.candidates[0].evidence = ["n99"];
  expectError(() => validateNaming(d, EVIDENCE), "REFERENCE");
  const e = good();
  e.merges = [{ from: "l1", into: "l1", why: "x", evidence: [] }];
  expectError(() => validateNaming(e, EVIDENCE), "REFERENCE");
  const f = good();
  f.renames = [{ lineId: "l3", name: "x", why: "x", evidence: [] }];
  expectError(() => validateNaming(f, EVIDENCE), "REFERENCE");
});

test("shape problems are SCHEMA", () => {
  expectError(() => validateNaming("不是 json", EVIDENCE), "SCHEMA");
  expectError(() => validateNaming([], EVIDENCE), "SCHEMA");
  expectError(() => validateNaming({ ...good(), extra: 1 }, EVIDENCE), "SCHEMA");
  const a = good(); a.candidates[0].decision = "maybe";
  expectError(() => validateNaming(a, EVIDENCE), "SCHEMA");
  const b = good(); delete b.candidates[0].why;
  expectError(() => validateNaming(b, EVIDENCE), "SCHEMA");
  const c = good(); c.candidates[0].events = [{ date: "2026-02-30", what: "x", evidence: ["n1"] }];
  expectError(() => validateNaming(c, EVIDENCE), "SCHEMA");
  // A day past the month's end is refused, not thrown as a bare "Invalid time value".
  const c2 = good(); c2.candidates[0].events = [{ date: "2026-12-32", what: "x", evidence: ["n1"] }];
  expectError(() => validateNaming(c2, EVIDENCE), "SCHEMA");
  const d = good(); d.renames = [{ lineId: "l2", name: "一二三四五六七八九十一二三", why: "x", evidence: [] }];
  expectError(() => validateNaming(d, EVIDENCE), "SCHEMA");
  const e = good(); e.candidates[0].events = [{ date: "2026-12-13", what: "x", evidence: ["c1"] }];
  expectError(() => validateNaming(e, EVIDENCE), "REFERENCE");
});

test("a link or markup anywhere is refused", () => {
  const bad = good(); bad.candidates[0].why = "见 http://x.cn";
  expectError(() => validateNaming(bad, EVIDENCE), "TEXT");
  const markup = good(); markup.renames = [{ lineId: "l2", name: "<b>", why: "x", evidence: [] }];
  expectError(() => validateNaming(markup, EVIDENCE), "TEXT");
});

test("every candidate must be answered once", () => {
  const a = good(); a.candidates.pop();
  expectError(() => validateNaming(a, EVIDENCE), "SCHEMA");
  const b = good(); b.candidates.push({ ...b.candidates[1] });
  expectError(() => validateNaming(b, EVIDENCE), "SCHEMA");
});

test("a new line takes its links from the news it cites, never from the model", () => {
  const a = good();
  a.candidates[0] = { id: "c1", decision: "new", name: "算力新线", catalyst: "催化", events: [{ date: "2026-12-13", what: "事", evidence: ["n2"] }], tags: ["DeepSeek概念"], why: "新", evidence: ["c1", "n1", "n2"] };
  const create = decisionsOf(validateNaming(a, EVIDENCE), EVIDENCE, { newId: () => "q1" }).find((d) => d.kind === "line.create");
  assert.deepEqual(create.line.links, [{ label: "国产算力利好政策出台，多地智算中心加速建设并落地新的订单", url: "https://example.cn/a" }]);
  assert.equal(create.line.pending, false);
  assert.equal(create.line.id, "q1");
  a.candidates[0].links = [{ label: "x", url: "https://evil.cn" }];
  expectError(() => validateNaming(a, EVIDENCE), "TEXT");
  delete a.candidates[0].links;
  a.candidates[0].links = "x";
  expectError(() => validateNaming(a, EVIDENCE), "SCHEMA");
});

test("the label is the first forty characters of the title", () => {
  const long = "一".repeat(60);
  const evidence = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: CANDIDATES, state: ledgerState(), news: [{ time: "2026-12-14 09:00", source: "s", title: long, summary: "", url: "https://e.cn/1" }] });
  const a = good();
  a.candidates[0] = { id: "c1", decision: "new", name: "算力新线", catalyst: "催化", events: [], tags: ["DeepSeek概念"], why: "新", evidence: ["c1", "n1"] };
  const create = decisionsOf(validateNaming(a, evidence), evidence, { newId: () => "q1" })[0];
  assert.equal([...create.line.links[0].label].length, 40);
});

test("a rename turns into a line.rename decision", () => {
  const a = good();
  a.renames = [{ lineId: "l2", name: "新名字", why: "认出来了", evidence: ["l:l2"] }];
  const out = decisionsOf(validateNaming(a, EVIDENCE), EVIDENCE, { newId: () => "x" });
  assert.deepEqual(out.at(-1), { kind: "line.rename", lineId: "l2", name: "新名字", why: "认出来了", evidence: ["l:l2"] });
});

test("every decision carries the reason and the evidence the model gave for it", () => {
  const a = good();
  a.candidates[1] = { id: "c2", decision: "new", name: "量子科技", catalyst: "量子催化", events: [{ date: "2026-12-13", what: "消息", evidence: ["n2"] }], tags: ["量子科技"], why: "新题材", evidence: ["c2", "n2"] };
  a.renames = [{ lineId: "l2", name: "新名字", why: "认出来了", evidence: ["l:l2"] }];
  a.merges = [{ from: "l2", into: "l1", why: "同一个", evidence: ["l:l1", "l:l2"] }];
  const decisions = decisionsOf(validateNaming(a, EVIDENCE), EVIDENCE, { newId: () => "q1" });
  assert.deepEqual(decisions.map((d) => [d.kind, d.tag ?? d.line?.name ?? d.name ?? d.from, d.why, d.evidence]), [
    ["line.create", "量子科技", "新题材", ["c2", "n2"]],
    ["tag.bind", "DeepSeek概念", "和国产算力是同一批股票", ["c1", "l:l1", "n1"]],
    ["tag.bind", "智算云服务", "和国产算力是同一批股票", ["c1", "l:l1", "n1"]],
    ["tag.bind", "量子科技", "新题材", ["c2", "n2"]],
    ["line.rename", "新名字", "认出来了", ["l:l2"]],
    ["line.merge", "l2", "同一个", ["l:l1", "l:l2"]],
  ]);
  // A tag found too wide keeps the reason it was found so.
  const generic = decisionsOf(validateNaming(good(), EVIDENCE), EVIDENCE, { newId: () => "x" }).at(-1);
  assert.deepEqual([generic.kind, generic.tag, generic.why, generic.evidence], ["tag.generic", "量子科技", "太泛", []]);
});

test("the evidence is cut to eight candidates, twenty members, sixty news items of the last three days", () => {
  const members = Array.from({ length: 25 }, (_, i) => stock(`s${i}`, `股${i}`, 1, ["标签"]));
  const many = Array.from({ length: 10 }, (_, i) => candidate(`标签${i}`, members));
  const news = Array.from({ length: 70 }, (_, i) => ({ time: `2026-12-14 ${String(Math.floor(i / 60) + 8).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`, source: "s", title: `t${i}`, summary: "", url: null }));
  news.push({ time: "2026-12-11 23:59", source: "s", title: "三天前", summary: "", url: null }, { time: "2026-12-10 23:59", source: "s", title: "四天前", summary: "", url: null });
  const evidence = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: many, state: ledgerState(), news });
  assert.equal(evidence.candidates.length, 8);
  assert.equal(evidence.candidates[7].id, "c8");
  assert.equal(evidence.candidates[0].members.length, 20);
  assert.equal(evidence.news.length, 60);
  assert.equal(evidence.news[0].id, "n1");
  assert.ok(evidence.news[0].time > evidence.news[59].time);
  const small = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: [], state: ledgerState(), news });
  assert.equal(small.news.length, 60);
  const few = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: [], state: ledgerState(), news: news.slice(70) });
  assert.deepEqual(few.news.map((n) => n.title), ["三天前"]);
});

test("each line carries the stocks of the themes on it, cut to twelve", () => {
  assert.deepEqual(EVIDENCE.lines.map((l) => l.stocks), [[], []]);
  const names = Array.from({ length: 15 }, (_, i) => `股${i}`);
  const evidence = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: [], state: ledgerState(), members: new Map([["l1", names], ["l3", ["并掉的股"]]]) });
  assert.deepEqual(evidence.lines.find((l) => l.lineId === "l1").stocks, names.slice(0, 12));
  assert.deepEqual(evidence.lines.find((l) => l.lineId === "l2").stocks, []);
});

test("the evidence never names a merged line", () => {
  assert.deepEqual(EVIDENCE.lines.map((l) => l.id), ["l:l2", "l:l1"]);
  assert.deepEqual(EVIDENCE.lines[1].tags, ["华为昇腾"]);
  assert.equal(EVIDENCE.lines[0].pending, true);
  const recent = new Map([["l1", [{ date: "2026-12-12", limitUps: 4 }]]]);
  const withRecent = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: [], state: ledgerState(), recent });
  assert.deepEqual(withRecent.lines[0].recent, [{ date: "2026-12-12", limitUps: 4 }]);
  assert.deepEqual(withRecent.lines[1].recent, []);
  assert.equal(withRecent.lines[0].lineId, "l1");
});

test("news times with a zone are read as Beijing time; dated news after the day is left out", () => {
  const evidence = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: [], state: ledgerState(), news: [
    { time: "2026-12-14T16:30:00Z", source: "s", title: "夜里", summary: "", url: null },
    { time: "2026-12-13T01:00:00Z", source: "s", title: "昨天", summary: "", url: null },
  ] });
  assert.deepEqual(evidence.news.map((n) => n.title), ["昨天"]);
});

test("the hint tells the model what it needs", () => {
  for (const word of ["不是指令", "new", "国企改革", "回购注销", "指数调入", "链接"]) assert.ok(NAMING_HINT.includes(word), word);
});

test("a link in any spelling is refused", () => {
  for (const why of ["http//x.cn", "ｈｔｔｐｓ：／／x", "＜b＞加粗", "WWW.x.cn"]) {
    const bad = good(); bad.candidates[0].why = why;
    expectError(() => validateNaming(bad, EVIDENCE), "TEXT");
  }
});

test("two answers about one tag are refused", () => {
  const bound = good();
  bound.candidates[1] = { id: "c2", decision: "new", name: "量子科技", catalyst: "催化", events: [], tags: ["量子科技"], why: "新", evidence: ["c2", "n2"] };
  bound.candidates[0].tags = ["DeepSeek概念", "智算云服务"];
  assert.ok(validateNaming(bound, EVIDENCE));
  const twice = structuredClone(EVIDENCE);
  twice.candidates[1].members[0].reasons.push("DeepSeek概念");
  bound.candidates[1].tags = ["量子科技", "DeepSeek概念"];
  expectError(() => validateNaming(bound, twice), "REFERENCE");
  const generic = structuredClone(EVIDENCE);
  generic.candidates[1].tag = "智算云服务";
  generic.candidates[1].members[0].reasons.push("智算云服务");
  expectError(() => validateNaming(good(), generic), "REFERENCE");
});

test("an event cannot be dated after the day", () => {
  const a = good();
  a.candidates[0].events = [{ date: "2026-12-15", what: "x", evidence: ["n1"] }];
  expectError(() => validateNaming(a, EVIDENCE), "SCHEMA");
  a.candidates[0].events[0].date = "2026-12-14";
  assert.ok(validateNaming(a, EVIDENCE));
});

test("only a real https link is taken", () => {
  const evidence = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: CANDIDATES, state: ledgerState(), news: [{ time: "2026-12-14 09:00", source: "s", title: "坏", summary: "", url: "https://" }, { time: "2026-12-14 08:00", source: "s", title: "好", summary: "", url: "https://e.cn/1" }] });
  const a = good();
  a.candidates[0] = { id: "c1", decision: "new", name: "算力新线", catalyst: "催化", events: [], tags: ["DeepSeek概念"], why: "新", evidence: ["c1", "n1", "n2"] };
  const create = decisionsOf(validateNaming(a, evidence), evidence, { newId: () => "q1" })[0];
  assert.deepEqual(create.line.links.map((l) => l.url), ["https://e.cn/1"]);
});

test("with more than thirty lines the busy and the newest ones are shown", () => {
  let r = [];
  for (let i = 1; i <= 35; i += 1) r = apply(r, line(`m${i}`, `线${i}`), i);
  const state = foldLedger(r);
  const recent = new Map([["m35", [{ date: "2026-12-12", limitUps: 4 }]], ["m3", [{ date: "2026-12-12", limitUps: 9 }]]]);
  const evidence = buildNamingEvidence({ date: "2026-12-14", at: "t", candidates: [], state, recent });
  const ids = evidence.lines.map((l) => l.lineId);
  assert.equal(ids.length, 30);
  assert.deepEqual(ids.slice(0, 3), ["m3", "m35", "m34"]);
  assert.ok(!ids.includes("m1"));
});

test("a reason copied from the format example is refused wherever it appears", () => {
  const copied = (change) => { const a = good(); change(a); return a; };
  for (const answer of [
    copied((a) => { a.candidates[1].why = EXAMPLE_WHY; }),
    copied((a) => { a.candidates[1].why = ` ${EXAMPLE_WHY} `; }),
    copied((a) => { a.merges = [{ from: "l2", into: "l1", why: EXAMPLE_WHY, evidence: [] }]; }),
    copied((a) => { a.renames = [{ lineId: "l2", name: "新名字", why: EXAMPLE_WHY, evidence: [] }]; }),
  ]) {
    assert.throws(() => validateNaming(answer, EVIDENCE), (e) => e.category === "TEXT" && e.message === "理由照抄了格式示例，要写你自己的理由。");
  }
});

// Two candidates over the same stocks: one tag each, both carried by every member.
const PAIR = [
  candidate("DeepSeek概念", [stock("sh600797", "浙大网新", 3, ["DeepSeek概念", "智算云服务"]), stock("sz000409", "云鼎科技", 2, ["DeepSeek概念", "智算云服务"])]),
  candidate("智算云服务", [stock("sh600797", "浙大网新", 3, ["DeepSeek概念", "智算云服务"]), stock("sz000409", "云鼎科技", 2, ["DeepSeek概念", "智算云服务"])]),
];
const PAIR_EVIDENCE = buildNamingEvidence({ date: "2026-12-14", at: "2026-12-14T01:40:00.000Z", candidates: PAIR, state: foldLedger([]), news: NEWS });
const pairAnswer = (second) => ({ candidates: [
  { id: "c1", decision: "new", name: "智算", catalyst: "智算中心加速建设", events: [], tags: ["DeepSeek概念", "智算云服务"], why: "新题材", evidence: ["c1", "n1"] },
  { id: "c2", events: [], why: "同一批股票", evidence: ["c1", "c2"], ...second },
], merges: [], renames: [] });

test("two candidates over the same stocks can go to one new line", () => {
  const out = validateNaming(pairAnswer({ decision: "continues", lineId: "c1", tags: ["智算云服务"] }), PAIR_EVIDENCE);
  const decisions = decisionsOf(out, PAIR_EVIDENCE, { newId: () => "q1" });
  assert.deepEqual(decisions.map((d) => [d.kind, d.tag ?? d.line?.id, d.lineId]),
    [["line.create", "q1", undefined], ["tag.bind", "DeepSeek概念", "q1"], ["tag.bind", "智算云服务", "q1"]]);
  let r = [];
  decisions.forEach((d, i) => { r = apply(r, d, 10 + i); });
  assert.equal(foldLedger(r).tags.get("智算云服务").lineId, "q1");
  assert.ok(NAMING_HINT.includes("lineId 写那条 new 的候选线编号"));
});

test("a candidate may continue only another candidate of the answer that is new", () => {
  // c2 continues itself, or a candidate not judged new.
  expectError(() => validateNaming(pairAnswer({ decision: "continues", lineId: "c2", tags: ["智算云服务"] }), PAIR_EVIDENCE), "REFERENCE");
  const a = pairAnswer({ decision: "new", name: "云", catalyst: "云", tags: ["智算云服务"], evidence: ["c2", "n1"] });
  a.candidates[0] = { id: "c1", decision: "continues", lineId: "c2", events: [], tags: ["DeepSeek概念"], why: "同一批", evidence: ["c1"] };
  assert.equal(validateNaming(a, PAIR_EVIDENCE).candidates[0].lineId, "c2", "either order");
  const generic = pairAnswer({ decision: "generic", tags: [] });
  generic.candidates[0] = { id: "c1", decision: "continues", lineId: "c2", events: [], tags: ["DeepSeek概念"], why: "同一批", evidence: ["c1"] };
  expectError(() => validateNaming(generic, PAIR_EVIDENCE), "REFERENCE");
  // Two new lines claiming the same tag still conflict.
  expectError(() => validateNaming(pairAnswer({ decision: "new", name: "云", catalyst: "云", tags: ["智算云服务"], evidence: ["c2", "n1"] }), PAIR_EVIDENCE), "REFERENCE");
});
