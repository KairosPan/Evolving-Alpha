// Market board: the one document the market page shows. Each theme lists its
// leader stocks, quoted, then the owner's own stocks in that theme; the
// owner's stocks in no theme come last. It combines the themes, sector,
// quote, holdings and watchlist services and builds no HTML: names are
// passed through as data. Only security codes go to market.quotes.
import { INDICES, INDEX_NAMES } from "./market-defaults.js";
import { streakText } from "./streak.mjs";

const QUOTE_GROUP_SIZE = 20;
// The sector read is cut off after this long, so the board answers well inside
// the browser's 20-second read limit.
const SECTOR_TIMEOUT_MS = 8000;
// Worst state wins when the codes are quoted in several groups.
const STATE_RANK = { fresh: 0, cached: 1, stale: 2, unavailable: 3 };
// Qualities whose numbers are not a price at all. Any other quality (stale
// included) shows its numbers, with the quality and its label beside them.
const UNPRICED = new Set(["missing", "invalid"]);
const HOLDINGS_UNREADABLE = "持仓暂时读不出来。";
const WATCH_NOTE = "自选";

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const knownState = (state) => typeof state === "string" && Object.hasOwn(STATE_RANK, state);

// A name that is only the stock's own code is no name: the market and themes
// services put the code where they found none.
const realName = (name, symbol) => (isText(name) && name !== symbol ? name : undefined);

// A ratio as a percent to one decimal, without sign: binary noise dropped
// first, then half away from zero (0.1235 reads 12.4).
const percentText = (ratio) =>
  (Math.round(Number((Math.abs(ratio) * 1000).toPrecision(12))) / 10).toFixed(1);

function holdingNote({ qty, floatingPct }) {
  const held = `持有 ${qty} 股`;
  if (!finite(floatingPct)) return held;
  return `${held}，${floatingPct < 0 ? "浮亏" : "浮盈"} ${percentText(floatingPct)}%`;
}

const sectorsDown = () => ({ state: "unavailable", date: null, groups: new Map() });

function worstState(a, b) {
  return STATE_RANK[b] > STATE_RANK[a] ? b : a;
}

