// Watchlist: the owner's main-board codes, kept in watchlist.json as
// { v: 1, symbols }. The rules are the old shell's: main-board codes only,
// repeats dropped, at most 16, empty allowed. Nothing saved means the
// defaults; reading never writes.
import { DEFAULT_WATCH } from "./market-defaults.js";

const FILE = "watchlist.json";
const MAX = 16;
const MAIN_BOARD = /^(sh60\d{4}|sz00\d{4})$/;
const MISSING = Symbol("missing");

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Why a list breaks the rules, or null when it keeps them. The 16 counts
// entries as given, before repeats are dropped.
function problem(symbols) {
  if (!Array.isArray(symbols)) return "自选要是一组股票代码。";
  if (symbols.length > MAX) return `自选最多 ${MAX} 只。`;
  // for...of also visits holes, so a sparse array cannot slip a gap through.
  for (const symbol of symbols)
    if (typeof symbol !== "string" || !MAIN_BOARD.test(symbol))
      return "自选只能放沪深主板股票：沪市 sh60 开头，深市 sz00 开头，后面 4 位数字。";
  return null;
}

// The saved file must be exactly what replace() writes; anything else is
// reported rather than read around.
function isSavedList(saved) {
  return (
    isPlainObject(saved) &&
    Object.keys(saved).sort().join() === "symbols,v" &&
    saved.v === 1 &&
    problem(saved.symbols) === null &&
    new Set(saved.symbols).size === saved.symbols.length
  );
}

export function createWatchlistService({ store, defaults = DEFAULT_WATCH }) {
  return {
    list() {
      const saved = store.readJson(FILE, MISSING);
      if (saved === MISSING) return { symbols: [...defaults], isDefault: true };
      if (!isSavedList(saved)) throw new Error(`${FILE} 的内容不是有效的自选清单，没有改动它。`);
      return { symbols: [...saved.symbols], isDefault: false };
    },

    replace(symbols) {
      const reason = problem(symbols);
      if (reason) throw new RangeError(reason);
      const unique = [...new Set(symbols)];
      store.writeJson(FILE, { v: 1, symbols: unique });
      return { symbols: unique, isDefault: false };
    },
  };
}
