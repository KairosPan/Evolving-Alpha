// Carrying out the plan (design §7.2, §7.3, §7.11; plan rules 14–22): the
// executor sits on the paper account's hooks. Each good look it walks the buys
// of the version in force, moves each entry's state (waitingAuction, waiting,
// paused, placed, void, done — a record in the plans' ledger only when it
// changes), and hands in the buys whose way of buying fires in this look. The
// account runs the gates and places; `placed` hears how each went.
// `planCancel` gives the reason to take one of the plan's buys out of the
// market — asked every good look, so it only reads and never records.
//
// What is read when (preflight S6):
//   排板    handed in at the first good look 09:15:00–09:19:44; its conditions
//           are read once, at 09:19:45 (entryHolds): all of 还要满足 true and
//           none of 作废 anything but false, else it is cancelled.
//   竞价买  09:20:00–09:24:50, every look: its own range (ownConditions),
//           require and voidIf, all auction conditions (S8).
//   开盘买、打板、低吸  their auction conditions only in the 09:25:30 review;
//           in continuous trading only the three continuous ones.
// Outside 09:19:45 and the review a condition that cannot be told (its stock
// not current in this look) holds nothing back and voids nothing: "还要满足"
// counts as not met, "作废" as not met. At 09:19:45 and in the review it counts
// against the entry (plan rule 14).
//
// The 09:25:30 review (plan rule 19, preflight S6, S13): at the first good look
// from 09:25:30 each 开盘买/打板/低吸 waiting for it reads its auction
// conditions once against the open; a passing 开盘买 is handed in in the same
// look (held, out at 09:30:00). Up only after 09:30: 开盘买 is void, the
// others are reviewed from the open (auction amounts only from a 09:25–09:30
// book). A version taking over later reviews its new entries at its next look
// (preflight S5). The day counts as reviewed once a good look in
// 09:25:30–09:29:59 was worked, with or without entries (a review record
// with entryId null when there was nothing to review); with nothing to watch,
// the account's empty look in that time counts.
//
// A new version takes over (plan rules 20–21) at its first look at or after
// its effectiveAt; adopt() does it at once when that time has come and the
// account has been seen. Every step of it is idempotent, so doing it again
// after a restart changes nothing.
//
// An order belongs to the entry the ledger says (placed, or adopted by a later
// version), else to the entry its origin names. How many times an entry went
// in is counted from its orders and why each was cancelled (only 还要满足
// cancels count, plan rule 17), never kept apart. A fill stops new placement;
// the unfilled rest of a buy still pauses with the mode and goes when the
// entry is voided (design §7.2).

import { AUCTION_CONDITIONS, CONTINUOUS_CONDITIONS, planIdOf, toIntent, ownConditions } from "./plan-contract.mjs";
import { inForce } from "./plan-ledger.mjs";
import { holds, isEmptyBook, limitsOf, readAuction, readContinuous, readOpen } from "./paper-book.mjs";
import { liveOn } from "./paper-ledger.mjs";
import { buyOrder } from "./paper-match.mjs";
import { refused } from "./paper-owner.mjs";
import { conditionText } from "./paper-view.mjs";
import { beijing, rulesOn } from "./exchange-rules.mjs";

export const MAX_TRIES = 3;
// The why of a hold's entry record once its exits are registered: the hold goes on, it is not over.
export const EXITS_REGISTERED = "卖法登记好了";

const FINAL = new Set(["void", "done"]);
const AUCTION_PHASES = new Set(["open-auction", "open-auction-locked"]);
const AFTER_OPEN = new Set(["no-orders", "continuous", "lunch", "close-auction", "after"]);
const IS_AUCTION = new Set(AUCTION_CONDITIONS);
const IS_CONTINUOUS = new Set(CONTINUOUS_CONDITIONS);
const REVIEWED_WAYS = new Set(["开盘买", "打板", "低吸"]);
const AMOUNTS = new Set(["auctionAmount", "auctionSeal"]);

const BOARD_FROM = "09:15:00";
const BOARD_DECIDE = "09:19:45";
const BID_FROM = "09:20:00";
const BID_TO = "09:24:50";
const REVIEW_FROM = "09:25:30";
const CLOSE_FROM = "14:57:00";
const WINDOW_FROM = "09:30:00";
const REQUIRE_GONE = "还要满足的条件不再成立";
const NEW_VERSION = "换了新一版";
const OWNER_VOIDED = "所有者今天作废过这只";
const LEDGER_GONE = "预案账本读不出来，预案的买单先撤";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_ID = /^v([1-9]\d*)-([bhs])([1-9]\d*)$/;
// An owner's opId here leaves room for ":" + an order id within paper-owner's 80 (preflight S16).
const OWNER_OP = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/;

