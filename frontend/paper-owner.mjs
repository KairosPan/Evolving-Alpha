// The owner's operations on the paper account (design §7.9): 停手, 恢复, 撤单,
// 现在卖掉, 回撤闸恢复, 重开, and the settings. Each carries an opId: the same
// opId again is the same operation (answered from the ledger or the settings
// file, nothing written), another payload under it is a 409
// OPERATION_CONFLICT; a refusal is a 422 PAPER_REFUSED with its reason.
//
// The account hands in a narrow core; everything about looks and matching
// stays in paper-account.mjs.
import { ACCOUNT_FILE, liveOn, sellableOf } from "./paper-ledger.mjs";
import { SETTINGS_FILE, checkSell, checkSettings } from "./paper-risk.mjs";
import { beijing, phaseAt, rulesOn } from "./exchange-rules.mjs";
import { sellOrder } from "./paper-match.mjs";

const OP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const SYMBOL = /^(sh60|sz00)\d{4}$/;
const OWNER_STALE_MS = { "open-auction": 20_000, "open-auction-locked": 20_000, continuous: 10_000 };
const SETTINGS_KEYS = ["maxNames", "nameShare", "dailyLossPct", "drawdownPct"];
const SELL_VENUES = Object.freeze({
  "open-auction": { venue: "auction" },
  "open-auction-locked": { venue: "auction" },
  "no-orders": { venue: "held", releaseAt: "09:30:00" },
  continuous: { venue: "immediate" },
  lunch: { venue: "held", releaseAt: "13:00:00" },
});

export const refused = (why) => Object.assign(new Error(why), { httpStatus: 422, code: "PAPER_REFUSED" });
const conflict = (opId) =>
  Object.assign(new Error(`操作编号 ${opId} 已经用在另一个操作上了，换一个编号`), { httpStatus: 409, code: "OPERATION_CONFLICT" });

const settingsPayload = (values) => SETTINGS_KEYS.map((key) => values?.[key]);

// What an owner's operation asked for, to tell a retry from another use of its opId.
function payloadOf(record) {
  if (record.kind === "open") return ["reset"];
  if (record.kind === "control") {
    switch (record.what) {
      case "stop": return ["stop", record.why ?? null];
      case "resume": return ["resume"];
      case "cancelRequest": return ["cancel", record.orderId];
      case "sellNow": return ["sellNow", record.symbol];
      case "drawdownResume": return ["resumeDrawdown"];
      default: return [record.kind, record.what];
    }
  }
  if (record.values) return ["settings", settingsPayload(record.values), record.why];
  return [record.kind];
}

function checkOpId(opId) {
  if (typeof opId !== "string" || !OP_ID.test(opId)) throw refused("要带操作编号 opId（字母、数字和 . _ : -，最多 80 个字）");
}

function checkWhy(why) {
  if (why === undefined || why === null) return null;
  if (typeof why !== "string" || why.length > 200) throw refused("why 要是 200 字以内的一句话");
  return why;
}

/**
 * core: {
 *   store, now(), isTradingDate(date),
 *   requireStarted(), ledger() → { account (the fold or null), error },
 *   base(kind, id, at), append(record),
 *   liveOrdersOn(date), nextOrderId(date, origin),
 *   cancelIfAllowed(order, why, at, by) → boolean (cancelled now, else the looks do it),
 *   lastSeen(symbol, date) → today's last book of the symbol, or null,
 *   settingsOps: Map<opId, settings line>, setSettings(values),
 *   freshLedger(): the in-memory account starts over, empty,
 *   cannotOpen(error): the ledger could not be written; the account says "账本打不开",
 * }
 */
