// The 记忆 tab: what the book says for each stage, how to judge (怎么判), the
// whole book, and the owner's own rules. Four sub-pages: #memory (by stage,
// with #memory/stage/<name>), #memory/judge (with #memory/judge/<id> and
// #memory/judge/<id>/gaps), #memory/book and #memory/mine. The page reads
// GET /api/memory on entry and after a write; nothing polls. Writing a rule or
// voiding one carries an opId, kept until an HTTP answer comes, so a retry
// never records twice. The draft, the search, the chosen chapter and the opened
// sources live in the page's state, so the shell's re-render keeps them.
import { esc, readJson, writeJson } from "./page-io.js";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";

const MEMORY = "/api/memory";
const RULES = "/api/memory/rules";
const SEARCH_MAX = 50;
const CHINA_OFFSET_MS = 8 * 3600000;
const KINDS = [["see", "看什么"], ["do", "做什么"], ["dont", "别做什么"], ["case", "书里的例子"]];
export const MEMORY_SUBS = [["", "按阶段"], ["judge", "怎么判"], ["book", "全书"], ["mine", "你定的"]];

const CAVEAT = "书里的话没有检验过，不是系统给的买卖建议。";
const UNREVIEWED = "这一章的卡片还没经你核对。";
const NOTHING_HERE = "这个阶段还没有记什么。";
const NOT_READ = "记忆暂时读不到，工作台的服务可能没在运行。";
const STALE = "这次没读到，下面是上一次读到的。";
const LOADING = "正在读取记忆。";
const BOX_HELP = "一句话记一条，选它用在哪个阶段。记下以后不能改，只能作废了再记。";
const EMPTY_DRAFT = "先写下要记的话。";
const NO_ANSWER = '没记上，网络不通。再点一次"记下"会接着记这一条，不会重复。';
const VOID_NO_ANSWER = "没作废上，网络不通。再作废一次会接着作废这一条，不会重复。";
const NOT_RECORDED = "没记上，稍后再试。";
const OP_CHANGED = "上一次其实已经记上了，看下面；要记改过的这句，再点一次记下。";
const NOT_VOIDED = "没作废上，稍后再试。";
const CONFIRM_VOID = "确定作废？再点一次";
const NO_RULES = "还没有记规矩。";
const SYSTEM_NOTE = "第一版没有。以后系统提的规矩会先放在这里，标“待验证”，你点头才算数。";
const JUDGE_UNREVIEWED = "这一条还没经你核对。";
const JUDGE_NONE = "判法还没读到。";
const JUDGE_BROKEN = "这一条的文件这次没读出来，页面顶上写了是什么问题。";
const HOW_TO_SETTLE = "看完告诉 Claude 哪条按哪边，它记进“你定的”，并连到这一处。";
const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

const list = (value) => (Array.isArray(value) ? value : []);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isView = (data) => Array.isArray(data?.cards) && Array.isArray(data.chapters) && Array.isArray(data.rules);
const hasStage = (item, stage) => list(item?.stages).includes(stage);
const isNamedStage = (name) => MEMORY_STAGES.includes(name) && name !== ANY_STAGE;
const stageHref = (stage) => `#memory/stage/${encodeURIComponent(stage)}`;
const idNumber = (id) => Number(String(id ?? "").slice(1)) || Infinity;
// "A", "A和B", "A、B和C".
const joinAnd = (names) => (names.length <= 2 ? names.join("和") : `${names.slice(0, -1).join("、")}和${names.at(-1)}`);
// Beijing's MM-DD of an ISO instant.
function chinaDay(iso) {
  const time = Date.parse(iso ?? "");
  return Number.isFinite(time) ? new Date(time + CHINA_OFFSET_MS).toISOString().slice(5, 10) : "—";
}
const byWhom = (rule) => (rule.by === "claude" ? "Claude 替你记的" : "你记的");
const warn = (words) => `<p class="wb-warn"><span>${esc(words)}</span></p>`;

/**
 * Which sub-page and stage a route names; anything it cannot name is 按阶段 with
 * no stage. 怎么判 routes also name a judgment (null: the first) and whether its
 * gaps are shown; an id not on the list is settled when the page is drawn.
 */
