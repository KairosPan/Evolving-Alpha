// The 复盘 tab: what happened, day by day. For the day picked (today first,
// then every day with looks): how the market's mode went through the day, the
// closing review (自动复盘), the auction, the market's figures and their
// reading from the day's latest look, and every look the workbench took. It
// reads GET /api/mode/days, /api/mode/looks/:date, /api/review/:date and
// /api/themes; its one write takes a theme off the list (DELETE /api/themes/:id).
// The mode tab looks forward; everything that looks back is here.
import { auctionHtml, cycleHtml, lookListHtml, observedHtml } from "./cycle-view.js";
import { modeName } from "./mode-words.js";
import { esc, readJson, writeJson } from "./page-io.js";

// Today's looks and review are read again every 20 s while the tab is on screen;
// a read that failed is tried again in 15 s.
const TODAY_MS = 20000;
const RETRY_MS = 15000;
const CLOCK = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const monthDay = (date) => String(date ?? "").slice(5);
const clockOf = (iso) => {
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? CLOCK.format(at) : "";
};
const isText = (value) => typeof value === "string" && value.trim() !== "";

/** The days to pick, today first ("今天 MM-DD"); the one shown is pressed. */
export function dayStripHtml(days, selected, today) {
  if (!days?.length) return "";
  return `<div class="wb-seg mode-days" role="group" aria-label="看哪一天">${days.map((date) =>
    `<button type="button" data-review="day" data-day="${esc(date)}" aria-pressed="${date === selected}">${esc(date === today ? `今天 ${monthDay(date)}` : monthDay(date))}</button>`).join("")}</div>`;
}

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const list = (value) => (Array.isArray(value) ? value : []);
const pct = (ratio) => `${Math.round(ratio * 100)}%`;
const chinaDate = (iso) => {
  const time = new Date(iso).getTime();
  return Number.isFinite(time) ? new Date(time + 8 * 3_600_000).toISOString().slice(0, 10) : null;
};
const boards = (streak) => (finite(streak) && streak > 1 ? `${streak} 板` : "首板");
const nameOf = (stock) => stock?.name || stock?.symbol || "";
const judgedName = (judged) => judged.stage ?? modeName(judged.mode);
const keyLooks = (day) => list(day.items).filter((item) => item.trigger === "key" && item.kind === "board" && item.complete && item.mode);

// How the market's mode went through the day: where it opened, each key look's judgment.
function trailText(day) {
  const steps = [];
  if (day.opening) steps.push(`开盘沿用 ${monthDay(day.opening.date)} ${day.opening.keyTime === "15:00" ? "收盘" : clockOf(day.opening.at)} ${judgedName(day.opening)}`);
  for (const item of keyLooks(day)) steps.push(`${item.keyTime === "15:00" ? "15:00 收盘" : item.keyTime} ${judgedName(item)}`);
  return steps.length ? `模式：${steps.join(" → ")}` : "这一天没有判定过的模式。";
}

// The day's last word on the mode: its latest key look, else the mode it opened with.
function lastMode(day) {
  const last = keyLooks(day).at(-1);
  if (last) return { label: last.keyTime === "15:00" ? "收盘" : last.keyTime, name: judgedName(last) };
  return day.opening ? { label: "开盘沿用", name: judgedName(day.opening) } : null;
}

// The review laid out (the closing one, else today's live look at the pool) and the line saying when it is from.
function shownReview(day, review, failed) {
  if (failed && !review) return { record: null, when: "收盘复盘这次没读到，稍后再试。", warn: true };
  const saved = review?.review, live = review?.live;
  if (saved && isText(saved.headline)) {
    const on = chinaDate(saved.reviewedAt);
    const at = on ? `${on !== saved.date ? `${monthDay(on)} ` : ""}${clockOf(saved.reviewedAt)} 定稿` : "";
    return { record: saved, when: `收盘复盘${at ? ` ${at}` : ""}`, say: saved.headline };
  }
  if (live && isText(live.headline))
    return { record: live, when: `${live.closed === true ? "收盘" : "盘中"} ${clockOf(live.at)}`, say: live.headline };
  return { record: null, when: day.isToday ? "今天的收盘复盘要等晚上定稿。" : "这一天没有收盘复盘。" };
}

