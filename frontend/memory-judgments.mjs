// The 怎么判 part of the 记忆 tab: judgments ("how to tell"), one JSON file each
// under references/lunhui/judgments/, read and checked here; and the pure
// assembly of what GET /api/memory gives for them. Server only.
//
// A judgment file (fields; see docs/superpowers/specs/2026-12-14-memory-judgments-design.md 5.1–5.4):
//   { v: 1, id, name, summary, bookSha256, origin, reviewedOn: date | null,
//     groups: [{ title, items: [{ id, tag?, text, sources: [P…], addedBy? }] }],
//     usedIn: { text, href: "#…" },
//     example: { title, scope, rows: [{ tag, name, text }] },
//     relatedRules: [rule id], asks: [{ id, text }],
//     gapsCheckedOn: date | null, gapsChecked,
//     gaps: [{ id, title, with: "memory" | "workbench", items: [item id], rows: [{ label, text }] }] }
// A gap's or an ask's state is not stored: a live rule carrying
// { judgment, settles } that names it settles it (memory-rules.mjs).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CHAPTERS, REPO_ROOT, chapterOf, citedIds } from "./memory-book.mjs";

/** The fixed list of judgments the 怎么判 page shows, in its order. */
export const JUDGMENTS = Object.freeze([
  { id: "who-leads", name: "龙头还是跟风", book: null, where: null, href: null },
  { id: "pullback-or-retreat", name: "回踩还是退潮", book: "P0425–P0441", where: "卡片在“按阶段”的回踩和退潮里；P0429 已经做进模式栏。", href: "#memory/stage/%E5%9B%9E%E8%B8%A9" },
  { id: "mainline-over", name: "主线行不行", book: "P0401–P0403", where: "卡片在“按阶段”的退潮里。", href: "#memory/stage/%E9%80%80%E6%BD%AE" },
  { id: "turning-point", name: "转点到没到", book: "P0283–P0292", where: "卡片在“按阶段”的震荡里。", href: "#memory/stage/%E9%9C%87%E8%8D%A1" },
].map((j) => Object.freeze(j)));

export const GAP_SIDES = Object.freeze([["memory", "和书里的卡片、你定的规矩"], ["workbench", "和工作台别处的算法"]]);
const OURS = "这套判法";
const OTHER_SIDE = new Set(["别的记忆", "你定的", "行情页", "自动复盘", "模式栏"]);
const MAX_TEXT = 160;
const ID_RE = /^[a-z0-9-]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /\d+(?:\.\d+)?/g;

const isText = (v) => typeof v === "string" && v.trim() !== "";
const list = (v) => (Array.isArray(v) ? v : []);
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The files of the judgments on the list; a file that cannot be parsed is null, and named. */
export function readJudgmentFiles(root = REPO_ROOT) {
  const dir = join(root, "references", "lunhui", "judgments");
  const files = new Map();
  const problems = [];
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return { files, problems }; // no directory: nothing written yet
  }
  for (const name of names) {
    const id = name.slice(0, -".json".length);
    if (!JUDGMENTS.some((j) => j.id === id)) {
      problems.push(`判法文件 ${name} 不在名单里，没有读。`);
      continue;
    }
    try {
      files.set(id, JSON.parse(readFileSync(join(dir, name), "utf8")));
    } catch {
      problems.push(`判法文件 ${name} 读不出来。`);
      files.set(id, null);
    }
  }
  return { files, problems };
}