export function parseMemorySub(sub) {
  if (sub === "book" || sub === "mine") return { page: sub, stage: null };
  const judge = /^judge(?:\/([a-z0-9-]+)(\/gaps)?)?$/.exec(String(sub ?? ""));
  if (judge) return { page: "judge", stage: null, judgment: judge[1] ?? null, gaps: Boolean(judge[2]) };
  if (/^judge\//.test(String(sub ?? ""))) return { page: "judge", stage: null, judgment: null, gaps: false };
  const m = /^stage\/(.+)$/.exec(String(sub ?? ""));
  if (m) {
    let name = null;
    try {
      name = decodeURIComponent(m[1]);
    } catch { /* a broken escape names nothing */ }
    if (MEMORY_STAGES.includes(name)) return { page: "stage", stage: name };
  }
  return { page: "stage", stage: null };
}

// The stage the 按阶段 page shows: the route's, else today's, else 不分阶段.
const shownStage = (route, today) => route.stage ?? (isNamedStage(today) ? today : ANY_STAGE);
// The stage the record box preselects on this page; the owner's own choice wins.
function boxStage(ui) {
  if (MEMORY_STAGES.includes(ui.draft?.stage)) return ui.draft.stage;
  return ui.route.page === "mine" ? ANY_STAGE : shownStage(ui.route, ui.today);
}

// ---- markup ----

function subnav(page) {
  const current = page === "stage" ? "" : page;
  return `<nav class="wb-subnav" aria-label="记忆的子页">${MEMORY_SUBS.map(([id, label]) =>
    `<a href="#memory${id ? `/${id}` : ""}"${id === current ? ' aria-current="page"' : ""}>${esc(label)}</a>`).join("")}</nav>`;
}

function recordBox(ui) {
  const chosen = boxStage(ui);
  const options = MEMORY_STAGES.map((s) => `<option value="${esc(s)}"${s === chosen ? " selected" : ""}>${esc(s)}</option>`).join("");
  return '<section class="mem-record"><h2>记一条</h2><div class="wb-form">' +
    `<label for="memory-text">话<textarea id="memory-text" class="wb-in" rows="4" maxlength="300" autocomplete="off">${esc(ui.draft?.text ?? "")}</textarea></label>` +
    `<label for="memory-stage">用在哪个阶段<select id="memory-stage" class="wb-in">${options}</select></label>` +
    `<button type="button" class="wb-btn" data-memory="record"${ui.busy ? " disabled" : ""}>记下</button></div>` +
    `${ui.note ? `<p class="wb-warn" role="alert"><span>${esc(ui.note)}</span></p>` : ""}<p class="wb-cap">${esc(BOX_HELP)}</p></section>`;
}

function progress(data) {
  const chapters = list(data.chapters);
  const carded = chapters.filter((c) => c.carded);
  const rest = chapters.filter((c) => !c.carded);
  const left = rest.reduce((sum, c) => sum + (Number(c.left) || 0), 0);
  const row = (name, state) => `<li><b>${esc(name)}</b><span>${esc(state)}</span></li>`;
  const rows = carded.map((c) => row(c.name, c.reviewedOn ? "已整理成卡片" : "已整理成卡片，还没经你核对"));
  if (rest.length) rows.push(row(`其余 ${rest.length} 章 / ${left} 段`, "先原样挂着，还是原文"));
  return `<section class="mem-progress"><h2>书整理到哪了</h2><ul>${rows.join("")}</ul>` +
    '<a class="wb-btn plain" href="#memory/book">去全书看</a>' +
    `<p class="wb-cap">书里已经做进模式栏、复盘栏和打法库的 ${esc(data.totals?.inApp ?? 0)} 段不在记忆里重复。</p></section>`;
}

function item(key, words, label, opened, ui) {
  const open = ui.open?.has(key) === true;
  return `<li class="mem-item"><div><p>${esc(words)}</p>` +
    `<button type="button" class="mem-src" data-memory="open" data-key="${esc(key)}" aria-expanded="${open}">${esc(label)}</button></div>` +
    `${open ? `<div class="mem-open">${opened()}</div>` : ""}</li>`;
}
const ruleItem = (rule, ui) => item(`rule:${rule.id}`, rule.text, `${byWhom(rule)} · ${chinaDay(rule.recordedAt)}`,
  () => `<p>${esc(`${rule.by === "claude" ? "Claude 替你" : "你"} ${chinaDay(rule.recordedAt)} 记的。${isText(rule.note) ? rule.note : "没有写来历。"}`)}</p>`, ui);
const cardItem = (card, ui) => item(`card:${card.id}`, card.text, `原文 ${list(card.sources).map((s) => s.id).join("、")}`,
  () => list(card.sources).map((s) => `<p>${esc(`${s.id}　${s.text ?? ""}`)}</p>`).join(""), ui);
const group = (name, items) => (items.length ? `<section class="mem-group"><h2>${esc(name)}</h2><ul>${items.join("")}</ul></section>` : "");

function stagePage(data, ui) {
  const stage = shownStage(ui.route, ui.today);
  const today = isNamedStage(ui.today) ? ui.today : null;
  const links = MEMORY_STAGES.map((s) => `<a href="${esc(stageHref(s))}"${s === stage ? ' aria-current="page"' : ""}>${esc(s)}` +
    `${s === today ? '<span class="mem-today">今天</span>' : ""}</a>`).join("");
  const rules = list(data.rules).filter((r) => hasStage(r, stage));
  const cards = list(data.cards).filter((c) => hasStage(c, stage));
  const count = rules.length + cards.length;
  const lede = (stage === today ? `今天的模式是${stage}。` : "") +
    (stage === ANY_STAGE ? `不分阶段的，书里和你自己记着 ${count} 条。` : `书里和你自己关于${stage}记着 ${count} 条。`);
  const kinds = list(data.kinds).length ? data.kinds : KINDS;
  const unreviewed = list(data.chapters).filter((c) => c.carded && !c.reviewedOn && cards.some((card) => card.chapter === c.id));
  const notes = [
    isText(data.inAppNotes?.[stage]) ? `<p class="wb-cap">${esc(data.inAppNotes[stage])}</p>` : "",
    `<p class="wb-cap">${esc(CAVEAT)}</p>`,
    unreviewed.length === 1 ? `<p class="mem-note">${esc(UNREVIEWED)}</p>`
      : unreviewed.length > 1 ? `<p class="mem-note">${esc(`这几章的卡片还没经你核对：${unreviewed.map((c) => c.name).join("、")}。`)}</p>` : "",
  ].join("");
  const groups = group("你定的", rules.map((r) => ruleItem(r, ui))) +
    kinds.map(([kind, name]) => group(name, cards.filter((c) => c.kind === kind).map((c) => cardItem(c, ui)))).join("");
  return `<nav class="mem-stages" aria-label="阶段">${links}</nav>` +
    `<div class="wb-two"><section><header class="mem-head"><h1 class="mem-stage">${esc(stage)}</h1><p>${esc(lede)}</p></header>${notes}` +
    `${groups || `<p class="wb-empty">${esc(NOTHING_HERE)}</p>`}</section>` +
    `<aside>${recordBox(ui)}${progress(data)}</aside></div>`;
}

function searchResults(data, query) {
  const needle = query.trim().toLowerCase();
  const chapterName = (id) => list(data.chapters).find((c) => c.id === id)?.name ?? "";
  const hits = [
    ...list(data.paragraphs).filter((p) => String(p.text ?? "").toLowerCase().includes(needle))
      .map((p) => ({ at: idNumber(p.id), chapter: p.chapter, ids: p.id, card: false, words: p.text })),
    ...list(data.cards).filter((c) => String(c.text ?? "").toLowerCase().includes(needle))
      .map((c) => ({ at: idNumber(list(c.sources)[0]?.id), chapter: c.chapter, ids: list(c.sources).map((s) => s.id).join("、"), card: true, words: c.text })),
  ].sort((a, b) => a.at - b.at);
  if (!hits.length) return '<p class="wb-empty">没找到。</p>';
  const shown = hits.slice(0, SEARCH_MAX).map((h) => `<li class="mem-hit"><span>${esc(chapterName(h.chapter))}</span><span class="n">${esc(h.ids)}</span>` +
    `${h.card ? '<span class="mem-tag">卡片</span>' : ""}<p>${esc(h.words)}</p></li>`).join("");
  const more = hits.length > SEARCH_MAX ? `<p class="wb-cap">还有 ${hits.length - SEARCH_MAX} 条没列出，换个词再找。</p>` : "";
  return `<h2>找到 ${hits.length} 条</h2><ul class="mem-hits">${shown}</ul>${more}`;
}

function chosenChapter(data, chapter) {
  const inApp = Number(chapter.inApp) || 0;
  const places = list(chapter.places);
  const lede = inApp > 0 && places.length ? `本章 ${chapter.total} 段，其中 ${inApp} 段已经做进${joinAnd(places)}，不在这里重复。`
    : inApp > 0 ? `本章 ${chapter.total} 段，其中 ${inApp} 段已经做进工作台，不在这里重复。` : `本章 ${chapter.total} 段。`;
  const body = chapter.carded
    ? '<p>这一章已经整理成卡片，按阶段看。</p><a class="wb-btn plain" href="#memory">去按阶段看</a>'
    : `<div class="mem-text">${list(data.paragraphs).filter((p) => p.chapter === chapter.id).map((p) => `<p>${esc(`${p.id}　${p.text ?? ""}`)}</p>`).join("")}</div>`;
  return `<h2>${esc(chapter.name)}</h2><p>${esc(lede)}</p>${body}`;
}

function bookPage(data, ui) {
  const totals = data.totals ?? {};
  const chapters = list(data.chapters);
  const chosen = chapters.find((c) => c.id === ui.chapter) ?? chapters[0];
  const buttons = chapters.map((c) => `<button type="button" class="mem-chapter" data-memory="chapter" data-chapter="${esc(c.id)}" aria-pressed="${c === chosen}">` +
    `<b>${esc(c.name)}</b><span>剩下 ${esc(c.left)} 段</span>${c.inApp > 0 ? `<span>另有 ${esc(c.inApp)} 段已在 app</span>` : ""}` +
    `<span>${c.carded ? "已整理成卡片" : "还是原文"}</span></button>`).join("");
  const right = isText(ui.query) ? searchResults(data, ui.query) : chosen ? chosenChapter(data, chosen) : "";
  return `<div class="mem-toolbar"><p class="mem-lede">${esc(`一共 ${totals.paragraphs ?? 0} 段，${totals.inApp ?? 0} 段已在 app，剩下 ${totals.left ?? 0} 段。`)}</p>` +
    `<label class="mem-search" for="memory-search">在卡片和原文里找<input id="memory-search" class="wb-in" type="search" autocomplete="off" spellcheck="false" value="${esc(ui.query ?? "")}"></label></div>` +
    `<div class="mem-book"><nav class="mem-chapters" aria-label="九章">${buttons}</nav><section class="mem-chosen">${right}</section></div>`;
}


// ---- 怎么判 ----

// How an identity label looks, by the market page's rule (PR 12, role-tracks.mjs):
// 总龙 and 龙头 solid, another …龙 that is not 前… outlined, the rest plain.
export function roleLook(tag) {
  const t = String(tag ?? "");
  if (t === "总龙" || t === "龙头") return "solid";
  return t.includes("龙") && !t.startsWith("前") ? "line" : "plain";
}
const roleTag = (tag) => `<span class="mem-role is-${roleLook(tag)}">${esc(tag)}</span>`;
const cnCount = (n) => (n >= 0 && n <= 10 ? CN_DIGITS[n] : String(n));
const judgeHref = (id, gaps = false) => `#memory/judge/${encodeURIComponent(id)}${gaps ? "/gaps" : ""}`;
const isJudgments = (value) => Array.isArray(value) && value.length > 0;
// The judgment a route names, else the first on the list.
function routeJudgment(data, route) {
  const all = list(data.judgments);
  return all.find((j) => j.id === route.judgment) ?? all[0] ?? null;
}
const openGaps = (j) => list(j.gaps).filter((g) => g.status === "open");
const ruleLine = (rule) => `你定的 · ${chinaDay(rule?.recordedAt)}`;

function judgeHead(data, j) {
  const span = j.ready && j.span ? `出处 ${j.span.paragraphs} 段，跨${cnCount(list(j.span.chapters).length)}章。` : "";
  const buttons = list(data.judgments).map((x) => `<a class="mem-jbtn" href="${esc(judgeHref(x.id))}"${x.id === j.id ? ' aria-current="page"' : ""}>` +
    `${esc(x.name)}${x.ready ? "" : "<span>还没整理</span>"}</a>`).join("");
  let bar = "";
  if (j.ready && list(j.gaps).length) {
    const open = openGaps(j).length;
    bar = open > 0
      ? `<p class="mem-gapbar"><span>${esc(`这套判法和别的记忆有 ${open} 处出入，等你定。`)}</span><a href="${esc(judgeHref(j.id, true))}">${esc(`看这 ${open} 处`)}</a></p>`
      : `<p class="mem-gapdone">${esc(`有出入的 ${j.gaps.length} 处都定过了。`)}<a href="${esc(judgeHref(j.id, true))}">看怎么定的</a></p>`;
  }
  return `<section class="mem-jhead"><div class="mem-jtitle"><h1>${esc(j.name)}</h1>` +
    `${j.ready ? `<p>${esc(`${j.summary ?? ""}${span}`)}</p>` : ""}</div>` +
    `<nav class="mem-jlist" aria-label="看哪一条判法">${buttons}</nav>${bar}` +
    `${j.ready && !j.reviewedOn ? `<p class="mem-note">${esc(JUDGE_UNREVIEWED)}</p>` : ""}` +
    `<p class="wb-cap">${esc(CAVEAT)}</p></section>`;
}

function judgeItem(j, it, ui) {
  const key = `judge:${j.id}:${it.id}`;
  const open = ui.open?.has(key) === true;
  const sources = list(it.sources);
  const gap = list(it.openGaps).length ? '<span class="mem-gaptag">有出入</span>' : "";
  const who = isText(it.addedBy) ? `<span class="mem-added">${esc(it.addedBy)}</span>` : "";
  const src = sources.length
    ? `<button type="button" class="mem-src" data-memory="open" data-key="${esc(key)}" aria-expanded="${open}">${esc(`原文 ${sources.map((x) => x.id).join("、")}`)}</button>`
    : "";
  const body = `<p>${esc(it.text)}</p><div class="mem-jsrc">${src}${who}${gap}</div>` +
    `${open ? `<div class="mem-open">${sources.map((x) => `<p>${esc(`${x.id}　${x.text ?? ""}`)}</p>`).join("")}</div>` : ""}`;
  return `<li class="mem-jitem${isText(it.tag) ? " has-tag" : ""}">${isText(it.tag) ? `<div>${roleTag(it.tag)}</div>` : ""}<div>${body}</div></li>`;
}

function judgeAside(j) {
  const ex = j.example ?? {};
  const exRows = list(ex.rows).map((r) => `<li>${roleTag(r.tag)}<strong>${esc(r.name)}</strong><span>${esc(r.text)}</span></li>`).join("");
  const related = list(j.related).map((r) => {
    if (r.kind === "ask" && r.status !== "settled") return `<li>${esc(r.text)}<span class="is-ask">等你点头</span></li>`;
    const rule = r.rule ?? {};
    return `<li>${esc(rule.text)}<span>${esc(ruleLine(rule))}</span></li>`;
  }).join("");
  return `<aside class="mem-jaside"><h2>用在哪</h2><p>${esc(j.usedIn?.text ?? "")}</p>` +
    `${isText(j.usedIn?.href) && j.usedIn.href.startsWith("#") ? `<a class="mem-jlink" href="${esc(j.usedIn.href)}">去行情页看</a>` : ""}` +
    `<h2>${esc(`例子：${ex.title ?? ""}`)}</h2>${isText(ex.scope) ? `<p class="wb-cap">${esc(ex.scope)}</p>` : ""}<ul class="mem-example">${exRows}</ul>` +
    `${related ? `<h2>相关的规矩</h2><ul class="mem-related">${related}</ul>` : ""}` +
    `<h2>这条怎么来的</h2><p class="mem-origin">${esc(j.origin ?? "")}</p></aside>`;
}

function judgeBody(j, ui) {
  if (!j.ready) {
    const lines = isText(j.book)
      ? `<p>${esc(`这一条还没整理。书里这部分在 ${j.book}。`)}</p><p>${esc(`现在去哪里看：${j.where ?? ""}`)}</p>` +
        `${isText(j.href) && j.href.startsWith("#") ? `<a class="wb-btn plain" href="${esc(j.href)}">去看</a>` : ""}`
      : `<p>${esc(JUDGE_BROKEN)}</p>`;
    return `<div class="mem-jlater">${lines}</div>`;
  }
  const groups = list(j.groups).map((g) => {
    const items = list(g.items);
    const unit = items.length && items.every((it) => isText(it.tag)) ? "种" : "条";
    return `<section class="mem-jgroup"><h2>${esc(g.title)}<span class="n">${esc(`${items.length} ${unit}`)}</span></h2>` +
      `<ul>${items.map((it) => judgeItem(j, it, ui)).join("")}</ul></section>`;
  }).join("");
  return `<div class="wb-two"><section>${groups}</section>${judgeAside(j)}</div>`;
}

function gapItem(g) {
  const rows = list(g.rows).map((r) => `<dt>${esc(r.label)}</dt><dd>${esc(r.text)}</dd>`).join("");
  const settled = g.status === "settled" && g.rule;
  const mine = settled ? `<dt class="is-mine">你定的</dt><dd class="is-mine">${esc(g.rule.text)}` +
    `<span>${esc(`${chinaDay(g.rule.recordedAt)} · ${byWhom(g.rule)}`)}</span></dd>` : "";
  return `<li class="mem-gap"><div class="mem-gaphead"><h3><span class="n">${esc(g.n)}</span>${esc(g.title)}</h3>` +
    `<span class="mem-state${settled ? "" : " is-open"}">${settled ? "已定" : "等你定"}</span></div><dl>${rows}${mine}</dl></li>`;
}

const GAP_SIDES = [["memory", "和书里的卡片、你定的规矩"], ["workbench", "和工作台别处的算法"]];

function gapsPage(j) {
  const gaps = list(j.gaps);
  const open = openGaps(j).length;
  const sides = GAP_SIDES.map(([side, name]) => {
    const mine = gaps.filter((g) => g.with === side);
    return mine.length ? `<section class="mem-jgroup"><h2>${esc(name)}<span class="n">${esc(`${mine.length} 处`)}</span></h2><ul>${mine.map(gapItem).join("")}</ul></section>` : "";
  }).join("");
  const lede = `这套判法和别的记忆对不上的地方。两边的话都摆出来，${open ? "等你定。" : "都定过了。"}`;
  return `<section class="mem-jhead"><a class="mem-back" href="${esc(judgeHref(j.id))}">${esc(`回到“${j.name}”`)}</a>` +
    `<div class="mem-jtitle is-gaps"><h1>${esc(`有出入的 ${gaps.length} 处`)}</h1><p>${esc(lede)}</p></div></section>` +
    `<div class="wb-two wide"><section>${sides || `<p class="wb-empty">这条判法和别的记忆没有出入。</p>`}</section>` +
    `<aside class="mem-jaside"><h2>怎么定</h2><p>${esc(HOW_TO_SETTLE)}</p><p>${esc(`定了的，这里换成你是怎么定的，“${j.name}”那一页跟着改。`)}</p>` +
    `<h2>这次对了哪些</h2><p>${esc(j.gapsChecked ?? "")}</p>` +
    `${isText(j.gapsCheckedOn) ? `<p class="wb-cap">${esc(`Claude ${j.gapsCheckedOn.slice(5)} 对的；“建议”只是建议，等你定。`)}</p>` : ""}</aside></div>`;
}

function judgePage(data, ui) {
  if (!isJudgments(data.judgments)) return `<p class="wb-empty">${esc(JUDGE_NONE)}</p>`;
  const j = routeJudgment(data, ui.route);
  const known = list(data.judgments).some((x) => x.id === ui.route.judgment);
  if (ui.route.gaps && known && j.ready) return gapsPage(j);
  return judgeHead(data, j) + judgeBody(j, ui);
}

// What a rule tied to a judgment settles, in words for 你定的: "用在：…" or "定的是：…".
function tieLine(data, rule) {
  if (!isText(rule.judgment)) return "";
  const j = list(data.judgments).find((x) => x.id === rule.judgment);
  const name = j?.name ?? rule.judgment;
  if (!isText(rule.settles)) return `用在：${name}`;
  const gap = list(j?.gaps).find((g) => g.id === rule.settles);
  if (gap) return `定的是：${name} 第 ${gap.n} 处`;
  const ask = list(j?.related).find((r) => r.kind === "ask" && r.id === rule.settles);
  return ask ? `定的是：${name} 等你点头的一句` : `定的是：${name} ${rule.settles}`;
}

function minePage(data, ui) {
  const rules = list(data.rules);
  const row = (rule) => `<li class="mem-rule"><time class="n">${esc(chinaDay(rule.recordedAt))}</time><div><p>${esc(rule.text)}</p>` +
    `<span>${esc(`用在：${list(rule.stages).join("、")}`)}</span>${tieLine(data, rule) ? `<span>${esc(tieLine(data, rule))}</span>` : ""}<span>${esc(byWhom(rule))}</span>` +
    `${isText(rule.note) ? `<span>${esc(rule.note)}</span>` : ""}</div>` +
    `<button type="button" class="wb-pill" data-memory="void" data-id="${esc(rule.id)}"${ui.busy ? " disabled" : ""}>${ui.armed === rule.id ? CONFIRM_VOID : "作废"}</button></li>`;
  const voidNote = ui.voidNote ? `<p class="wb-warn" role="alert"><span>${esc(ui.voidNote)}</span></p>` : "";
  const body = rules.length ? `<ul class="mem-rules">${rules.map(row).join("")}</ul>` : `<p class="wb-empty">${esc(NO_RULES)}</p>`;
  return `<div class="wb-two"><section><h1>你定的</h1>${voidNote}${body}<h2>系统提的</h2><p class="wb-empty">${esc(SYSTEM_NOTE)}</p></section>` +
    `<aside>${recordBox(ui)}</aside></div>`;
}

/**
 * The page for one MemoryView (null before the first read). `ui` is the page's
 * state: { route, today, open, query, chapter, draft: { text, stage }, armed,
 * busy, note, failed }, plus `voidNote` for what the last 作废 said.
 */
export function memoryPageHtml(data, ui) {
  const view = isView(data) ? data : null;
  const lines = [];
  if (ui.failed) lines.push(view ? STALE : NOT_READ);
  for (const problem of list(view?.problems)) lines.push(String(problem));
  if (Number(view?.damagedLines) > 0) lines.push(`记忆文件里有 ${view.damagedLines} 行读不出来，没有计入。`);
  const top = subnav(ui.route.page) + lines.map(warn).join("");
  if (!view) return top + (ui.failed ? "" : `<p class="wb-empty">${esc(LOADING)}</p>`);
  const page = ui.route.page === "book" ? bookPage(view, ui) : ui.route.page === "mine" ? minePage(view, ui)
    : ui.route.page === "judge" ? judgePage(view, ui) : stagePage(view, ui);
  return top + page;
}

// ---- the page ----

/**
 * `todayStage()` names the stage the mode tab shows today (anything not among
 * the ten means none). `timers` is accepted for the pages' common shape; this
 * page runs no timers: it reads on entry and after a write, and does not poll.
 */
export function createMemoryPage({ onChange, toast, getToken, todayStage = () => null, newOpId = () => crypto.randomUUID(), timers = globalThis }) {
  void timers;
  const state = {
    active: false, view: null, failed: false, reading: false, sub: null, route: parseMemorySub(null),
    open: new Set(), query: "", chapter: null, draft: { text: "", stage: "" },
    armed: null, busy: false, note: null, voidNote: null,
  };
  // The opId of each write, kept until an HTTP answer comes for it.
  const ops = { record: null, voids: new Map() };
  let readId = 0;
  const changed = () => { if (state.active) onChange(); };
  const today = () => {
    try {
      return todayStage() ?? null;
    } catch {
      return null;
    }
  };

  async function read() {
    const id = ++readId;
    state.reading = true;
    let data = null;
    try {
      data = await readJson(MEMORY);
      if (!isView(data)) data = null;
    } catch { /* counted as a failed read below */ }
    if (id !== readId) return;
    state.reading = false;
    if (data) state.view = data;
    state.failed = !data;
    changed();
  }

  // The answer, or null when none came (offline, timed out, no token).
  async function send(url, body) {
    state.busy = true;
    changed();
    try {
      return await writeJson("POST", url, body, { getToken });
    } catch {
      return null;
    } finally {
      state.busy = false;
    }
  }

  async function record() {
    const words = state.draft.text.trim();
    state.note = null;
    if (!words) {
      state.note = EMPTY_DRAFT;
      changed();
      return;
    }
    const stage = boxStage({ route: state.route, today: today(), draft: state.draft });
    const sentStage = state.draft.stage;
    ops.record ??= newOpId();
    const result = await send(RULES, { opId: ops.record, text: words, stages: [stage], by: "owner" });
    if (!result) {
      state.note = NO_ANSWER; // the next click resends under the same opId
      changed();
      return;
    }
    ops.record = null;
    if (result.ok) {
      toast(`记下了，在「${stage}」。`);
      // Words typed while the request was out stay: clear only a box still holding what was sent.
      if (state.draft.text.trim() === words && state.draft.stage === sentStage) state.draft = { text: "", stage: "" };
    } else if (result.status === 409) state.note = OP_CHANGED; // an unanswered send had landed, then the draft changed; ops.record is already clear
    else state.note = result.message ?? NOT_RECORDED;
    changed();
    read();
  }

  // The first click asks; the next single click sends.
  async function voidRule(id, detail) {
    if (state.armed !== id) {
      state.armed = id;
      changed();
      return;
    }
    if (detail > 1) return;
    state.armed = null;
    state.voidNote = null;
    const opId = ops.voids.get(id) ?? newOpId();
    ops.voids.set(id, opId);
    const result = await send(`${RULES}/${encodeURIComponent(id)}/void`, { opId });
    if (!result) {
      state.voidNote = VOID_NO_ANSWER;
      changed();
      return;
    }
    ops.voids.delete(id);
    if (result.ok) toast("作废了。");
    else state.voidNote = result.message ?? NOT_VOIDED;
    changed();
    read();
  }

  const doc = globalThis.document;
  doc?.addEventListener("click", (event) => {
    if (!state.active) return;
    const el = event.target?.closest?.("[data-memory]");
    const action = el && !el.disabled ? el.dataset.memory : null;
    // Any click but the confirming one puts a waiting 作废 back.
    if (state.armed !== null && !(action === "void" && el.dataset.id === state.armed)) {
      state.armed = null;
      changed();
    }
    if (action === "open" && isText(el.dataset.key)) {
      const key = el.dataset.key;
      if (state.open.has(key)) state.open.delete(key);
      else state.open.add(key);
      changed();
    }
    if (action === "chapter" && isText(el.dataset.chapter)) {
      state.chapter = el.dataset.chapter;
      changed();
    }
    if (state.busy) return;
    // A double-click's second click is not a second entry.
    if (action === "record" && !(event.detail > 1)) record();
    if (action === "void" && isText(el.dataset.id)) voidRule(el.dataset.id, event.detail ?? 1);
  });
  // Typing is kept so a re-render does not lose it; only the search redraws.
  // The draft and the stage are stored without a redraw. While an input method
  // is composing (pinyin before the character is chosen) the search is stored
  // but not redrawn: replacing the field would cancel the composition. Its end
  // redraws (Safari sends the last input before compositionend).
  let drawnQuery = "";
  const redrawSearch = () => {
    if (state.query === drawnQuery) return;
    drawnQuery = state.query;
    changed();
  };
  const typed = (event) => {
    const { id, value } = event.target ?? {};
    if (!state.active) return;
    if (id === "memory-text") state.draft.text = String(value ?? "");
    else if (id === "memory-stage" && MEMORY_STAGES.includes(value)) state.draft.stage = value;
    else if (id === "memory-search" && event.type !== "change") {
      state.query = String(value ?? "");
      if (event.type === "input" && event.isComposing) return;
      redrawSearch();
    }
  };
  doc?.addEventListener("input", typed);
  doc?.addEventListener("change", typed);
  doc?.addEventListener("compositionend", typed);

  const uiOf = (route) => ({
    route, today: today(), open: state.open, query: state.query, chapter: state.chapter, draft: state.draft,
    armed: state.armed, busy: state.busy, note: state.note, voidNote: state.voidNote, failed: state.failed,
  });

  return {
    render(sub) {
      state.route = parseMemorySub(sub);
      return memoryPageHtml(state.view, uiOf(state.route));
    },
    // Reads on entering the tab the first time, and again on entry when the
    // last read failed; a sub-route change reads nothing. Moving to another
    // sub-page lets the record box preselect that page's stage again.
    setActive(active, sub = null) {
      if (sub !== state.sub) {
        state.sub = sub;
        state.route = parseMemorySub(sub);
        state.draft.stage = "";
        state.armed = null;
      }
      if (!active) {
        state.active = false;
        state.armed = null;
        return;
      }
      if (state.active) return;
      state.active = true;
      if (!state.reading && (!state.view || state.failed)) read();
    },
  };
}