// The summary's four figures: the day's latest look, else the review's own count and height.
function figuresHtml(day, record) {
  const tiles = [];
  let from = "";
  const snap = day.board?.snapshot;
  if (snap?.limitUp || snap?.limitDown || snap?.broken) {
    const { limitUp, limitDown, broken } = snap;
    if (limitUp) tiles.push(["涨停", `${limitUp.count} 家`]);
    if (limitDown) tiles.push(["跌停", `${limitDown.count} 家`]);
    if (broken && finite(broken.rate)) tiles.push(["炸板率", pct(broken.rate)]);
    if (limitUp) tiles.push(["最高", `${limitUp.maxHeight} 板`]);
    from = snap.waitingOpen || snap.phase === "pre" ? `上一交易日 ${monthDay(snap.date)} 收盘的数`
      : snap.phase === "mid" ? `盘中 ${clockOf(snap.servedAt)} 的数` : `${monthDay(snap.date)} 收盘的数`;
  } else if (record && finite(record.total)) {
    tiles.push(["涨停", `${record.total} 家`]);
    if (finite(record.topStreak)) tiles.push(["最高", `${record.topStreak} 板`]);
    from = record.live ? `${record.closed === true ? "收盘" : "盘中"} ${clockOf(record.at)} 的数` : "复盘时的数";
  }
  if (!tiles.length) return "";
  return `<div class="wb-tiles rv-tiles">${tiles.map(([label, value]) => `<div><span>${esc(label)}</span><b class="n">${esc(value)}</b></div>`).join("")}</div>` +
    `<p class="wb-cap">${esc(from)}</p>`;
}

function heroHtml(day, shown) {
  const mode = lastMode(day);
  const top = `<div class="rv-top"><h1 class="review-title">${esc(`${day.isToday ? "今天 " : ""}${monthDay(day.date)} 复盘`)}</h1>` +
    (mode ? `<div class="rv-mode"><span>${esc(mode.label)}</span><b>${esc(mode.name)}</b></div>` : "") + "</div>";
  return `<section class="rv-hero">${top}<p class="rv-when${shown.warn ? " is-warn" : ""}">${esc(shown.when)}</p>` +
    figuresHtml(day, shown.record) +
    (isText(shown.say) ? `<p class="rv-say">${esc(shown.say)}</p>` : "") +
    `<p class="review-trail">${esc(trailText(day))}</p></section>`;
}

// Taking a theme off the list from here: 删, then once more to confirm.
const DELETE_LABEL = "删";
const CONFIRM_LABEL = "确定删掉？再点一次";
const DELETING = "正在删…";
const GONE = "已不在名单";
const DELETED = "题材已删掉。";
const DELETE_NO_ANSWER = "没删掉，网络不通。稍后再试。";
const NOT_DELETED = "没删掉，稍后再试。";
const UNDONE = "已撤回。";
const NOT_UNDONE = "没撤回，稍后再试。";
const UNDO_NO_ANSWER = "没撤回，网络不通。稍后再试。";

// A theme's 删, or 已不在名单 once it is off the list. `list`: { themeIds } the
// ids on the list now (null while not known: then nothing is offered),
// `armed` the one asking once more, `deleting` the one being deleted.
function themeControl(id, name, list) {
  if (!isText(id) || !Array.isArray(list.themeIds)) return "";
  if (!list.themeIds.includes(id)) return `<span class="rv-gone">${GONE}</span>`;
  const deleting = list.deleting === id, armed = !deleting && list.armed === id;
  const label = armed ? `确定从名单删掉${name}？再点一次` : `从名单删掉${name}`;
  return `<button type="button" class="wb-pill rv-del" data-review="delete-theme" data-theme-id="${esc(id)}" aria-label="${esc(label)}"${deleting ? " disabled" : ""}>` +
    `${deleting ? DELETING : armed ? CONFIRM_LABEL : DELETE_LABEL}</button>`;
}

