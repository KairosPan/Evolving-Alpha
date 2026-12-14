// The book behind the 记忆 tab: its paragraphs, the chapters they fall in, and
// which paragraphs the running app already cites. Server only.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const CHAPTERS = Object.freeze([
  { id: "big-cycle", name: "大周期", ranges: [[19, 155]] },
  { id: "emotion-cycle", name: "情绪周期", ranges: [[156, 451]] },
  { id: "kuihua", name: "葵花宝典", ranges: [[452, 646]] },
  { id: "dragon", name: "龙头与接力", ranges: [[647, 1296]] },
  { id: "board-switch", name: "盘面指标、切换轮动挖掘套利", ranges: [[1297, 1502]] },
  { id: "new-shares", name: "新股、次新、转债", ranges: [[1503, 1609]] },
  { id: "expectation", name: "预期", ranges: [[1610, 1647]] },
  { id: "cycle-extra", name: "周期补充", ranges: [[1648, 1708]] },
  { id: "rest", name: "其余（目录、纪律、大基金）", ranges: [[1, 18], [1709, 9999]] },
]);

export const KINDS = Object.freeze([["see", "看什么"], ["do", "做什么"], ["dont", "别做什么"], ["case", "书里的例子"]]);

export function chapterOf(id) {
  const m = /^P(\d{4})$/.exec(String(id));
  if (!m) return null;
  const n = Number(m[1]);
  for (const c of CHAPTERS) if (c.ranges.some(([a, b]) => n >= a && n <= b)) return c.id;
  return null;
}

const MAX_RANGE = 200;
const CITE = /(?<![A-Za-z0-9])P(\d{4})(?!\d)(?:\s*[–-]\s*P?(\d{4})(?!\d))?/g;

/** Paragraph ids a text cites, in order; a range expands, one over 200 paragraphs counts as its start. */
export function citedIds(text) {
  const out = [];
  for (const m of String(text).matchAll(CITE)) {
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (b <= a || b - a + 1 > MAX_RANGE) out.push(`P${m[1]}`);
    else for (let n = a; n <= b; n++) out.push(`P${String(n).padStart(4, "0")}`);
  }
  return out;
}

// role-tracks.mjs only points its market events at paragraphs (P0403 beside
// a 断板): the lessons stay in the cards, so its citations are not "in the app".
function sourceFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "test") walk(p);
      } else if (/\.m?js$/.test(e.name) && !e.name.endsWith(".test.mjs") && e.name !== "analysis-contract.mjs" && e.name !== "role-tracks.mjs" && !e.name.startsWith("memory-")) {
        files.push(p);
      }
    }
  };
  walk(join(root, "frontend"));
  const data = join(root, "packages", "playbooks", "data");
  for (const e of readdirSync(data, { withFileTypes: true })) if (e.isFile() && e.name.endsWith(".json")) files.push(join(data, e.name));
  return files.sort();
}

function placeOf(name) {
  if (name === "mode-words.js") return "mode";
  if (name === "cycle-reading.mjs" || name === "cycle-view.js") return "cycle";
  if (name === "playbook-book-notes.mjs" || name === "batch-1.json") return "playbooks";
  return "other";
}