export function createMarketBoardService({ themes, coreSectors, market, holdings, watchlist, sectorTimeoutMs = SECTOR_TIMEOUT_MS }) {
  // Never rejects. A failed or unreadable snapshot, or one that answers
  // "unavailable" (the sector service does not throw on an outage: it marks
  // every observation missing), is "unavailable" with no date and no groups.
  async function readSnapshot() {
    try {
      const snapshot = await coreSectors.snapshot({});
      if (!knownState(snapshot?.cache?.state) || !Array.isArray(snapshot.groups))
        throw new Error("Unreadable sector snapshot");
      if (snapshot.cache.state === "unavailable") throw new Error("Sector data unavailable");
      return {
        state: snapshot.cache.state,
        date: snapshot.date ?? null,
        groups: new Map(snapshot.groups.map((group) => [group?.id, group])),
      };
    } catch {
      return sectorsDown();
    }
  }
  // A snapshot that takes longer than sectorTimeoutMs counts as unavailable;
  // the sector service carries on and may have it ready for the next board.
  async function readSectors() {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(sectorsDown()), sectorTimeoutMs); });
    try {
      return await Promise.race([readSnapshot(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Never rejects: holdings that cannot be read are no holdings, with a note.
  async function readHoldings() {
    let view;
    try {
      view = await holdings.view();
    } catch {
      return { positions: [], note: HOLDINGS_UNREADABLE };
    }
    if (view?.ledgerError)
      return { positions: [], note: isText(view.ledgerError.message) ? view.ledgerError.message : HOLDINGS_UNREADABLE };
    if (!Array.isArray(view?.positions)) return { positions: [], note: HOLDINGS_UNREADABLE };
    return { positions: view.positions, note: null };
  }

  // Codes only, at most 20 per request. A group that fails, cannot be read or
  // answers "unavailable" leaves its own codes without a quote; the other
  // groups keep theirs. The state is the worst group's (a failed one counts
  // as "unavailable"); the session is the first readable response's.
  async function readQuotes(symbols) {
    const groups = [];
    for (let i = 0; i < symbols.length; i += QUOTE_GROUP_SIZE) groups.push(symbols.slice(i, i + QUOTE_GROUP_SIZE));
    const settled = await Promise.allSettled(groups.map(async (group) => market.quotes(group)));
    const responses = settled.map(({ status, value }) =>
      status === "fulfilled" && knownState(value?.cache?.state) && Array.isArray(value.quotes) ? value : null,
    );
    const session = responses.find(Boolean)?.session ?? null;
    let state = "fresh";
    const bySymbol = new Map();
    for (const response of responses) {
      const groupState = response ? response.cache.state : "unavailable";
      state = worstState(state, groupState);
      if (groupState === "unavailable") continue;
      for (const quote of response.quotes) if (typeof quote?.symbol === "string") bySymbol.set(quote.symbol, quote);
    }
    return { state, session, bySymbol };
  }

  async function snapshot() {
    // A damaged themes or watchlist file is reported, not read around.
    const themeList = await themes.list();
    const watched = (await watchlist.list()).symbols;
    const leaderSymbols = themeList.flatMap((theme) => theme.cores.map((core) => core.symbol));

    // Started together: the sector read, the holdings, and the quotes of every
    // code known now. Held codes that nothing else lists can only be quoted
    // once the holdings are in.
    const sectorsRead = readSectors();
    const holdingsRead = readHoldings();
    const known = new Set([...INDICES, ...leaderSymbols, ...watched]);
    const knownQuotesRead = readQuotes([...known]);
    const owned = await holdingsRead;

    // The owner's codes: holdings in the holdings view's order, then the
    // watchlist in its order. Held and watched counts as held, once.
    const own = new Map();
    for (const position of owned.positions)
      if (!own.has(position.symbol)) own.set(position.symbol, { kind: "holding", position });
    for (const symbol of watched) if (!own.has(symbol)) own.set(symbol, { kind: "watch" });

    // Every code some theme lists, leader or follower, and the name a theme gives it.
    const inSomeTheme = new Set();
    const memberNames = new Map();
    for (const theme of themeList)
      for (const { symbol, name } of [...theme.cores, ...theme.followers]) {
        inSomeTheme.add(symbol);
        if (!memberNames.has(symbol) && realName(name, symbol)) memberNames.set(symbol, name);
      }

    const heldOnly = [...own.keys()].filter((symbol) => !known.has(symbol));
    const [sectors, knownQuotes, heldQuotes] = await Promise.all([
      sectorsRead,
      knownQuotesRead,
      heldOnly.length ? readQuotes(heldOnly) : null,
    ]);
    // One view of both: the worst state; the session of the first readable response.
    const quotes = !heldQuotes ? knownQuotes : {
      state: worstState(knownQuotes.state, heldQuotes.state),
      session: knownQuotes.session ?? heldQuotes.session,
      bySymbol: new Map([...knownQuotes.bySymbol, ...heldQuotes.bySymbol]),
    };

    const nameOf = (symbol, ...candidates) =>
      [...candidates, quotes.bySymbol.get(symbol)?.name].find((name) => realName(name, symbol)) ?? symbol;
    // The quote's numbers when they are numbers and the quality allows a
    // price, with the quality and its label (null without a quote).
    const quoteOf = (symbol) => {
      const quote = quotes.bySymbol.get(symbol);
      const priced = Boolean(quote) && !UNPRICED.has(quote.quality);
      return {
        last: priced && finite(quote.last) ? quote.last : null,
        changePercent: priced && finite(quote.changePercent) ? quote.changePercent : null,
        quality: quote?.quality ?? null,
        qualityLabel: quote?.qualityLabel ?? null,
      };
    };
    const ownRow = ([symbol, entry]) =>
      entry.kind === "holding"
        ? { symbol, name: nameOf(symbol, entry.position.name, memberNames.get(symbol)), kind: "holding", ...quoteOf(symbol), note: holdingNote(entry.position) }
        : { symbol, name: nameOf(symbol, memberNames.get(symbol)), kind: "watch", ...quoteOf(symbol), note: WATCH_NOTE };

    const boardThemes = themeList.map((theme) => {
      const group = sectors.groups.get(theme.id);
      const observed = new Map((group?.cores ?? []).map((item) => [item.symbol, item]));
      const leaders = new Set(theme.cores.map((core) => core.symbol));
      const members = new Set([...theme.cores, ...theme.followers].map((member) => member.symbol));
      // An index with no bar for the sector's day, or a breadth with no
      // follower to count, says nothing: it is null, not zeros.
      const index = group?.index && group.index.status !== "missing" ? group.index : null;
      const breadth = finite(group?.breadth?.valid) && group.breadth.valid > 0 ? group.breadth : null;
      return {
        id: theme.id,
        name: theme.name,
        index: index && { name: index.name, changePercent: index.changePercent, asOfDate: index.asOfDate },
        breadth: breadth && { up: breadth.up, down: breadth.down, flat: breadth.flat, total: breadth.total },
        leaders: theme.cores.map(({ symbol, name }) => {
          const item = observed.get(symbol);
          return {
            symbol,
            name: nameOf(symbol, name),
            ...quoteOf(symbol),
            // Bars that stop before the sector's day would word an older day.
            streakText: item && item.status !== "missing" ? streakText(item.bars, { symbol }) : "",
            relativePercent: finite(item?.relativePercent) ? item.relativePercent : null,
            held: own.get(symbol)?.kind === "holding",
          };
        }),
        yours: [...own].filter(([symbol]) => members.has(symbol) && !leaders.has(symbol)).map(ownRow),
        // A follower with no bar for the sector's day stays, with no change and its status.
        followers: (group?.followers ?? []).map(({ symbol, name, changePercent, status }) => ({
          symbol,
          name,
          changePercent: status !== "missing" && finite(changePercent) ? changePercent : null,
          status,
        })),
      };
    });

    return {
      servedAt: new Date().toISOString(),
      session: quotes.session,
      // The quotes' session knows no quote day: the trading calendar has run out.
      calendarMissing: quotes.session?.expectedQuoteDate === null,
      quoteState: quotes.state,
      sectorState: sectors.state,
      sectorDate: sectors.date,
      holdingsNote: owned.note,
      // Fixed names, right even when quotes are down.
      indices: INDICES.map((symbol) => ({ symbol, name: INDEX_NAMES[symbol] ?? nameOf(symbol), ...quoteOf(symbol) })),
      themes: boardThemes,
      others: [...own].filter(([symbol]) => !inSomeTheme.has(symbol)).map(ownRow),
    };
  }

  return { snapshot };
}