// A stock as a name block, its streak beside it when it has one.
const chip = (stock) => `<span>${esc(nameOf(stock))}${finite(stock?.streak) && stock.streak > 1 ? ` <small>${esc(stock.streak)} 板</small>` : ""}</span>`;

// What the list got of a main line, as a tag; `closed`: a live look at the closed market.
function tagOf(line, closed) {
  if (line.outcome === "added") return ["is-added", "已加进名单"];
  if (line.outcome === "listed") return ["is-listed", `已在名单：${line.themeName ?? ""}`];
  if (line.outcome === "candidate") return ["is-wait", "候选，等模型认"];
  // A candidate the model answered after the review was made (the server reads it again from the lines ledger).
  if (line.outcome === "named") return ["is-wait", `模型认成：${line.lineName ?? ""}`];
  if (line.outcome === "generic") return ["is-left", "标签太泛，不成线"];
  if (line.outcome === "fixed") return ["is-left", "你撤回过，模型不再认"];
  if (line.outcome === "refused" || line.outcome === "held" || line.outcome === "noRoom") return ["is-left", "没放下"];
  if (line.outcome === "capped") return ["is-left", "今天加满了"];
  if (line.outcome === "waiting") return ["is-wait", closed ? "等收盘复盘时加" : "等下一次检查"];
  return null;
}
function noteOf(line) {
  if (line.outcome === "listed" && list(line.shared).length) return `题材里已有 ${line.shared.join("、")}。`;
  if (line.outcome === "named") return "名单里没有它的题材。";
  if (line.outcome === "fixed") return "这个标签的归属你撤回过，agent 不能再改。";
  if ((line.outcome === "refused" || line.outcome === "noRoom") && isText(line.reason)) return line.reason;
  if (line.outcome === "held") return "前面已经放不下，这个没有再试。";
  return "";
}
// A line whose theme the review added can take it off the list again.
function lineHtml(line, closed, themeList) {
  const tag = tagOf(line, closed);
  const rest = list(line.members).filter((member) => member?.symbol !== line.leader?.symbol);
  const note = noteOf(line);
  return `<article class="rv-line"><div class="rv-line-head"><b>${esc(line.name ?? line.industry)}</b><span>${esc(`涨停 ${line.limitUpCount} 家`)}</span>` +
    (tag ? `<span class="rv-tag ${tag[0]}">${esc(tag[1])}</span>` : "") +
    (line.outcome === "added" ? themeControl(line.themeId, line.themeName ?? line.industry, themeList) : "") + "</div>" +
    (line.leader ? `<p class="rv-lead">领涨 <b>${esc(nameOf(line.leader))}</b> ${esc(boards(line.leader.streak))}</p>` : "") +
    (rest.length ? `<div class="rv-chips">${rest.map(chip).join("")}</div>` : "") +
    (note ? `<p class="wb-cap">${esc(note)}</p>` : "") + "</article>";
}
const strongText = (group) => `${group.industry} ${group.limitUpCount} 家${group.leader ? `（领涨 ${nameOf(group.leader)} ${boards(group.leader.streak)}）` : ""}`;
// A review grouped by industry (the reasons were out of reach) says so above its lines; a record without a basis is an old one and says nothing.
const INDUSTRY_NOTE = "涨停原因暂时拿不到，这次是按行业分的，没有动名单。";
function linesHtml(record, themeList) {
  const lines = list(record.lines);
  const strongest = list(record.strongest).slice(0, 3);
  const body = lines.length ? lines.map((line) => lineHtml(line, record.closed === true, themeList)).join("")
    : '<p class="rv-none">没有够线的主线。</p>' + (strongest.length ? `<p class="wb-cap">${esc(`涨停最多的：${strongest.map(strongText).join("、")}`)}</p>` : "");
  const basis = record.basis === "industry" ? `<p class="wb-cap rv-basis">${INDUSTRY_NOTE}</p>` : "";
  return `<section class="rv-lines"><h2>主线</h2>${basis}${body}</section>`;
}