// Whether a version took effect before the target day's 09:30:00 (an instant: a close
// round's version is in force from the evening before).
export const effectiveBeforeOpen = (record) => Date.parse(record.effectiveAt) < Date.parse(`${record.date}T09:30:00+08:00`);
const isoOf = (at) => {
  const { date, clock } = beijing(at);
  return `${date}T${clock}+08:00`;
};
const dateOfPlan = (planId) => {
  const m = /^p-(\d{4})(\d{2})(\d{2})$/.exec(planId ?? "");
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};
const entryIdOf = (version, buy) => `v${version}-${buy.id}`;
const versionOfEntry = (entryId) => Number(ENTRY_ID.exec(entryId ?? "")?.[1] ?? NaN);
// The entry an origin "buy.p-YYYYMMDD.v<n>-b<k>" names; null for another origin.
const entryOfOrigin = (origin) => /^buy\.p-\d{8}\.(v\d+-b\d+)$/.exec(origin ?? "")?.[1] ?? null;
const conflict = (opId) =>
  Object.assign(new Error(`操作编号 ${opId} 已经用在另一个操作上了，换一个编号`), { httpStatus: 409, code: "OPERATION_CONFLICT" });

// The auction conditions the 09:25:30 review decides: 开盘买 always reads its open.
const needsReview = (buy) =>
  REVIEWED_WAYS.has(buy.method) &&
  (buy.method === "开盘买" || [...buy.require, ...buy.voidIf].some((condition) => IS_AUCTION.has(condition.kind)));

/**
 * @param {object} options
 *   book: the plans' ledger (createPlanBook), started here at first use when it is not;
 *   account: () => the paper account (registerSellRules, recall, cancelOrder), called only once it exists;
 *   now: the clock; log(message). (calendar, in the plan's signature, is not needed.)
 */
