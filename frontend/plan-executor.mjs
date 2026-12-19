// Carrying out the plan (design §7.2, §7.3, §7.11; plan rules 14–19): the
// executor sits on the paper account's hooks. Each good look it walks the buys
// of the version in force, moves each entry's state (waiting, paused, placed,
// void, done — a record in the plans' ledger only when it changes), and hands
// in the buys whose way of buying fires in this look. The account runs the
// gates and places; `placed` hears how each went. `planCancel` gives the
// reason to take one of the plan's buys out of the market — asked every good
// look, so it only reads and never records.
//
// What is read when (preflight S6):
//   排板    handed in at the first good look 09:15:00–09:19:44; its conditions
//           are read only at 09:19:45 (entryHolds, Task 8).
//   竞价买  09:20:00–09:24:50, every look: its own range (ownConditions),
//           require and voidIf, all auction conditions (S8).
//   开盘买、打板、低吸  their auction conditions only in the 09:25:30 review
//           (Task 8); in continuous trading only the three continuous ones.
// A condition that cannot be told (its stock not current in this look) holds
// nothing back and voids nothing: "还要满足" counts as not met, "作废" as not met.
//
// How many times an entry went in is counted from the account's orders of its
// origin and why each was cancelled (only 还要满足 cancels count, plan rule 17),
// never kept apart. A fill stops new placement; the unfilled rest of a buy still
// pauses with the mode and goes when the entry is voided (design §7.2).

import { AUCTION_CONDITIONS, CONTINUOUS_CONDITIONS, planIdOf, toIntent, ownConditions } from "./plan-contract.mjs";
import { inForce } from "./plan-ledger.mjs";
import { holds, isEmptyBook, limitsOf, readAuction, readContinuous } from "./paper-book.mjs";
import { liveOn } from "./paper-ledger.mjs";
import { conditionText } from "./paper-view.mjs";
import { beijing } from "./exchange-rules.mjs";

export const MAX_TRIES = 3;

const FINAL = new Set(["void", "done"]);
const AUCTION_PHASES = new Set(["open-auction", "open-auction-locked"]);
const AFTER_OPEN = new Set(["no-orders", "continuous", "lunch", "close-auction", "after"]);
const IS_AUCTION = new Set(AUCTION_CONDITIONS);
const IS_CONTINUOUS = new Set(CONTINUOUS_CONDITIONS);

const BOARD_FROM = "09:15:00";
const BOARD_DECIDE = "09:19:45";
const BID_FROM = "09:20:00";
const BID_TO = "09:24:50";
const CLOSE_FROM = "14:57:00";
const WINDOW_FROM = "09:30:00";
const REQUIRE_GONE = "还要满足的条件不再成立";

const isoOf = (at) => {
  const { date, clock } = beijing(at);
  return `${date}T${clock}+08:00`;
};
const dateOfPlan = (planId) => {
  const m = /^p-(\d{4})(\d{2})(\d{2})$/.exec(planId ?? "");
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};
const entryIdOf = (version, buy) => `v${version}-${buy.id}`;
const originOf = (date, entryId) => `buy.${planIdOf(date)}.${entryId}`;

// The auction conditions of an entry the 09:25:30 review decides (開盘买 always reviews its open).
const needsReview = (buy) =>
  buy.method === "开盘买" || [...buy.require, ...buy.voidIf].some((condition) => IS_AUCTION.has(condition.kind));

/**
 * @param {object} options
 *   book: the plans' ledger (createPlanBook), started here at first use when it is not;
 *   account: () => the paper account (its registerSellRules), called only once it exists;
 *   now: the clock; log(message). (calendar, in the plan's signature, is not needed yet.)
 */