// The streaks of the day, highest first, one row a height.
function ladderHtml(ladder) {
  const byHeight = new Map();
  for (const stock of list(ladder)) if (finite(stock?.streak)) byHeight.set(stock.streak, [...(byHeight.get(stock.streak) ?? []), stock]);
  const steps = [...byHeight].sort((a, b) => b[0] - a[0]);
  const body = steps.length
    ? steps.map(([height, stocks]) => `<div class="rv-step"><span class="n">${esc(height)} 板</span><div class="rv-chips">${stocks.map((stock) => `<span>${esc(nameOf(stock))}</span>`).join("")}</div></div>`).join("")
    : '<p class="wb-empty">没有连板</p>';
  return `<section class="rv-ladder"><h2>连板梯队</h2>${body}</section>`;
}

// Each theme on the list that day and which of its stocks hit the limit; one
// with none is quiet. Each still on the list now can be taken off it.
function themesHtml(themes, themeList) {
  const rows = list(themes).map((theme) => {
    const ups = list(theme.limitUps);
    const control = themeControl(theme.id, theme.name, themeList);
    return ups.length
      ? `<div class="rv-theme"><b>${esc(theme.name)}</b><span>${esc(`${theme.size} 只里涨停 ${ups.length} 只`)}</span>${control}<div class="rv-chips">${ups.map(chip).join("")}</div></div>`
      : `<div class="rv-theme is-quiet"><b>${esc(theme.name)}</b><span>${esc(`${theme.size} 只里没有涨停`)}</span>${control}</div>`;
  });
  return `<section class="rv-themes"><h2>名单里的题材</h2>${rows.join("") || '<p class="wb-empty">名单里没有题材。</p>'}</section>`;
}

// What the agent changed that day, each with an undo; `undo`: { armed, undoing } the change asking once more / being undone.
// Under a change of the model's, the reason it gave for it (`why`), when the server has one.
const UNDO_LABEL = "撤回";
const UNDO_CONFIRM = "确定撤回？再点一次";
const UNDOING = "正在撤回…";
const BY_WORDS = { rule: "规则", model: "模型", owner: "你" };
function undoControl(change, undo) {
  if (change.undone === true) return '<span class="rv-gone">已撤回</span>';
  if (change.canUndo !== true || !isText(change.id)) return "";
  const undoing = undo.undoing === change.id, armed = !undoing && undo.armed === change.id;
  return `<button type="button" class="wb-pill rv-del" data-review="undo-change" data-change-id="${esc(change.id)}"${undoing ? " disabled" : ""}>` +
    `${undoing ? UNDOING : armed ? UNDO_CONFIRM : UNDO_LABEL}</button>`;
}
function changesHtml(changes, model, undo) {
  const rows = list(changes).map((change) => {
    const title = change.by === "model" && isText(change.run) ? ` title="${esc(`第 ${change.run} 轮，底稿在 .runtime/lines/${change.run}/`)}"` : "";
    const why = isText(change.why) ? `<small class="rv-change-why">${esc(`理由：${change.why}`)}</small>` : "";
    return `<div class="rv-change"><span class="n">${esc(clockOf(change.at))}</span><span class="rv-change-text">${esc(change.text)}${why}</span>` +
      `<small${title}>${esc(BY_WORDS[change.by] ?? "")}</small>${undoControl(change, undo)}</div>`;
  });
  const runs = !model ? "" : model.enabled === false ? "模型关着：只按涨停原因分，不起名。"
    : finite(model.runs) && finite(model.max) ? `模型今天跑了 ${model.runs} 轮，最多 ${model.max} 轮。` : "";
  return `<section class="rv-changes"><h2>agent 改了什么</h2>${rows.join("") || '<p class="wb-empty">这一天 agent 没有改动。</p>'}` +
    (runs ? `<p class="wb-cap">${esc(runs)}</p>` : "") + "</section>";
}