/** Which paragraphs the running app cites, and where; only paragraphs the book has. */
export function scanInApp(root = REPO_ROOT, bookIds) {
  const found = new Map();
  for (const file of sourceFiles(root)) {
    const place = placeOf(file.split(sep).pop());
    for (const id of citedIds(readFileSync(file, "utf8"))) {
      if (!bookIds.has(id)) continue;
      if (!found.has(id)) found.set(id, new Set());
      found.get(id).add(place);
    }
  }
  const paragraphs = {};
  for (const id of [...found.keys()].sort()) paragraphs[id] = [...found.get(id)].sort();
  return { v: 1, paragraphs };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The book, the in-app list and the card files; whatever cannot be read is named in `problems`. */
export function readBook(root = REPO_ROOT) {
  const dir = join(root, "references", "lunhui");
  const problems = [];
  const paragraphs = new Map();
  let sha256 = null;
  let inApp = {};
  const cardFiles = [];
  try {
    const list = readJson(join(dir, "paragraphs.json"));
    if (!Array.isArray(list)) throw new Error("not a list");
    for (const p of list) paragraphs.set(p.id, p.text);
  } catch {
    problems.push("书的段落文件读不到。");
  }
  try {
    const m = readJson(join(dir, "manifest.json"));
    sha256 = typeof m.sha256 === "string" ? m.sha256 : null;
  } catch {
    // The fingerprint is optional; a missing one only means cards cannot be matched to it.
  }
  try {
    const j = readJson(join(dir, "in-app.json"));
    if (!j || typeof j.paragraphs !== "object" || j.paragraphs === null) throw new Error("bad shape");
    inApp = j.paragraphs;
  } catch {
    problems.push("\"已在 app\"清单读不到。");
  }
  let names = [];
  try {
    names = readdirSync(join(dir, "cards")).filter((n) => n.endsWith(".json")).sort();
  } catch {
    // No cards directory yet is fine.
  }
  for (const name of names) {
    try {
      cardFiles.push({ name, data: readJson(join(dir, "cards", name)) });
    } catch {
      problems.push(`卡片文件 ${name} 读不出来。`);
      cardFiles.push({ name, data: null });
    }
  }
  return { paragraphs, sha256, inApp, cardFiles, problems };
}

const num = (id) => Number(String(id).slice(1));
const NUMBER = /\d+(?:\.\d+)?/g;
const PLACE_NAMES = { mode: ["模式栏"], cycle: ["模式栏", "复盘栏"], playbooks: ["打法库"], other: ["工作台别处"] };
const PLACE_ORDER = ["模式栏", "复盘栏", "打法库", "工作台别处"];

/** The stages a card belongs to: its own, else those of the row holding its first source. */
export function cardStages(card, rows = []) {
  if (Array.isArray(card.stages) && card.stages.length) return card.stages;
  const first = Array.isArray(card.sources) ? card.sources[0] : undefined;
  if (!first || !Array.isArray(rows)) return [];
  const n = num(first);
  const row = rows.find((r) => n >= num(r.from) && n <= num(r.to));
  return row && Array.isArray(row.stages) ? row.stages : [];
}

/** One sentence per rule a card file breaks; an empty list means the file is good. */
export function checkCardFile(name, data, book) {
  const out = [];
  const { paragraphs, sha256, inApp } = book;
  const chapter = CHAPTERS.find((c) => c.id === data?.chapter);
  if (!data || typeof data !== "object") return [`${name}：文件内容不是对象。`];
  if (!chapter) out.push(`${name}：章 ${data.chapter} 不是九章之一。`);
  else if (name !== `${chapter.id}.json`) out.push(`${name}：文件名应是 ${chapter.id}.json。`);
  if (data.bookSha256 !== sha256) out.push(`${name}：bookSha256 和书的指纹对不上。`);
  if (data.reviewedOn !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(data.reviewedOn))) out.push(`${name}：reviewedOn 要么是 null 要么是日期。`);
  const chapterId = chapter?.id;
  const known = (id) => paragraphs.has(id);
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const cards = Array.isArray(data.cards) ? data.cards : [];
  const skipped = Array.isArray(data.skipped) ? data.skipped : [];
  const stageOk = (s) => MEMORY_STAGES.includes(s);

  const spans = [];
  for (const r of rows) {
    const label = `行 ${r?.from}–${r?.to}`;
    let ok = true;
    for (const end of [r?.from, r?.to]) {
      if (!known(end)) { out.push(`${label}：段 ${end} 不在书里。`); ok = false; }
      else if (chapterOf(end) !== chapterId) { out.push(`${label}：段 ${end} 不在这一章。`); ok = false; }
    }
    if (ok && num(r.from) > num(r.to)) { out.push(`${label}：from 在 to 后面。`); ok = false; }
    if (ok) spans.push([num(r.from), num(r.to), label]);
    if (!Array.isArray(r?.stages) || !r.stages.length) out.push(`${label}：stages 不能为空。`);
    else for (const s of r.stages) if (!stageOk(s)) out.push(`${label}：阶段 ${s} 不在十个里。`);
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i][0] <= spans[i - 1][1]) out.push(`${spans[i][2]} 和 ${spans[i - 1][2]} 重叠。`);
  }

  const seen = new Set();
  const cited = new Set();
  for (const c of cards) {
    const id = c?.id;
    const tag = `卡片 ${id}`;
    if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) out.push(`${tag}：编号只能是小写字母、数字和横线。`);
    if (seen.has(id)) out.push(`${tag}：编号重复。`);
    seen.add(id);
    const len = typeof c?.text === "string" ? Array.from(c.text).length : 0;
    if (len < 1 || len > 120) out.push(`${tag}：话要 1 到 120 个字，现在 ${len} 个。`);
    if (!KINDS.some(([k]) => k === c?.kind)) out.push(`${tag}：类别 ${c?.kind} 不是四个之一。`);
    if (c?.stages !== undefined) {
      if (!Array.isArray(c.stages) || !c.stages.length) out.push(`${tag}：写了 stages 就不能为空。`);
      else {
        for (const s of c.stages) if (!stageOk(s)) out.push(`${tag}：阶段 ${s} 不在十个里。`);
        if (c.stages.includes(ANY_STAGE) && c.stages.length > 1) out.push(`${tag}：${ANY_STAGE}不能和别的阶段一起出现。`);
      }
    }
    if (!cardStages(c, rows).length) out.push(`${tag}：没有阶段，自己没写、出处也不在任何一行里。`);
    const sources = Array.isArray(c?.sources) ? c.sources : [];
    if (!sources.length) out.push(`${tag}：出处不能为空。`);
    const texts = [];
    for (const sid of sources) {
      cited.add(sid);
      if (!known(sid)) { out.push(`${tag}：出处 ${sid} 不在书里。`); continue; }
      texts.push(paragraphs.get(sid));
      if (chapterOf(sid) !== chapterId) out.push(`${tag}：出处 ${sid} 不在这一章。`);
      if (inApp[sid]) out.push(`${tag}：出处 ${sid} 已在 app 里。`);
    }
    if (typeof c?.text === "string" && texts.length) {
      const have = new Set(texts.join("\n").match(NUMBER) ?? []);
      for (const n of new Set(c.text.match(NUMBER) ?? [])) {
        if (!have.has(n)) out.push(`${tag}：数字 ${n} 在出处原文里找不到。`);
      }
    }
  }

  const skippedIds = new Set();
  for (const s of skipped) {
    const id = s?.id;
    const tag = `跳过的段 ${id}`;
    skippedIds.add(id);
    if (!known(id)) out.push(`${tag}：不在书里。`);
    else if (chapterOf(id) !== chapterId) out.push(`${tag}：不在这一章。`);
    if (inApp[id]) out.push(`${tag}：已在 app 里，不用跳过。`);
    if (cited.has(id)) out.push(`${tag}：同时被卡片引用。`);
    if (typeof s?.why !== "string" || !s.why.trim()) out.push(`${tag}：why 不能为空。`);
  }

  if (chapterId) {
    for (const id of [...paragraphs.keys()].sort()) {
      if (chapterOf(id) !== chapterId || inApp[id] || cited.has(id) || skippedIds.has(id)) continue;
      out.push(`段 ${id} 既没被卡片引用，也不在 skipped 里。`);
    }
  }
  return out;
}

/** The workbench places that use these paragraphs, in the fixed order. */
export function placeNames(ids, inApp) {
  const names = new Set();
  for (const id of ids) for (const p of inApp[id] ?? []) for (const n of PLACE_NAMES[p] ?? []) names.add(n);
  return PLACE_ORDER.filter((n) => names.has(n));
}

/** Which of this stage's paragraphs the app already uses, as one sentence; "" when none. */
export function inAppNote(stage, rows, inApp) {
  const ids = new Set();
  for (const r of rows) {
    if (!r.stages?.includes(stage)) continue;
    for (const id of Object.keys(inApp)) {
      const n = num(id);
      if (n >= num(r.from) && n <= num(r.to)) ids.add(id);
    }
  }
  if (!ids.size) return "";
  const list = [...ids].sort();
  const places = placeNames(list, inApp);
  const where = places.length <= 1 ? places.join("") : places.length === 2 ? places.join("和") : `${places.slice(0, -1).join("、")}和${places.at(-1)}`;
  return `这个阶段书里有 ${list.length} 段已经做进${where}，不在这里重复：${list.join("、")}。`;
}