/** One sentence per rule a judgment file breaks; an empty list means the file is good. */
export function checkJudgmentFile(name, data, book) {
  if (!isObject(data)) return [`${name}：文件内容不是对象。`];
  const out = [];
  const { paragraphs, sha256 } = book;
  const known = (id) => paragraphs.has(id);
  if (!JUDGMENTS.some((j) => j.id === data.id)) out.push(`${name}：编号 ${data.id} 名单里没有。`);
  else if (name !== `${data.id}.json`) out.push(`${name}：文件名应是 ${data.id}.json。`);
  if (!isText(data.name)) out.push(`${name}：名字不能为空。`);
  if (!isText(data.summary)) out.push(`${name}：一句说明不能为空。`);
  if (!isText(data.origin)) out.push(`${name}：怎么来的不能为空。`);
  if (data.bookSha256 !== sha256) out.push(`${name}：bookSha256 和书的指纹对不上。`);
  if (data.reviewedOn !== null && !DATE_RE.test(String(data.reviewedOn))) out.push(`${name}：reviewedOn 要么是 null 要么是日期。`);
  if (data.gapsCheckedOn !== null && !DATE_RE.test(String(data.gapsCheckedOn))) out.push(`${name}：gapsCheckedOn 要么是 null 要么是日期。`);
  if (!isText(data.gapsChecked)) out.push(`${name}：这次对了哪些不能为空。`);
  if (!isObject(data.usedIn) || !isText(data.usedIn.text) || !/^#[a-z]/.test(String(data.usedIn.href))) out.push(`${name}：用在哪要有一句话和一个以 # 开头的地址。`);
  const ex = data.example;
  if (!isObject(ex) || !isText(ex.title) || !isText(ex.scope) || !Array.isArray(ex.rows) ||
      !ex.rows.every((r) => isObject(r) && isText(r.tag) && isText(r.name) && isText(r.text))) {
    out.push(`${name}：例子要有标题、范围和几行（标签、股票名、一句话）。`);
  }
  if (!Array.isArray(data.relatedRules) || !data.relatedRules.every(isText)) out.push(`${name}：相关的规矩是一串编号。`);

  const seen = new Set();
  const claim = (id, tag) => {
    if (typeof id !== "string" || !ID_RE.test(id)) out.push(`${tag}：编号只能是小写字母、数字和横线。`);
    else if (seen.has(id)) out.push(`${tag}：编号 ${id} 重复。`);
    seen.add(id);
  };

  const groups = list(data.groups);
  if (!groups.length) out.push(`${name}：至少要有一组条目。`);
  const itemIds = new Set();
  for (const g of groups) {
    if (!isText(g?.title)) out.push(`${name}：每组要有标题。`);
    const items = list(g?.items);
    if (!items.length) out.push(`组 ${g?.title}：至少要有一条。`);
    for (const it of items) {
      const tag = `条目 ${it?.id}`;
      claim(it?.id, tag);
      itemIds.add(it?.id);
      const len = typeof it?.text === "string" ? Array.from(it.text).length : 0;
      if (len < 1 || len > MAX_TEXT) out.push(`${tag}：话要 1 到 ${MAX_TEXT} 个字，现在 ${len} 个。`);
      if (it?.tag !== undefined && (!isText(it.tag) || Array.from(it.tag).length > 6)) out.push(`${tag}：小标签要么不写，要么 1 到 6 个字。`);
      if (it?.addedBy !== undefined && !isText(it.addedBy)) out.push(`${tag}：写了“这句是谁加的”就不能为空。`);
      const sources = list(it?.sources);
      if (!Array.isArray(it?.sources)) out.push(`${tag}：出处是一串段落编号。`);
      const texts = [];
      for (const sid of sources) {
        if (!known(sid)) out.push(`${tag}：出处 ${sid} 不在书里。`);
        else texts.push(paragraphs.get(sid));
      }
      if (!sources.length && !isText(it?.addedBy)) out.push(`${tag}：没有出处，要写这句是谁加的。`);
      if (typeof it?.text === "string") {
        const numbers = new Set(it.text.match(NUMBER) ?? []);
        if (!sources.length && numbers.size) out.push(`${tag}：没有出处的条目不能有数字。`);
        else if (texts.length) {
          const have = new Set(texts.join("\n").match(NUMBER) ?? []);
          for (const n of numbers) if (!have.has(n)) out.push(`${tag}：数字 ${n} 在出处原文里找不到。`);
        }
      }
    }
  }

  for (const a of list(data.asks)) {
    claim(a?.id, `等你点头的话 ${a?.id}`);
    if (!isText(a?.text)) out.push(`等你点头的话 ${a?.id}：话不能为空。`);
  }
  if (!Array.isArray(data.asks)) out.push(`${name}：等你点头的话是一个列表。`);

  if (!Array.isArray(data.gaps)) out.push(`${name}：有出入的地方是一个列表。`);
  for (const gap of list(data.gaps)) {
    const tag = `出入 ${gap?.id}`;
    claim(gap?.id, tag);
    if (!isText(gap?.title)) out.push(`${tag}：标题不能为空。`);
    if (!GAP_SIDES.some(([k]) => k === gap?.with)) out.push(`${tag}：和谁只能是 ${GAP_SIDES.map(([k]) => k).join(" 或 ")}。`);
    for (const id of list(gap?.items)) if (!itemIds.has(id)) out.push(`${tag}：${id} 不是这条判法里的条目。`);
    const rows = list(gap?.rows);
    if (!rows.some((r) => r?.label === OURS)) out.push(`${tag}：要有“${OURS}”这一行。`);
    if (!rows.some((r) => OTHER_SIDE.has(r?.label))) out.push(`${tag}：要有另一边的一行（${[...OTHER_SIDE].join("、")}）。`);
    for (const r of rows) {
      if (!isText(r?.label)) out.push(`${tag}：每行要有小标题。`);
      if (!isText(r?.text)) { out.push(`${tag}：${r?.label} 那一行的话不能为空。`); continue; }
      for (const id of new Set(citedIds(r.text))) if (!known(id)) out.push(`${tag}：${id} 不在书里。`);
    }
  }
  return out;
}

/** How many paragraphs the entries cite, and the chapters they fall in (the gaps' are not counted). */
export function sourceSpan(data) {
  const ids = new Set(list(data?.groups).flatMap((g) => list(g?.items)).flatMap((it) => list(it?.sources)));
  const chapters = new Set([...ids].map(chapterOf));
  return { paragraphs: ids.size, chapters: CHAPTERS.filter((c) => chapters.has(c.id)).map((c) => c.name) };
}

/** The ids a rule may settle in this judgment: its gaps and its asks. */
export function judgmentTargets(data) {
  return new Set([...list(data?.gaps), ...list(data?.asks)].map((x) => x?.id).filter(isText));
}

const ruleOut = ({ id, recordedAt, text, stages, by, note, judgment, settles }) =>
  ({ id, recordedAt, text, stages, by, note, ...(judgment ? { judgment } : {}), ...(settles ? { settles } : {}) });

/**
 * The judgments for GET /api/memory. `files` maps an id to a file already
 * checked good (others must be left out by the caller); `rules` are the live
 * rules, newest first.
 */
export function buildJudgments(book, files, rules) {
  return JUDGMENTS.map((j) => {
    const data = files.get(j.id);
    if (!data) return { id: j.id, name: j.name, ready: false, book: j.book, where: j.where, href: j.href };
    const mine = rules.filter((r) => r.judgment === j.id);
    const settler = (id) => mine.find((r) => r.settles === id) ?? null;
    const gaps = data.gaps.map((g, i) => {
      const rule = settler(g.id);
      return {
        id: g.id, n: i + 1, title: g.title, with: g.with, items: [...g.items],
        rows: g.rows.map((r) => ({ label: r.label, text: r.text })),
        status: rule ? "settled" : "open", rule: rule ? ruleOut(rule) : null,
      };
    });
    const openFor = (id) => gaps.filter((g) => g.status === "open" && g.items.includes(id)).map((g) => g.id);
    const byId = new Map(rules.map((r) => [r.id, r]));
    const listed = data.relatedRules.filter((id) => byId.has(id));
    const shown = new Set(listed);
    const loose = mine.filter((r) => !r.settles && !shown.has(r.id));
    const related = [
      ...listed.map((id) => ({ kind: "rule", rule: ruleOut(byId.get(id)) })),
      ...loose.map((r) => ({ kind: "rule", rule: ruleOut(r) })),
      ...data.asks.map((a) => {
        const rule = settler(a.id);
        return { kind: "ask", id: a.id, text: a.text, status: rule ? "settled" : "open", rule: rule ? ruleOut(rule) : null };
      }),
    ];
    return {
      id: j.id, name: data.name, ready: true, summary: data.summary, origin: data.origin, reviewedOn: data.reviewedOn,
      span: sourceSpan(data),
      groups: data.groups.map((g) => ({
        title: g.title,
        items: g.items.map((it) => ({
          id: it.id, ...(it.tag ? { tag: it.tag } : {}), text: it.text, addedBy: it.addedBy ?? null,
          sources: it.sources.map((id) => ({ id, text: book.paragraphs.get(id) ?? "" })),
          openGaps: openFor(it.id),
        })),
      })),
      usedIn: { ...data.usedIn },
      example: { title: data.example.title, scope: data.example.scope, rows: data.example.rows.map((r) => ({ ...r })) },
      related, gaps, gapsCheckedOn: data.gapsCheckedOn, gapsChecked: data.gapsChecked,
    };
  });
}