// A folded part, drawn open when the user left it open (`opened`, the keys of the open ones).
// What the review rests on, as the service words it at the end of its text (daily-review-service.mjs NOTE).
const CAVEAT = "这段复盘只看了涨停池：分组是行情源给的行业，不是概念题材；消息面没有查，催化要另外核对。只描述行情，不是买卖建议。";

// The closing words, by what the lines were grouped by (daily-review-service.mjs NOTES); a record without a basis keeps CAVEAT.
const CAVEATS = {
  reason: "这段复盘按同花顺的涨停原因把股票归到线上；线的名字和催化是模型读消息栏认的，可能有错，每次改动都记在“agent 改了什么”里。只描述行情，不是买卖建议。",
  industry: `${INDUSTRY_NOTE}只描述行情，不是买卖建议。`,
};

const fold = (key, summary, body, opened) =>
  `<details class="rv-fold" data-fold="${key}"${opened.has(key) ? " open" : ""}><summary>${esc(summary)}</summary>${body}</details>`;

/**
 * The 复盘 page. `days` and `selected` pick the day; `today` labels today's
 * button; `day` is the day's looks (GET /api/mode/looks/:date), `review` its
 * review (GET /api/review/:date). From the top: the day in brief, its main
 * lines beside the ladder and the list's themes, the cycle's reading, then
 * folded away the market's figures, the looks and the review's own text.
 * `open`: the folds the user left open ("why", "figures", "looks", "text").
 * `themeIds`: the ids on the theme list now (null while not known), `armed`
 * the theme whose 删 asks once more, `deleting` the one being deleted.
 * `changes` and `model`: what the agent changed that day and its model's runs
 * (from the review answer); `undoArmed`/`undoing`: the change whose 撤回 asks
 * once more / is being undone.
 */
export function reviewPageHtml({ days = [], selected = null, today = null, day = null, review = null, failed = false, reviewFailed = false, open = [], themeIds = null, armed = null, deleting = null, changes = [], model = null, undoArmed = null, undoing = null } = {}) {
  const strip = dayStripHtml(days, selected ?? days[0] ?? null, today);
  if (!day) return `${strip}<p class="wb-empty">${failed ? "复盘这次没读到，稍后再试。" : "正在读取复盘。"}</p>`;
  const stale = failed ? '<p class="wb-warn"><span>复盘这次没读到，下面是上一次读到的。</span></p>' : "";
  const shown = shownReview(day, review, reviewFailed);
  const record = shown.record;
  const themeList = { themeIds, armed, deleting };
  const structured = Array.isArray(record?.lines);
  // A pool longer than one page was read in part: everything laid out below counts only that part.
  const cut = structured && record.truncated === true
    ? `<p class="wb-warn rv-cut"><span>${esc(`涨停的太多，这里只看了前 ${record.received} 只。`)}</span></p>` : "";
  const middle = structured
    ? `${cut}<div class="wb-two rv-two">${linesHtml(record, themeList)}<div>${ladderHtml(record.ladder)}${themesHtml(record.themes, themeList)}${changesHtml(changes, model, { armed: undoArmed, undoing })}</div></div>` +
      `<p class="wb-cap rv-caveat">${esc(CAVEATS[record.basis] ?? CAVEAT)}</p>`
    // Without the structured record (an older review, or none yet), what the agent changed that day is still shown.
    : (isText(record?.text) ? `<p class="day-review-text">${esc(record.text)}</p>` : "") +
      (list(changes).length ? changesHtml(changes, model, { armed: undoArmed, undoing }) : "");
  const opened = new Set(open);
  const snap = day.board?.snapshot;
  // Before the first look of the board, the auction is all there is of the day: it stays open.
  const auctionOpen = day.auction && !snap ? auctionHtml(day.auction) : "";
  const cycle = snap
    ? cycleHtml(snap, null, day.board.judged ?? null, { fold: true, open: opened.has("why") })
    : `<p class="wb-empty">${!day.isToday ? "这一天没有看盘记录。" : day.auction ? "10:00 起到点看盘面。" : "今天还没看过市场。9:25 看竞价，10:00 起到点看。"}</p>`;
  const items = list(day.items);
  const folds = (snap ? fold("figures", "盘面细节", observedHtml(snap, { tiles: false }), opened) : "") +
    (items.length ? fold("looks", `竞价和看盘记录（${items.length} 次）`, (day.auction && snap ? auctionHtml(day.auction) : "") + lookListHtml(day, { planned: false }), opened) : "") +
    (structured && isText(record.text) ? fold("text", "复盘原文", `<p class="day-review-text">${esc(record.text)}</p>`, opened) : "");
  return strip + stale + heroHtml(day, shown) + middle + `<div class="rv-rest">${auctionOpen}${cycle}${folds}</div>`;
}