export function createPlanExecutor({ book, account = () => null, now = () => new Date(), log = () => {} } = {}) {
  let opened = false;
  let lookAt = null; // the time of the look being worked, for the records placed() writes in it
  // In memory only: the day a look was seen in 09:15:00–09:19:44, and the
  // cancel reasons already read from the account (a cancel's why never changes).
  const boardLooks = new Set();
  const cancelWhys = new Map();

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
    [...(plan.buys ?? []), ...(plan.holds ?? [])].find((x) => x.symbol === symbol)?.name ?? ctx.bookOf(symbol)?.name ?? null;

  // The window in which the way of buying looks for its moment.
  function windowOf(intent) {
    const p = intent.params;
    switch (intent.method) {
      case "排板": return [BOARD_FROM, BOARD_DECIDE];
      case "竞价买": return [BID_FROM, "09:24:51"];
      case "打板": return [p.windowStart ?? WINDOW_FROM, p.windowEnd];
      case "低吸": return [p.windowStart, p.windowEnd];
      default: return null; // 开盘买: the review places it (Task 8)
    }
  }

  // The orders of an entry's origin today, from the account's fold.
  function ordersOf(fold, origin, date) {
    const out = [];
    for (const order of fold?.orders?.values() ?? []) if (order.record.origin === origin && order.record.date === date) out.push(order);
    return out;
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
      case "打板": {
        if (phase !== "continuous" || !current) return false;
        const quote = ctx.bookOf(own);
        const c = readContinuous(quote);
        // "卖一在涨停价或已经封住" (design §7.3): a last trade at the limit alone is not it.
        if (!c || !(c.sealed || (c.ask1 !== null && c.ask1.price === limitsOf(quote).up))) return false;
        if (!allTrue(readNow(buy, buy.require, ctx), buy, ctx)) return false;
        if (intent.params.firstSealOnly) {
          if ((ctx.state(own)?.breaks ?? 0) > 0) return void move(ctx.date, entryId, "void", "今天炸过板", at);
          if (!ctx.breakKnown(own)) return void move(ctx.date, entryId, "void", "看不清今天炸没炸过，按炸过算", at);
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
    const orders = ordersOf(ctx.account, intent.origin, date);
    const stageOk = Boolean(ctx.stage) && buy.modes.includes(ctx.stage);
    const pausedWhy = ctx.stage ? `这条暂停（现在是${ctx.stage}）` : "这条暂停（模式读不出来）";

    // A buy in the market (partly filled too: the rest is a resting buy, design
    // §7.2) pauses with the mode and is voided by its 作废; planCancel takes it out.
    const live = orders.filter((order) => liveOn(order, date));
    const filled = orders.some((order) => order.filled > 0);
    if (live.length > 0 || filled) {
      move(date, entryId, stageOk ? "placed" : "paused", stageOk ? null : pausedWhy, at);
      if (live.length === 0) return null; // bought: nothing new is placed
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
    if (clock >= CLOSE_FROM) return void move(date, entryId, "done", "到收盘条件没到", at);
    if (buy.method === "排板" && clock >= BOARD_DECIDE) {
      const why = boardLooks.has(date) ? "09:19:45 前没下成" : "服务没在 09:19:45 前起来";
      return void move(date, entryId, "void", why, at);
    }
    if (buy.method === "竞价买" && clock > BID_TO) return void move(date, entryId, "void", "竞价条件没成立", at);
    if (!stageOk) return void move(date, entryId, "paused", pausedWhy, at);
    if (entry.state === "paused") {
      const back = needsReview(buy) && !day.reviews.has(entryId) ? "waitingAuction" : "waiting";
      move(date, entryId, back, null, at);
    }
    const hit = firstTrue(readNow(buy, buy.voidIf, ctx), buy, ctx);
    if (hit) return void move(date, entryId, "void", `作废条件成立：${conditionText(hit, nameOf(version.plan, ctx))}`, at);
    if (day.entries.get(entryId).state !== "waiting" || !window) return null; // waitingAuction: the review decides (Task 8)
    if (clock < window[0] || clock >= window[1]) return null;
    return fires(buy, intent, ctx, at, entryId) ? intent : null;
  }

  function intents(ctx) {
    if (!ledger()) return [];
    const at = ctx.look?.at instanceof Date ? ctx.look.at : new Date(ctx.look?.at ?? now());
    lookAt = at;
    if (ctx.clock >= BOARD_FROM && ctx.clock < BOARD_DECIDE) boardLooks.add(ctx.date);
    const day = book.day(ctx.date);
    const version = inForce(day, at);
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

  // The checked buy an intent came from.
  function buyOf(date, intent) {
    const { version, entryId } = intent.plan;
    const record = book.day(date).versions[version - 1];
    const id = entryId.slice(entryId.indexOf("-") + 1);
    return record?.plan.buys.find((b) => b.id === id) ?? null;
  }

  function placed(intent, result) {
    if (!ledger()) return;
    const date = dateOfPlan(intent?.plan?.planId);
    if (!date) return;
    const { entryId, planId, version } = intent.plan;
    const at = lookAt ?? now();
    if (result?.order) {
      move(date, entryId, "placed", null, at, { orderId: result.order.id });
      const buy = buyOf(date, intent);
      try {
        account()?.registerSellRules(intent.symbol, buy.exits, { planId, version }, { origin: intent.origin });
      } catch (e) {
        log(`plan executor: the exits of ${entryId} could not be registered: ${e?.message ?? e}`);
      }
      return;
    }
    const refusal = result?.notPlaced ?? {};
    move(date, entryId, refusal.gate === 4 ? "paused" : "waiting", refusal.why ?? null, at);
  }

  function planCancel(order, ctx) {
    if (!ledger() || order?.side !== "buy") return null;
    const date = order.date;
    const day = book.day(date);
    if (day.drops.has(order.id)) return day.drops.get(order.id) ?? "换了新一版";
    const entryId = day.owners.get(order.id) ?? order.plan?.entryId;
    const entry = entryId ? day.entries.get(entryId) : null;
    if (!entry) return null;
    if (entry.state === "void") return `这条作废了：${entry.why ?? ""}`;
    if (entry.state === "paused") return ctx.stage ? `这条暂停（现在是${ctx.stage}）` : "这条暂停（模式读不出来）";
    if (ctx.phase !== "continuous" || (order.how !== "打板" && order.how !== "低吸")) return null;
    const version = day.versions[Number(/^v(\d+)-/.exec(entryId)?.[1]) - 1];
    const buy = version?.plan.buys.find((b) => entryIdOf(version.version, b) === entryId);
    if (!buy) return null;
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

  // The first version's entries: buys wait (for the 09:25:30 review when it
  // has auction conditions to decide), holds get their exits registered.
  // Taking over from an earlier version is Task 8.
  function adopt(version) {
    const out = { kept: [], dropped: [], recalled: [] };
    if (!ledger()) return out;
    const date = version?.date;
    const record = book.day(date).versions[(version?.version ?? 0) - 1];
    if (!record) throw new RangeError(`no version ${version?.version} of ${date} in the plans' ledger`);
    const at = now();
    for (const buy of record.plan.buys ?? []) {
      const entryId = entryIdOf(record.version, buy);
      if (book.day(date).entries.get(entryId)?.state) continue; // adopted before a restart
      move(date, entryId, needsReview(buy) ? "waitingAuction" : "waiting", null, at);
    }
    const planId = planIdOf(date);
    for (const hold of record.plan.holds ?? []) {
      if (!Array.isArray(hold.exits)) continue; // 照旧: what is registered stays
      try {
        account()?.registerSellRules(hold.symbol, hold.exits, { planId, version: record.version });
      } catch (e) {
        log(`plan executor: the exits of ${hold.symbol} could not be registered: ${e?.message ?? e}`);
      }
    }
    return out;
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
    return { version: version?.version ?? null, entries, reviews, reviewed: day.reviewedAt !== null };
  }

  return {
    triggers: { symbols, intents, placed },
    // 排板 at 09:19:45 (Task 8); until then the account's own checks decide.
    entryHolds: () => true,
    planCancel,
    adopt,
    ownerVoid() {
      throw new Error("the owner's void is Task 8");
    },
    state,
  };
}
