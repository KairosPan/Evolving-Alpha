// The book behind the 记忆 tab: its paragraphs, the chapters they fall in, and
// which paragraphs the running app already cites. Server only.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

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

function sourceFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "test") walk(p);
      } else if (/\.m?js$/.test(e.name) && !e.name.endsWith(".test.mjs") && e.name !== "analysis-contract.mjs" && !e.name.startsWith("memory-")) {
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