/**
 * The state behind the 复盘 tab. setActive(true) reads the days, then the
 * shown day's looks and review (today's again every 20 s, a past day's once)
 * with the theme list as it is now; a click on a day reads that day. A
 * theme's 删 asks once more, then deletes it with the session token
 * (`getToken`), says so through `toast` and tells `onThemesChanged`.
 * `timers` is { setTimeout, clearTimeout }.
 */
export function createReviewPage({ onChange, timers = globalThis, getToken, toast = () => {}, onThemesChanged = () => {} }) {
  // `open`: the folds the user opened, kept open when the page is drawn again (today's every 20 s).
  // `themeIds`: the ids on the list now, null until read; `armed`/`deleting`: a theme's 删 in progress.
  const state = { active: false, today: null, days: [], selected: null, day: null, review: null, failed: false, reviewFailed: false, open: new Set(), themeIds: null, armed: null, deleting: null, undoArmed: null, undoing: null };
  let timer, readId = 0;
  const shownDate = () => state.selected ?? state.days[0] ?? null;

  // The days to pick and today's date; false when they could not be read.
  async function readDays() {
    try {
      const data = await readJson("/api/mode/days");
      if (!Array.isArray(data?.days)) return false;
      state.days = data.days.filter((date) => typeof date === "string");
      state.today = typeof data.today === "string" ? data.today : null;
      return true;
    } catch {
      return false;
    }
  }
  // On screen: the days (until they are read), then the shown day; a failure is tried again in 15 s.
  async function readAll() {
    timers.clearTimeout(timer);
    if (!state.active) return;
    const id = readId;
    // Read again at every visit (a new day may have begun); without any days yet a failure waits.
    if (!(await readDays()) && !state.days.length) {
      if (!state.active || id !== readId) return;
      state.failed = true;
      onChange();
      timer = timers.setTimeout(readAll, RETRY_MS);
      return;
    }
    if (state.active && id === readId) readDay();
  }
  async function readDay() {
    timers.clearTimeout(timer);
    const date = shownDate();
    if (!state.active || !date) return;
    const id = ++readId;
    try {
      const [day, review, themes] = await Promise.all([
        readJson(`/api/mode/looks/${encodeURIComponent(date)}`),
        readJson(`/api/review/${encodeURIComponent(date)}`).catch(() => undefined),
        readJson("/api/themes").catch(() => undefined),
      ]);
      if (id !== readId) return;
      // A list that could not be read keeps the last one read.
      if (themes !== undefined)
        state.themeIds = Array.isArray(themes?.themes) ? themes.themes.map((theme) => theme?.id).filter(isText) : null;
      if (day?.date === date) {
        state.day = day;
        // A review that could not be read keeps the last one of the same day, and says so.
        if (review === undefined) state.reviewFailed = true;
        else {
          state.review = review?.date === date ? review : null;
          state.reviewFailed = false;
        }
        state.failed = false;
      }
    } catch {
      if (id !== readId) return;
      state.failed = true; // what was shown stays
    }
    if (!state.active) return;
    onChange();
    if (state.failed) timer = timers.setTimeout(readDay, RETRY_MS);
    else if (state.day?.isToday) timer = timers.setTimeout(readDay, TODAY_MS);
  }

  // The first click on a theme's 删 only asks; the next single click deletes:
  // the second click of a double-click is not a confirmation. A theme already
  // gone counts as deleted. While a delete is out, its 删 does nothing.
  async function removeTheme(themeId, again) {
    if (!isText(themeId) || state.deleting) return;
    if (state.armed !== themeId) {
      state.armed = themeId;
      onChange();
      return;
    }
    if (again) return;
    state.armed = null;
    state.deleting = themeId;
    onChange();
    let result = null;
    try {
      result = await writeJson("DELETE", `/api/themes/${encodeURIComponent(themeId)}`, undefined, { getToken });
    } catch {
      // No answer, or a token that could not be read.
    }
    state.deleting = null;
    if (result && (result.ok || result.status === 404)) {
      if (state.themeIds) state.themeIds = state.themeIds.filter((id) => id !== themeId);
      toast(DELETED);
      onThemesChanged();
    } else toast(result ? result.message ?? NOT_DELETED : DELETE_NO_ANSWER);
    onChange();
  }

  // 撤回 works like 删: the first click asks, the next single click sends the
  // change's id; while one is out, 撤回 does nothing. A refusal is said in the server's words.
  async function undoChange(id, again) {
    if (!isText(id) || state.undoing) return;
    if (state.undoArmed !== id) {
      state.undoArmed = id;
      onChange();
      return;
    }
    if (again) return;
    state.undoArmed = null;
    state.undoing = id;
    onChange();
    let result = null;
    try {
      result = await writeJson("POST", "/api/lines/undo", { id }, { getToken });
    } catch {
      // No answer, or a token that could not be read.
    }
    state.undoing = null;
    if (result?.ok) {
      toast(UNDONE);
      onChange();
      onThemesChanged();
      readDay();
      return;
    }
    toast(result ? result.message ?? NOT_UNDONE : UNDO_NO_ANSWER);
    onChange();
  }

  document.addEventListener("click", (event) => {
    if (!state.active) return;
    const el = event.target?.closest?.("[data-review]");
    if (el?.dataset.review === "delete-theme") {
      removeTheme(el.dataset.themeId, event.detail > 1);
      return;
    }
    if (el?.dataset.review === "undo-change") {
      undoChange(el.dataset.changeId, event.detail > 1);
      return;
    }
    // Any other click puts an armed 删 or 撤回 back.
    if (state.armed || state.undoArmed) {
      state.armed = null;
      state.undoArmed = null;
      onChange();
    }
    if (el?.dataset.review !== "day") return;
    const date = el.dataset.day;
    if (!date || date === shownDate()) return;
    state.selected = date;
    state.day = null;
    state.review = null;
    state.failed = false;
    state.reviewFailed = false;
    onChange();
    readDay();
  });

  // <details> toggles do not bubble, so this listens while capturing; only this page's folds count.
  document.addEventListener("toggle", (event) => {
    const el = event.target;
    if (!el?.matches?.("[data-fold]") || !el.closest?.(".rv-rest")) return;
    if (el.open) state.open.add(el.dataset.fold);
    else state.open.delete(el.dataset.fold);
  }, true);

  return {
    render: () => reviewPageHtml({ ...state, open: [...state.open], changes: state.review?.changes, model: state.review?.model }),
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      timers.clearTimeout(timer);
      readId++;
      if (active) readAll();
    },
  };
}
