// The 复盘 tab: what happened, day by day. For the day picked (today first,
// then every day with looks): how the market's mode went through the day, the
// closing review (自动复盘), the auction, the market's figures and their
// reading from the day's latest look, and every look the workbench took. It
// only reads: GET /api/mode/days, /api/mode/looks/:date and /api/review/:date.
// The mode tab looks forward; everything that looks back is here.
import { auctionHtml, cycleHtml, lookListHtml, observedHtml } from "./cycle-view.js";
import { modeName } from "./mode-words.js";
import { esc, readJson } from "./page-io.js";

// Today's looks and review are read again every 20 s while the tab is on screen.
const TODAY_MS = 20000;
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

// How the market's mode went through the day: where it opened, each key look's judgment.
function trailHtml(day) {
  const name = (judged) => judged.stage ?? modeName(judged.mode);
  const steps = [];
  if (day.opening) steps.push(`开盘沿用 ${monthDay(day.opening.date)} ${day.opening.keyTime === "15:00" ? "收盘" : clockOf(day.opening.at)} ${name(day.opening)}`);
  for (const item of day.items ?? [])
    if (item.trigger === "key" && item.kind === "board" && item.complete && item.mode)
      steps.push(`${item.keyTime === "15:00" ? "15:00 收盘" : item.keyTime} ${name(item)}`);
  const line = steps.length ? `模式：${steps.join(" → ")}` : "这一天没有判定过的模式。";
  return `<p class="review-trail">${esc(line)}</p>`;
}

// The closing review of the day (自动复盘), or today's latest look at the pool until the close's.
function closingReviewHtml(day, review) {
  const head = "<h2>收盘复盘</h2>";
  const saved = review?.review, live = review?.live;
  if (saved && isText(saved.headline))
    return `<section class="review-day">${head}<p><b>${esc(saved.headline)}</b></p>${isText(saved.text) ? `<p class="day-review-text">${esc(saved.text)}</p>` : ""}</section>`;
  if (live && isText(live.headline))
    return `<section class="review-day">${head}<p><b>${esc(`盘中 ${clockOf(live.at)} ${live.headline}`)}</b></p>${isText(live.text) ? `<p class="day-review-text">${esc(live.text)}</p>` : ""}</section>`;
  return `<section class="review-day">${head}<p class="wb-empty">${day.isToday ? "今天的收盘复盘收盘以后才有。" : "这一天没有收盘复盘。"}</p></section>`;
}

/**
 * The 复盘 page. `days` and `selected` pick the day; `today` labels today's
 * button; `day` is the day's looks (GET /api/mode/looks/:date), `review` its
 * review (GET /api/review/:date).
 */
export function reviewPageHtml({ days = [], selected = null, today = null, day = null, review = null, failed = false } = {}) {
  const strip = dayStripHtml(days, selected ?? days[0] ?? null, today);
  if (!day) return `${strip}<p class="wb-empty">${failed ? "复盘这次没读到，稍后再试。" : "正在读取复盘。"}</p>`;
  const stale = failed ? '<p class="wb-warn"><span>复盘这次没读到，下面是上一次读到的。</span></p>' : "";
  const title = `<h1 class="review-title">${esc(`${day.isToday ? "今天 " : ""}${monthDay(day.date)} 复盘`)}</h1>`;
  const auction = day.auction ? auctionHtml(day.auction) : "";
  const figures = day.board?.snapshot
    ? `<div class="wb-two cyc-two">${observedHtml(day.board.snapshot)}${cycleHtml(day.board.snapshot, null)}</div>`
    : `<p class="wb-empty">${day.isToday ? "今天还没看过市场。9:25 看竞价，10:00 起到点看。" : "这一天没有看盘记录。"}</p>`;
  return strip + stale + title + trailHtml(day) + closingReviewHtml(day, review) + auction + figures + lookListHtml(day, { planned: false });
}

/**
 * The state behind the 复盘 tab. setActive(true) reads the days, then the
 * shown day's looks and review (today's again every 20 s, a past day's once);
 * a click on a day reads that day. `timers` is { setTimeout, clearTimeout }.
 */
export function createReviewPage({ onChange, timers = globalThis }) {
  const state = { active: false, days: [], selected: null, day: null, review: null, failed: false };
  let timer, readId = 0;
  const shownDate = () => state.selected ?? state.days[0] ?? null;

  async function readDays() {
    try {
      const data = await readJson("/api/mode/days");
      if (Array.isArray(data?.days)) state.days = data.days.filter((date) => typeof date === "string");
    } catch { /* the strip waits for the next visit */ }
  }
  async function readDay() {
    timers.clearTimeout(timer);
    const date = shownDate();
    if (!state.active || !date) return;
    const id = ++readId;
    try {
      const [day, review] = await Promise.all([
        readJson(`/api/mode/looks/${encodeURIComponent(date)}`),
        readJson(`/api/review/${encodeURIComponent(date)}`).catch(() => null),
      ]);
      if (id !== readId) return;
      if (day?.date === date) {
        state.day = day;
        state.review = review?.date === date ? review : null;
        state.failed = false;
      }
    } catch {
      if (id !== readId) return;
      state.failed = true; // what was shown stays
    }
    if (!state.active) return;
    onChange();
    if (state.day?.isToday) timer = timers.setTimeout(readDay, TODAY_MS);
  }

  document.addEventListener("click", (event) => {
    const el = event.target?.closest?.("[data-review]");
    if (!el || !state.active || el.dataset.review !== "day") return;
    const date = el.dataset.day;
    if (!date || date === shownDate()) return;
    state.selected = date;
    state.day = null;
    state.review = null;
    onChange();
    readDay();
  });

  return {
    render: () => reviewPageHtml({ ...state, today: state.days[0] ?? null }),
    setActive(active) {
      if (state.active === active) return;
      state.active = active;
      timers.clearTimeout(timer);
      readId++;
      if (active) readDays().then(readDay);
    },
  };
}