export function createOwnerOps(core) {
  const { store, now } = core;
  const phaseOf = (at) => phaseAt(at, core.isTradingDate);

  // The earlier record of this opId when the payload is the same; a 409 when it is not.
  function priorOp(opId, payload) {
    checkOpId(opId);
    const found = core.ledger().account?.ops.get(opId) ?? core.settingsOps.get(opId) ?? null;
    if (found && JSON.stringify(payloadOf(found)) !== JSON.stringify(payload)) throw conflict(opId);
    return found;
  }

  function readable() {
    core.requireStarted();
    const { account, error } = core.ledger();
    if (!account) throw refused(error);
    return account;
  }

  const ownerRecord = (what, opId, at, fields = {}) => ({ ...core.base("control", `owner:${opId}`, at), what, by: "owner", opId, ...fields });

  // The owner's sell, placed with `id`: priced from today's last book of the stock.
  function placeOwnerSell(account, symbol, id, at) {
    const { date } = beijing(at);
    const position = account.positions.get(symbol);
    if (!position) throw refused("没有这只的持仓");
    if (sellableOf(position, date) <= 0) throw refused("今天买的不卖，明天才能卖");
    const phase = phaseOf(at);
    const exit = SELL_VENUES[phase];
    if (!exit) {
      if (phase === "pre") throw refused("09:15 以前不能卖，09:15 开盘集合竞价以后再点");
      if (phase === "close-auction" || phase === "after") throw refused("14:57 以后不下新单，明天再卖");
      throw refused(phase === "unknown" ? "交易日历缺失，不下单" : "今天不是交易日");
    }
    const book = core.lastSeen(symbol, date);
    if (!book) throw refused("盯盘今天还没看到这只的报价，等看到再卖");
    const staleMs = OWNER_STALE_MS[phase];
    if (staleMs && at.getTime() - book.quotedMs > staleMs)
      throw refused(`这只的报价不新（最新的是 ${beijing(book.quotedMs).clock} 的），等报价恢复再卖`);
    const rules = rulesOn(date);
    let spec;
    try {
      spec = sellOrder(exit, { book, rules });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      throw refused("这只的昨收和涨跌停价读不出来");
    }
    const check = checkSell({ symbol, priceCents: spec.priceCents, venue: spec.venue }, { account, date, phase, book, fresh: true, rules });
    if (!check.ok) throw refused(check.why);
    return {
      ...core.base("order", id, at),
      side: "sell", symbol, name: position.name, priceCents: spec.priceCents, qty: check.qty, venue: spec.venue,
      releaseAt: spec.releaseAt, until: spec.until, checkAt: null, reprice: spec.reprice, how: "所有者卖掉", why: "所有者卖掉",
      fallback: false, by: "owner", origin: `sell.${symbol}.owner`, plan: null, params: null, quotedMs: book.quotedMs, look: book,
    };
  }

  return {
    stop({ opId, why } = {}) {
      const account = readable();
      const reason = checkWhy(why);
      const prior = priorOp(opId, ["stop", reason]);
      if (prior) return { record: prior, duplicate: true };
      if (account.controls.stopped) throw refused("已经停手了");
      const at = now();
      const record = ownerRecord("stop", opId, at, { why: reason });
      core.append(record);
      // 停手 is the owner's cancel of the resting buys: it goes now wherever the
      // exchange takes a cancel (the opening auction before 09:20 too); the looks do the rest.
      for (const order of core.liveOrdersOn(beijing(at).date)) if (order.record.side === "buy") core.cancelIfAllowed(order, "停手", at, "owner");
      return { record, duplicate: false };
    },

    resume({ opId } = {}) {
      const account = readable();
      const prior = priorOp(opId, ["resume"]);
      if (prior) return { record: prior, duplicate: true };
      if (!account.controls.stopped) throw refused("没在停手");
      const record = ownerRecord("resume", opId, now(), { why: null });
      core.append(record);
      return { record, duplicate: false };
    },

    cancelOrder(id, { opId } = {}) {
      const account = readable();
      const prior = priorOp(opId, ["cancel", id]);
      if (prior) return { record: prior, cancelled: !account.live.has(id), duplicate: true };
      const at = now();
      const { date } = beijing(at);
      const order = typeof id === "string" ? account.orders.get(id) : undefined;
      if (!order) throw refused(`没有这张单：${id}`);
      if (!liveOn(order, date)) throw refused("这张单已经不在场内了（成交完、撤了或过期了）");
      if (phaseOf(at) === "after") throw refused("15:00 以后没成交的单自己过期，不用撤");
      const record = ownerRecord("cancelRequest", opId, at, { why: "所有者撤单", orderId: id });
      core.append(record);
      // 09:20–09:30, 14:57–15:00 and lunch: the first look that can cancels it, after its matching.
      const cancelled = core.cancelIfAllowed(order, "所有者撤单", at, "owner");
      return { record, cancelled, duplicate: false };
    },

    // The sellNow control (with the order's id) goes first, then the order. A
    // retry that finds the control without its order (a crash between the
    // two) places the order under that id, the same day only: on a later day
    // the opId is spent (a 409), and the owner sells anew under another.
    sellNow(symbol, { opId } = {}) {
      const account = readable();
      const prior = priorOp(opId, ["sellNow", symbol]);
      const placed = prior ? account.orders.get(prior.orderId)?.record ?? null : null;
      if (placed) return { record: prior, order: placed, duplicate: true };
      if (typeof symbol !== "string" || !SYMBOL.test(symbol)) throw refused(`代码不对：${symbol}`);
      const at = now();
      if (prior && prior.date !== beijing(at).date) throw conflict(opId);
      const id = prior ? prior.orderId : core.nextOrderId(beijing(at).date, `sell.${symbol}.owner`);
      const order = placeOwnerSell(account, symbol, id, at);
      const record = prior ?? ownerRecord("sellNow", opId, at, { why: "所有者卖掉", symbol, orderId: id });
      if (!prior) core.append(record);
      core.append(order);
      return { record, order, duplicate: false }; // placed now, also on a retry that found only its control
    },

    resumeDrawdown({ opId } = {}) {
      const account = readable();
      const prior = priorOp(opId, ["resumeDrawdown"]);
      if (prior) return { record: prior, duplicate: true };
      if (!account.controls.drawdownLocked) throw refused("回撤闸没锁着，不用恢复");
      const record = ownerRecord("drawdownResume", opId, now(), { why: "所有者恢复" });
      core.append(record);
      return { record, duplicate: false };
    },

    // The ledger is renamed and kept, never deleted (design §7.8); a new
    // account opens. It also gets the owner out of a ledger that cannot be
    // read. A crash between the rename and the opening leaves no ledger: the
    // account then waits for this reset to be retried, which renames nothing
    // (there is nothing to rename) and opens.
    reset({ opId, confirm } = {}) {
      core.requireStarted();
      checkOpId(opId);
      if (confirm !== "重开") throw refused("重开要带 confirm: \"重开\"：旧账本改名留着，新开一个 100,000 的账户");
      const prior = priorOp(opId, ["reset"]);
      if (prior) return { record: prior, duplicate: true };
      const at = now();
      const { date, clock } = beijing(at);
      let renamedTo = `paper-account-${date.replaceAll("-", "")}-${clock.replaceAll(":", "")}.jsonl`;
      try {
        store.rename(ACCOUNT_FILE, renamedTo);
      } catch (e) {
        if (e.code === "EEXIST") throw refused("同一秒里已经重开过一次，过一秒再试");
        if (e.code !== "ENOENT") throw e;
        renamedTo = null;
      }
      core.freshLedger();
      const record = { ...core.base("open", "open", at), capitalCents: core.capitalCents, by: "owner", opId };
      try {
        core.append(record);
      } catch (e) {
        // Not opened: no empty account to trade on. The renamed ledger stays; the retry opens it.
        core.cannotOpen(e);
        throw e;
      }
      return { record, renamedTo, duplicate: false };
    },

    // One whole set of values a line, with who and why (plan rule 26).
    saveSettings({ opId, values, why } = {}) {
      core.requireStarted();
      if (typeof why !== "string" || !why.trim() || why.length > 200) throw refused("改设置要写为什么（200 字以内）");
      let checked;
      try {
        checked = checkSettings(values);
      } catch (e) {
        if (!(e instanceof RangeError)) throw e;
        throw refused(
          `设置的数不对：${e.message}。要一整份四个数：最多几只 maxNames 是 1–10 的整数；单只上限 nameShare 是 [分子, 分母]，`
          + "1 ≤ 分子 ≤ 分母 ≤ 10；日亏损闸 dailyLossPct 0.5–20、回撤闸 drawdownPct 1–50，这两个百分数最多一位小数（3 或 2.5 可以，2.55 不行）",
        );
      }
      const prior = priorOp(opId, ["settings", settingsPayload(checked), why]);
      if (prior) return { record: prior, duplicate: true };
      const record = {
        values: { maxNames: checked.maxNames, nameShare: [...checked.nameShare], dailyLossPct: checked.dailyLossPct, drawdownPct: checked.drawdownPct },
        at: now().toISOString(), by: "owner", why, opId,
      };
      store.appendLine(SETTINGS_FILE, record);
      core.settingsOps.set(opId, record);
      core.setSettings(checked);
      return { record, duplicate: false };
    },
  };
}