export function createPlanExecutor({ book, account = () => null, now = () => new Date(), log = () => {} } = {}) {
  let opened = false;
  let lookAt = null; // the time of the look being worked, for the records placed() writes in it
  let lastFold = null; // the account's fold as the hooks last showed it (folded in place as records come)
  // In memory only: the day a look was seen in 09:15:00–09:19:44, the cancel
  // reasons already read from the account (a cancel's why never changes), and
  // the versions taken over with the account in view ("date:v<n>") and those
  // whose opening-auction orders were followed from 09:30.
  const boardLooks = new Set();
  const cancelWhys = new Map();
  const switched = new Set();
  const opened930 = new Set(); // versions in force from before 09:30 whose auction orders were followed at 09:30

  // The ledger, started once; null when it cannot be read (nothing is placed from it).
  function ledger() {
    if (!opened) {
      try {
        book.readable();
      } catch {
        book.start();
      }
      opened = true;
    }
    if (book.readable()) return book;
    return null;
  }

  // An entry record, only when its state or why changes (or an order comes with it).
  function move(date, entryId, state, why, at, { orderId = null } = {}) {
    const day = book.day(date);
    const entry = day.entries.get(entryId);
    if (entry && FINAL.has(entry.state)) return false;
    if (entry && entry.state === state && (entry.why ?? null) === (why ?? null) && !orderId) return false;
    const seq = (entry?.seq ?? 0) + 1;
    return book.append({
      v: 1, kind: "entry", id: `${date}:${entryId}:${seq}`, at: isoOf(at), date, entryId, state, why: why ?? null,
      ...(orderId ? { orderId } : {}),
    });
  }

  // What a condition comes to in this look; null when its stock is not current.
  function tell(condition, own, ctx) {
    const symbol = condition.symbol ?? own;
    const quote = ctx.bookOf(symbol);
    if (!quote) return null;
    try {
      return holds(condition, {
        phase: ctx.phase, book: quote,
        auction: AUCTION_PHASES.has(ctx.phase) ? readAuction(quote) : null,
        open: AFTER_OPEN.has(ctx.phase) ? ctx.openOf(symbol) : null,
        state: ctx.state(symbol),
      });
    } catch (e) {
      log(`plan executor: a condition on ${symbol} could not be read: ${e?.message ?? e}`);
      return null;
    }
  }

  // An auction condition read against today's open, as the review reads it
  // (phase no-orders). The auction's amount and seal only from an open seen in
  // 09:25–09:30: a later book's volume is the day's, not the auction's (S6).
  function tellAtOpen(condition, own, ctx) {
    const symbol = condition.symbol ?? own;
    const quote = ctx.bookOf(symbol);
    const open = ctx.openOf(symbol);
    if (!quote || !open) return null;
    if (AMOUNTS.has(condition.kind) && open.fromAuction !== true) return null;
    try {
      return holds(condition, { phase: "no-orders", book: quote, auction: null, open, state: null });
    } catch (e) {
      log(`plan executor: a condition on ${symbol} could not be read at the open: ${e?.message ?? e}`);
      return null;
    }
  }

  // The conditions of a buy read in this look, by its way of buying (S6):
  // 竞价买's auction ones only 09:20:00–09:24:50.
  function readNow(buy, list, ctx) {
    if (buy.method === "竞价买") return ctx.clock >= BID_FROM && ctx.clock <= BID_TO ? list : [];
    if (buy.method === "打板" || buy.method === "低吸") return list.filter((c) => IS_CONTINUOUS.has(c.kind));
    return [];
  }

  const allTrue = (conditions, buy, ctx) => conditions.every((c) => tell(c, buy.symbol, ctx) === true);
  const anyFalse = (conditions, buy, ctx) => conditions.some((c) => tell(c, buy.symbol, ctx) === false);
  const firstTrue = (conditions, buy, ctx) => conditions.find((c) => tell(c, buy.symbol, ctx) === true) ?? null;
  // A stock's name for the page: the plan's, else this look's quote.
  const nameOf = (plan, ctx) => (symbol) =>
    [...(plan.buys ?? []), ...(plan.holds ?? [])].find((x) => x.symbol === symbol)?.name ?? ctx?.bookOf?.(symbol)?.name ?? null;

  // Why a list of conditions read once (09:19:45, the review) does not let the
  // entry go on, or null when it does: every one of `must` true, every one of
  // `mustNot` false; one that cannot be told counts against it (plan rule 14).
  function blocked(must, mustNot, read, plan, ctx, {
    missed = (text) => `竞价复核没过：${text}`, unseen = (text) => `看不清：${text}，按作废算`, own = () => null,
  } = {}) {
    const text = (condition) => conditionText(condition, nameOf(plan, ctx));
    for (const condition of must) {
      const r = read(condition);
      if (r === null) return unseen(text(condition));
      if (r !== true) return own(condition) ?? missed(text(condition));
    }
    for (const condition of mustNot) {
      const r = read(condition);
      if (r === null) return unseen(text(condition));
      if (r !== false) return `作废条件成立：${text(condition)}`;
    }
    return null;
  }

  // The window in which the way of buying looks for its moment.
  function windowOf(intent) {
    const p = intent.params;
    switch (intent.method) {
      case "排板": return [BOARD_FROM, BOARD_DECIDE];
      case "竞价买": return [BID_FROM, "09:24:51"];
      case "开盘买": return [REVIEW_FROM, WINDOW_FROM];
      case "打板": return [p.windowStart ?? WINDOW_FROM, p.windowEnd];
      case "低吸": return [p.windowStart, p.windowEnd];
      default: return null;
    }
  }

  // The plan's buys of `date` in the account's fold, each with the entry it belongs to.
  function planOrders(fold, day, date) {
    const out = [];
    for (const order of fold?.orders?.values() ?? []) {
      const r = order.record;
      if (r.side !== "buy" || r.by !== "plan" || r.date !== date) continue;
      const entryId = day.owners.get(r.id) ?? entryOfOrigin(r.origin);
      if (entryId) out.push({ order, entryId });
    }
    return out;
  }

  // An entry's orders today, from the account's fold.
  const ordersOf = (fold, day, entryId, date) =>
    planOrders(fold, day, date).filter((x) => x.entryId === entryId).map((x) => x.order);

  // The checked buy an entry id stands for, from its own version; null when none.
  function buyOfEntry(day, entryId) {
    const version = day.versions[versionOfEntry(entryId) - 1];
    const buy = version?.plan.buys?.find((b) => entryIdOf(version.version, b) === entryId) ?? null;
    return buy ? { version, buy } : null;
  }

  // Whether the way of buying fires in this look (the entry waiting, in its window).
  function fires(buy, intent, ctx, at, entryId) {
    const { phase } = ctx;
    const own = buy.symbol;
    const current = ctx.bookOf(own) && ctx.fresh(own);
    switch (buy.method) {
      case "排板":
        return phase === "open-auction" && current;
      case "竞价买":
        return AUCTION_PHASES.has(phase) && current && allTrue(readNow(buy, [...ownConditions(buy), ...buy.require], ctx), buy, ctx);
      case "开盘买":
        // Reviewed in this look or earlier; handed in held, out at 09:30:00. The
        // open does not move 09:25–09:30: the stock's quote in this look is
        // current when it is the open, moved or not (one from before 09:25 is not).
        return phase === "no-orders" && Boolean(ctx.bookOf(own)) && Boolean(ctx.openCurrent?.(own));
      case "打板": {
        if (phase !== "continuous" || !current) return false;
        const quote = ctx.bookOf(own);
        const c = readContinuous(quote);
        // "卖一在涨停价或已经封住" (design §7.3): a last trade at the limit alone is not it.
        if (!c || !(c.sealed || (c.ask1 !== null && c.ask1.price === limitsOf(quote).up))) return false;
        if (!allTrue(readNow(buy, buy.require, ctx), buy, ctx)) return false;
        if (intent.params.firstSealOnly) {
          // The pool's count when it has one: a break in a gap is not in the day state.
          const breaks = Math.max(ctx.state(own)?.breaks ?? 0, ctx.brokenCount?.(own) ?? 0);
          if (breaks > 0) return void move(ctx.date, entryId, "void", "今天炸过板", at);
          if (!ctx.breakKnown(own)) {
            // Unknown only because sight was lost (a gap, a lag): the pool's answer is awaited a while first.
            if (ctx.breakWait?.(own) === "wait") return false;
            return void move(ctx.date, entryId, "void", "看不清今天炸没炸过，按炸过算", at);
          }
        }
        const minSealWan = intent.params.minSealWan;
        if (c.sealed && Number.isFinite(minSealWan) && minSealWan > 0) {
          if (!(c.sealQty * limitsOf(quote).up >= minSealWan * 1_000_000)) return false;
        }
        return true;
      }
      case "低吸":
        return phase === "continuous" && current && !isEmptyBook(ctx.bookOf(own)) && allTrue(readNow(buy, buy.require, ctx), buy, ctx);
      default:
        return false;
    }
  }

  // One buy of the version in force, one look: its state moved, and its intent when it fires.
  function step(ctx, day, version, buy, at) {
    const { date, clock } = ctx;
    const entryId = entryIdOf(version.version, buy);
    const entry = day.entries.get(entryId);
    if (!entry || entry.state === null || FINAL.has(entry.state)) return null;
    const intent = toIntent(version.plan, buy, { date, version: version.version, entryId });
    const orders = ordersOf(ctx.account, day, entryId, date);
    const stageOk = Boolean(ctx.stage) && buy.modes.includes(ctx.stage);
    const pausedWhy = ctx.stage ? `这条暂停（现在是${ctx.stage}）` : "这条暂停（模式读不出来）";

    // A buy in the market (partly filled too: the rest is a resting buy, design
    // §7.2) pauses with the mode and is voided by its 作废; planCancel takes it out.
    const live = orders.filter((order) => liveOn(order, date));
    const filled = orders.some((order) => order.filled > 0);
    if (live.length > 0 || filled) {
      // Bought with nothing left in the market: placed, whatever the mode (a mode change has nothing to pause).
      if (live.length === 0) {
        move(date, entryId, "placed", null, at);
        return null; // bought: nothing new is placed
      }
      move(date, entryId, stageOk ? "placed" : "paused", stageOk ? null : pausedWhy, at);
      const hit = firstTrue(readNow(buy, buy.voidIf, ctx), buy, ctx);
      if (hit) move(date, entryId, "void", `作废条件成立：${conditionText(hit, nameOf(version.plan, ctx))}`, at);
      return null;
    }

    const window = windowOf(intent);
    if (orders.length > 0) {
      const last = orders[orders.length - 1];
      if (last.cancelRequested) return void move(date, entryId, "done", "所有者撤了这张单", at);
      // Only the cancels for 还要满足 count as tries (plan rule 17), not a pause's, a lock's or 停手's.
      const tries = orders.filter((order) => cancelWhyOf(order) === REQUIRE_GONE).length;
      if (tries >= MAX_TRIES) return void move(date, entryId, "void", `下了 ${MAX_TRIES} 次都撤了`, at);
      if (!window || clock >= window[1]) return void move(date, entryId, "done", "下的单没成交，时间过了", at);
      // A paused entry whose order was taken out comes back below, when its mode does.
      if (entry.state === "placed") {
        move(date, entryId, "waiting", cancelWhyOf(last) === REQUIRE_GONE ? REQUIRE_GONE : "上一张单撤了，接着等条件", at);
      }
    }
    // Checked at placement too, not only when a later version is validated (plan rule 22).
    if (day.voidedSymbols.has(buy.symbol)) return void move(date, entryId, "void", OWNER_VOIDED, at);
    if (clock >= CLOSE_FROM) return void move(date, entryId, "done", "到收盘条件没到", at);
    if (buy.method === "排板" && clock >= BOARD_DECIDE) {
      const why = boardLooks.has(date) ? "09:19:45 前没下成" : "服务没在 09:19:45 前起来";
      return void move(date, entryId, "void", why, at);
    }
    if (buy.method === "竞价买" && clock > BID_TO) return void move(date, entryId, "void", "竞价条件没成立", at);
    if (buy.method === "开盘买" && clock >= WINDOW_FROM) return void move(date, entryId, "done", "开盘买 09:30 前没下成", at);
    if (!stageOk) return void move(date, entryId, "paused", pausedWhy, at);
    if (entry.state === "paused") {
      const back = needsReview(buy) && !day.reviews.has(entryId) ? "waitingAuction" : "waiting";
      move(date, entryId, back, null, at);
    }
    const hit = firstTrue(readNow(buy, buy.voidIf, ctx), buy, ctx);
    if (hit) return void move(date, entryId, "void", `作废条件成立：${conditionText(hit, nameOf(version.plan, ctx))}`, at);
    if (book.day(date).entries.get(entryId).state !== "waiting" || !window) return null; // waitingAuction: the review decides
    if (clock < window[0] || clock >= window[1]) return null;
    return fires(buy, intent, ctx, at, entryId) ? intent : null;
  }

  // The 09:25:30 review of the version in force (see the head of the file).
  function review(ctx, version, at) {
    const { date, clock } = ctx;
    if (clock < REVIEW_FROM || !AFTER_OPEN.has(ctx.phase)) return;
    for (const buy of version?.plan.buys ?? []) {
      if (!needsReview(buy)) continue;
      const entryId = entryIdOf(version.version, buy);
      const day = book.day(date);
      const entry = day.entries.get(entryId);
      if (!entry || (entry.state !== "waitingAuction" && entry.state !== "paused") || day.reviews.has(entryId)) continue;
      let why;
      // Past 09:30: the service was down, or this version came too late to be reviewed before the open.
      if (buy.method === "开盘买" && clock >= WINDOW_FROM) why = reviewedOn(day) ? "这一版 09:30 前没来得及复核" : "服务 09:30 以后才起来";
      else {
        const read = (condition) => tellAtOpen(condition, buy.symbol, ctx);
        const own = ownConditions(buy);
        const range = own[0] ?? null;
        why = blocked(
          [...own, ...buy.require.filter((c) => IS_AUCTION.has(c.kind))],
          buy.voidIf.filter((c) => IS_AUCTION.has(c.kind)),
          read, version.plan, ctx,
          { own: (condition) => (condition === range ? "开盘涨幅不在区间里" : null) },
        );
      }
      book.append({ v: 1, kind: "review", id: `${date}:review:${entryId}`, at: isoOf(at), date, entryId, holds: why === null, why });
      if (why !== null) move(date, entryId, "void", why, at);
      else if (entry.state === "waitingAuction") move(date, entryId, "waiting", null, at);
    }
    // The day's review done, nothing (more) to review in it (S13).
    if (clock < WINDOW_FROM && book.day(date).reviewedAt === null) {
      book.append({ v: 1, kind: "review", id: `${date}:review`, at: isoOf(at), date, entryId: null, holds: true, why: "没有要复核的条目" });
    }
  }

  // The price a buy of `version` would give the order's own book: the same
  // price is what lets the order go on under the new entry (plan rule 20).
  function priceFor(record, buy, look) {
    try {
      const intent = toIntent(record.plan, buy, { date: record.date, version: record.version, entryId: entryIdOf(record.version, buy) });
      return buyOrder(intent, { book: look, rules: rulesOn(record.date), auction: readAuction(look), open: readOpen(look) })?.priceCents ?? null;
    } catch {
      return null;
    }
  }

  // The live buys of earlier versions' entries, followed under version
  // `record` (plan rule 20): one that matches a new buy of the same stock, way
  // of buying and price goes on under it (adopt, its exits registered under
  // the order's own origin, S15); else a held one is recalled and any other
  // dropped (planCancel takes it out when it can). A buy in the opening auction
  // counts as 打板. `auction`: "stay" leaves the auction's orders alone, "only"
  // follows nothing else. → the entries whose orders were followed.
  function follow(record, at, fold, out, { auction }) {
    const { date, version: v, plan } = record;
    const planId = planIdOf(date);
    const day = () => book.day(date);
    const followed = new Set();
    const taken = new Set();
    for (const { order, entryId } of planOrders(fold, day(), date)) {
      const r = order.record;
      if (!liveOn(order, date) || versionOfEntry(entryId) >= v || day().drops.has(r.id)) continue;
      if (auction === "stay" ? r.venue === "auction" : auction === "only" && r.venue !== "auction") continue;
      followed.add(entryId);
      const way = r.venue === "auction" ? "打板" : r.how;
      const match = (plan.buys ?? []).find((buy) => {
        const id = entryIdOf(v, buy);
        const entry = day().entries.get(id);
        // After the open (afterOpen) an entry still waiting for its auction review cannot take a queue over.
        const unreviewed = auction === "only" && entry?.state === "waitingAuction";
        return !taken.has(id) && buy.symbol === r.symbol && buy.method === way && !day().voidedSymbols.has(buy.symbol)
          && !FINAL.has(entry?.state) && !unreviewed && (entry?.orderIds.length ?? 0) === 0 && r.look && priceFor(record, buy, r.look) === r.priceCents;
      });
      if (match) {
        const id = entryIdOf(v, match);
        taken.add(id);
        book.append({ v: 1, kind: "adopt", id: `${date}:adopt:${r.id}:v${v}`, at: isoOf(at), date, orderId: r.id, entryId: id, version: v, origin: r.origin });
        move(date, id, "placed", null, at);
        try {
          account()?.registerSellRules(r.symbol, match.exits, { planId, version: v }, { origin: r.origin });
        } catch (e) {
          log(`plan executor: the exits of ${id} could not be registered: ${e?.message ?? e}`);
        }
        out.kept.push(r.id);
        continue;
      }
      if (order.state === "held") {
        try {
          account().recall(r.id, { why: NEW_VERSION });
          out.recalled.push(r.id);
          continue;
        } catch (e) {
          log(`plan executor: ${r.id} could not be recalled, dropped instead: ${e?.message ?? e}`);
        }
      }
      book.append({ v: 1, kind: "drop", id: `${date}:drop:${r.id}`, at: isoOf(at), date, orderId: r.id, why: NEW_VERSION });
      out.dropped.push(r.id);
    }
    return followed;
  }

  // The earlier versions' buy entries left: void, or done when they bought.
  function endEarlier(record, at, fold, skip) {
    const { date, version: v } = record;
    const day = () => book.day(date);
    for (const [entryId, entry] of day().entries) {
      const parts = ENTRY_ID.exec(entryId);
      if (!parts || parts[2] !== "b" || Number(parts[1]) >= v || entry.state === null || FINAL.has(entry.state) || skip(entryId)) continue;
      if (!fold && entry.orderIds.length > 0) continue; // its orders are seen to at the next look
      const bought = Boolean(fold) && ordersOf(fold, day(), entryId, date).some((order) => order.filled > 0);
      move(date, entryId, bought ? "done" : "void", NEW_VERSION, at);
    }
  }

  // A version taking over (plan rule 20): the earlier versions' orders
  // followed (with the account's fold; without it they wait for a look), the
  // earlier entries left end, the new buys wait, and the holds that say how
  // to sell register it. A version in force before 09:30 leaves the opening
  // auction's orders with their entries (and those entries as they are) until
  // its first look from 09:30 (afterOpen).
  function takeOver(record, at, fold) {
    const out = { kept: [], dropped: [], recalled: [] };
    const { date, version: v, plan } = record;
    const planId = planIdOf(date);
    const day = () => book.day(date);
    const auctionStays = effectiveBeforeOpen(record);
    // Entries owning an opening-auction order (live or not) stay as they are until afterOpen.
    const inAuction = new Set(
      auctionStays && fold ? planOrders(fold, day(), date).filter((x) => x.order.record.venue === "auction").map((x) => x.entryId) : [],
    );
    if (fold) follow(record, at, fold, out, { auction: auctionStays ? "stay" : "all" });
    endEarlier(record, at, fold, (entryId) => inAuction.has(entryId));
    for (const buy of plan.buys ?? []) {
      const entryId = entryIdOf(v, buy);
      if (day().entries.get(entryId)?.state) continue; // taken over before (a restart), or given an order above
      if (day().voidedSymbols.has(buy.symbol)) move(date, entryId, "void", OWNER_VOIDED, at);
      else move(date, entryId, needsReview(buy) ? "waitingAuction" : "waiting", null, at);
    }
    // A hold's exits once: its entry record (done) says they were registered.
    (plan.holds ?? []).forEach((hold, i) => {
      const entryId = `v${v}-h${i + 1}`;
      if (!Array.isArray(hold.exits) || day().entries.get(entryId)?.state) return; // 照旧: what is registered stays
      let why = EXITS_REGISTERED;
      try {
        account()?.registerSellRules(hold.symbol, hold.exits, { planId, version: v });
      } catch (e) {
        log(`plan executor: the exits of ${hold.symbol} could not be registered: ${e?.message ?? e}`);
        why = `卖法登记不上：${e?.message ?? e}`;
      }
      move(date, entryId, "done", why, at);
    });
    return out;
  }

  // The version in force taken over once with the account in view (again after a restart: idempotent).
  function takeOverInForce(version, at, fold) {
    const key = `${version.date}:v${version.version}`;
    if (switched.has(key)) return null;
    const out = takeOver(version, at, fold);
    if (fold) switched.add(key);
    return out;
  }

  // A version in force from before 09:30, at its first look from 09:30: the
  // opening auction's orders still queuing count as 打板 now (design §7.2,
  // plan rule 20) — adopted under its 打板 of the stock, else dropped; their
  // entries end. Once a process; again after a restart it finds nothing new.
  function afterOpen(version, at, fold, clock) {
    const key = `${version.date}:v${version.version}`;
    if (!fold || clock < WINDOW_FROM || !effectiveBeforeOpen(version) || opened930.has(key)) return;
    const followed = follow(version, at, fold, { kept: [], dropped: [], recalled: [] }, { auction: "only" });
    endEarlier(version, at, fold, (entryId) => !followed.has(entryId));
    opened930.add(key);
  }

  function intents(ctx) {
    if (!ledger()) return [];
    lastFold = ctx.account ?? lastFold;
    const at = ctx.look?.at instanceof Date ? ctx.look.at : new Date(ctx.look?.at ?? now());
    lookAt = at;
    if (ctx.clock >= BOARD_FROM && ctx.clock < BOARD_DECIDE) boardLooks.add(ctx.date);
    const version = inForce(book.day(ctx.date), at);
    try {
      if (version) {
        takeOverInForce(version, at, ctx.account);
        afterOpen(version, at, ctx.account, ctx.clock);
      }
      review(ctx, version, at);
    } catch (e) {
      log(`plan executor: ${ctx.date} v${version?.version}: ${e?.message ?? e}`);
    }
    if (!version) return [];
    const out = [];
    for (const buy of version.plan.buys ?? []) {
      try {
        const intent = step(ctx, book.day(ctx.date), version, buy, at);
        if (intent) out.push(intent);
      } catch (e) {
        log(`plan executor: buy ${buy.id} of ${ctx.date} v${version.version}: ${e?.message ?? e}`);
      }
    }
    return out;
  }

  function placed(intent, result) {
    if (!ledger()) return;
    const date = dateOfPlan(intent?.plan?.planId);
    if (!date) return;
    const { entryId, planId, version } = intent.plan;
    const at = lookAt ?? now();
    if (result?.order) {
      move(date, entryId, "placed", null, at, { orderId: result.order.id });
      const found = buyOfEntry(book.day(date), entryId);
      try {
        account()?.registerSellRules(intent.symbol, found.buy.exits, { planId, version }, { origin: intent.origin });
      } catch (e) {
        log(`plan executor: the exits of ${entryId} could not be registered: ${e?.message ?? e}`);
      }
      return;
    }
    const refusal = result?.notPlaced ?? {};
    move(date, entryId, refusal.gate === 4 ? "paused" : "waiting", refusal.why ?? null, at);
  }

  // 排板 at 09:19:45 (plan rule 14): kept only when every 还要满足 is true and
  // every 作废 false in this look; anything else, cannot-tell included, cancels
  // it and the entry is void.
  function entryHolds(ctx) {
    lastFold = ctx.account ?? lastFold;
    if (!ledger()) return false;
    const order = ctx.order;
    if (!order || order.by !== "plan") return true;
    const day = book.day(order.date);
    const entryId = day.owners.get(order.id) ?? order.plan?.entryId ?? entryOfOrigin(order.origin);
    const found = entryId ? buyOfEntry(day, entryId) : null;
    if (!found) return false;
    if (FINAL.has(day.entries.get(entryId)?.state)) return false;
    const { buy, version } = found;
    const why = blocked(buy.require, buy.voidIf, (condition) => tell(condition, buy.symbol, ctx), version.plan, ctx, {
      missed: (text) => `09:19:45 条件不成立：${text}`,
      unseen: (text) => `09:19:45 看不清：${text}，按撤算`,
    });
    if (why === null) return true;
    const at = ctx.look?.at instanceof Date ? ctx.look.at : new Date(ctx.look?.at ?? now());
    move(order.date, entryId, "void", why.startsWith("09:19:45") ? why : `09:19:45 ${why}`, at);
    return false;
  }

  function planCancel(order, ctx) {
    lastFold = ctx.account ?? lastFold;
    if (order?.side !== "buy") return null;
    // Fail closed: a plan's buy is not left resting on a ledger nobody can read.
    if (!ledger()) return order.by === "plan" ? LEDGER_GONE : null;
    const date = order.date;
    const day = book.day(date);
    if (day.drops.has(order.id)) return day.drops.get(order.id) ?? NEW_VERSION;
    const entryId = day.owners.get(order.id) ?? order.plan?.entryId;
    const entry = entryId ? day.entries.get(entryId) : null;
    if (!entry) return null;
    if (entry.state === "void") return `这条作废了：${entry.why ?? ""}`;
    if (entry.state === "paused") return ctx.stage ? `这条暂停（现在是${ctx.stage}）` : "这条暂停（模式读不出来）";
    const found = buyOfEntry(day, entryId);
    if (!found || ctx.phase !== "continuous") return null;
    const { buy } = found;
    if (buy.method !== "打板" && buy.method !== "低吸") return null;
    // Only a condition seen false takes it out; one that cannot be told this look leaves it resting (S1, §7.11).
    return anyFalse(readNow(buy, buy.require, ctx), buy, ctx) ? REQUIRE_GONE : null;
  }

  // Why the account cancelled an order (its view of today's orders), read once; null when unknown or not cancelled.
  function cancelWhyOf(order) {
    if (order.state !== "cancelled") return null;
    const id = order.record.id;
    if (cancelWhys.has(id)) return cancelWhys.get(id);
    let why = null;
    try {
      why = account()?.view().orders.find((o) => o.id === id)?.why ?? null;
    } catch (e) {
      log(`plan executor: why ${id} was cancelled could not be read: ${e?.message ?? e}`);
      return null;
    }
    if (why !== null) cancelWhys.set(id, why);
    return why;
  }

  /**
   * A version recorded in the plans' ledger takes over: at once when its
   * effectiveAt has come (a midday version waits for 13:00:00 — the old one
   * rules until then, and the first look from then takes over). Taking over
   * the earlier version's orders needs the account as a look showed it; before
   * any look the entries are set up and the orders wait for the first one.
   * → { kept: [orderId] (gone on under a new entry), dropped: [orderId], recalled: [orderId] }
   */
  function adopt(version) {
    const out = { kept: [], dropped: [], recalled: [] };
    if (!ledger()) return out;
    const date = version?.date;
    const record = book.day(date).versions[(version?.version ?? 0) - 1];
    if (!record) throw new RangeError(`no version ${version?.version} of ${date} in the plans' ledger`);
    const at = now();
    if (inForce(book.day(date), at)?.version !== record.version) return out; // not in force yet (or already followed)
    return takeOverInForce(record, at, lastFold) ?? out;
  }

  // The orders of the owner's voided entries still live today (preflight S16).
  function liveOrdersOf(date, entryIds) {
    const day = book.day(date);
    if (lastFold) {
      return planOrders(lastFold, day, date).filter((x) => entryIds.has(x.entryId) && liveOn(x.order, beijing(now()).date)).map((x) => x.order.record.id);
    }
    // No look yet: every order the ledger knows of those entries; cancelOrder refuses the ones that are not live.
    return [...entryIds].flatMap((entryId) => day.entries.get(entryId)?.orderIds ?? []);
  }

  /**
   * The owner voids one entry of a version (entryId "v<n>-b<k>" / "v<n>-s<k>")
   * or, entryId null, every buy of the version in force (plan rule 22). Its
   * orders in the market are cancelled as the owner's (opId ":" order id); the
   * stocks of the voided buys are off for the rest of the day. A hold cannot be
   * voided (422). A retry with the same opId is a duplicate; the same opId for
   * another void is 409. → { record, duplicate }
   */
  function ownerVoid({ opId, date, entryId = null, why = null } = {}) {
    if (typeof opId !== "string" || !OWNER_OP.test(opId)) throw refused("要带操作编号 opId（字母、数字和 . _ : -，最多 40 个字）");
    if (typeof date !== "string" || !DATE.test(date)) throw refused(`日期不对：${date}`);
    if (why !== null && (typeof why !== "string" || why.length > 200)) throw refused("why 要是 200 字以内的一句话");
    if (!ledger()) throw refused(book.error() ?? "预案账本读不出来");
    const day = book.day(date);
    // A retry is the void on record (its version too, whatever is in force now); another use of its opId is a conflict.
    let prior = null;
    for (const [d, other] of book.all()) {
      const found = other.ownerVoids.find((o) => o.opId === opId);
      if (!found) continue;
      if (d !== date || found.entryId !== entryId) throw conflict(opId);
      prior = found;
    }
    let version;
    if (prior) version = prior.version;
    else if (entryId === null) {
      version = inForce(day, now())?.version ?? null;
      if (version === null) throw refused(`${date} 还没有生效的预案`);
    } else {
      const parts = typeof entryId === "string" ? ENTRY_ID.exec(entryId) : null;
      if (!parts) throw refused(`没有这一条：${entryId}`);
      if (parts[2] === "h") throw refused("持的卖法不能作废：要卖就点'卖掉'");
      version = Number(parts[1]);
      const plan = day.versions[version - 1]?.plan;
      const known = parts[2] === "b"
        ? plan?.buys?.some((buy) => entryIdOf(version, buy) === entryId)
        : Number(parts[3]) <= (plan?.skips?.length ?? 0);
      if (!known) throw refused(`没有这一条：${entryId}`);
    }

    const duplicate = prior !== null;
    let record = duplicate
      ? {
        v: 1, kind: "ownerVoid", id: `owner:${opId}`, at: prior.at, date, opId, entryId: prior.entryId, version: prior.version,
        symbols: [...prior.symbols], why: prior.why,
      }
      : null;
    const plan = day.versions[version - 1].plan;
    const buys = entryId === null ? plan.buys ?? [] : (plan.buys ?? []).filter((buy) => entryIdOf(version, buy) === entryId);
    if (!duplicate) {
      record = {
        v: 1, kind: "ownerVoid", id: `owner:${opId}`, at: isoOf(now()), date, opId, entryId, version,
        symbols: [...new Set(buys.map((buy) => buy.symbol))], why: why ? `所有者作废：${why}` : "所有者作废",
      };
      book.append(record);
    }
    // Cancelled as the owner's, again on a retry (cancelOrder knows its own opIds).
    const entryIds = new Set(buys.map((buy) => entryIdOf(version, buy)));
    for (const orderId of liveOrdersOf(date, entryIds)) {
      try {
        account()?.cancelOrder(orderId, { opId: `${opId}:${orderId}` });
      } catch (e) {
        if (e?.httpStatus !== 422) throw e;
        log(`plan executor: the owner's void did not cancel ${orderId}: ${e.message}`);
      }
    }
    return { record, duplicate };
  }

  // The buys' own stocks first, then the stocks their conditions watch, then the holds.
  function symbols() {
    if (!ledger()) return [];
    const at = now();
    const { date } = beijing(at);
    const day = book.day(date);
    const version = inForce(day, at);
    if (!version) return [];
    const buys = (version.plan.buys ?? []).filter((buy) => !FINAL.has(day.entries.get(entryIdOf(version.version, buy))?.state));
    const out = new Set(buys.map((buy) => buy.symbol));
    for (const buy of buys) {
      for (const condition of [...buy.require, ...buy.voidIf]) if (condition.symbol) out.add(condition.symbol);
    }
    for (const hold of version.plan.holds ?? []) out.add(hold.symbol);
    return [...out];
  }

  // Whether a good look in 09:25:30–09:29:59 was worked that day (S13).
  function reviewedOn(day) {
    const clock = day.reviewedAt === null ? null : beijing(day.reviewedAt).clock;
    return clock !== null && clock >= REVIEW_FROM && clock < WINDOW_FROM;
  }

  // reviewed: a good look in 09:25:30–09:29:59 was worked that day (S13).
  function state(date) {
    if (!ledger()) return { version: null, entries: [], reviews: [], reviewed: false };
    const day = book.day(date);
    const version = inForce(day, now());
    const entries = [];
    const row = (entryId, kind, symbol) => {
      const entry = day.entries.get(entryId);
      entries.push({ entryId, kind, symbol, state: entry?.state ?? null, why: entry?.why ?? null, orderIds: [...(entry?.orderIds ?? [])] });
    };
    if (version) {
      for (const buy of version.plan.buys ?? []) row(entryIdOf(version.version, buy), "buy", buy.symbol);
      (version.plan.holds ?? []).forEach((hold, i) => row(`v${version.version}-h${i + 1}`, "hold", hold.symbol));
      (version.plan.skips ?? []).forEach((skip, i) => row(`v${version.version}-s${i + 1}`, "skip", null));
    }
    const reviews = [...day.reviews].map(([entryId, review]) => ({ entryId, ...review }));
    return { version: version?.version ?? null, entries, reviews, reviewed: reviewedOn(day) };
  }

  return {
    triggers: { symbols, intents, placed },
    entryHolds,
    planCancel,
    adopt,
    ownerVoid,
    state,
  };
}
