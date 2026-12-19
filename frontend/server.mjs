import http from "node:http";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createMarketService, validateSymbols } from "./market-service.mjs";
import { fetchDailyBars, fetchQuoteText, fetchQuotes } from "./market-provider.mjs";
import { createDailyBarGate, gateStateIn } from "./daily-bar-gate.mjs";
import { createAnalysisService } from "./analysis-service.mjs";
import { barCacheIn, createCoreSectorService, isSectorStockSymbol } from "./core-sector-service.mjs";
import { createStore, resolveCacheDir, resolveDataDir } from "./workbench-store.mjs";
import { createHoldingsService } from "./holdings-service.mjs";
import { createMemoryService } from "./memory-service.mjs";
import { createWatchlistService } from "./watchlist-service.mjs";
import { createThemesService, THEME_ID_RE, THEME_KEYS } from "./themes-service.mjs";
import { createStrongestService } from "./strongest-service.mjs";
import { createCycleService } from "./cycle-service.mjs";
import { createPoolGate, poolGateStateIn } from "./eastmoney-gate.mjs";
import { fetchLimitUpPool, fetchMarketPool } from "./limit-up-provider.mjs";
import { fetchThsLimitUpPool, fetchThsMarketPool } from "./ths-pool-provider.mjs";
import { createSinaDailyReader } from "./sina-daily-provider.mjs";
import { createDailyBarReader, createIndustryBook, createPoolSources } from "./source-fallback.mjs";
import { createDailyReviewService, parseReviewTime } from "./daily-review-service.mjs";
import { createLineService } from "./line-service.mjs";
import { createReasonBook } from "./line-reasons.mjs";
import { createLineModel, createNamer, lineMembersOf, namerNewsOf, namerWordsOf, parseLinesModelSwitch, recentLimitUps } from "./line-model.mjs";
import { parseNeighborsSwitch } from "./line-neighbors.mjs";
import { lineOf } from "./line-ledger.mjs";
import { createAnswerBook } from "./line-answers.mjs";
import { createAnswerer } from "./line-answerer.mjs";
import { judgmentForAnswer, readWhoLeads } from "./line-answer-evidence.mjs";
import { isRealDate } from "./line-naming.mjs";
import { createMarketBoardService } from "./market-board-service.mjs";
import { createDayBook } from "./role-days.mjs";
import { createFlashArchive } from "./flash-archive.mjs";
import { createKplArchive } from "./kpl-reasons.mjs";
import { createNewWordsService } from "./new-words-service.mjs";
import { createZzshareGate, zzshareGateStateIn } from "./zzshare-gate.mjs";
import { lineTagsOf, liveLinesOf } from "./line-days.mjs";
import { closingOf, readLooks } from "./look-log.mjs";
import { createModeService } from "./mode-service.mjs";
import { createMarketLooks } from "./market-looks.mjs";
import { createEvolutionLedger } from "./evolution-ledger.mjs";
import { createEvolutionService } from "./evolution-service.mjs";
import { createNewsService, readSettings, xueqiuUid } from "./news-service.mjs";
import { createXueqiuChrome } from "./xueqiu-chrome.mjs";
import { getWorkbenchPhase, previousTradingDates } from "./market-calendar.mjs";
import { createPaperAccount } from "./paper-account.mjs";
import { ACCOUNT_FILE, foldAccount } from "./paper-ledger.mjs";
import { beijing, phaseAt } from "./exchange-rules.mjs";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { createModelLane } from "./model-lane.mjs";
import { createPlanModel, parsePlanModelSwitch } from "./plan-model.mjs";
import { createPlanBook, firstPlanDate, inForce } from "./plan-ledger.mjs";
import { createPlanExecutor } from "./plan-executor.mjs";
import { createPlanRounds } from "./plan-rounds.mjs";
import { planDayOf, planView } from "./plan-view.mjs";
import { MAX_CLOSED, MAX_CLOSES, MAX_LINES, MAX_NEWS, bookParagraphs, buildPlanEvidence } from "./plan-evidence.mjs";
import { REPO_ROOT, cardStages } from "./memory-book.mjs";
import { ANY_STAGE, MEMORY_STAGES } from "./mode-words.js";
import { createQuoteWatcher } from "./quote-watcher.mjs";
import { createTape } from "./quote-tape.mjs";
import { LedgerError } from "./trades-ledger.mjs";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const root = dirname(fileURLToPath(import.meta.url));
// The naming model's runs (evidence and output, one folder a run). A folder of
// its own: run folders in it older than 45 days are deleted.
const LINES_RUN_DIR = resolve(root, ".runtime", "lines");
// The plan rounds' runs (evidence and plan, one folder a run), kept 45 days like the naming's.
const PLANS_RUN_DIR = resolve(root, ".runtime", "plans");
// The book and its cards, read for the plan's evidence (references/lunhui).
const LUNHUI_DIR = join(REPO_ROOT, "references", "lunhui");
// Eastmoney's pool pages, the server's own unless it is handed others.
const EASTMONEY_POOLS = Object.freeze({ up: fetchLimitUpPool, market: fetchMarketPool });

/**
 * The id Chrome gives an extension loaded unpacked from `folder` (one with no
 * "key" in its manifest): the first 32 hex digits of the SHA-256 of the
 * folder's absolute path, written with the letters a to p.
 */
export function unpackedExtensionId(folder) {
  return createHash("sha256").update(folder).digest("hex").slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
}
// The news extension of this repo, as the owner loads it (see extension/tgb-follow/README.md).
const NEWS_EXTENSION_FOLDER = resolve(root, "extension", "tgb-follow");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A paper order's id (paper-ledger.mjs orderId) and a main-board code the paper account trades.
const PAPER_ORDER_ID_RE = /^\d{4}-\d{2}-\d{2}:[a-z0-9.-]+:\d+$/;
const PAPER_SYMBOL_RE = /^(sh60|sz00)\d{4}$/;
// How fresh the limit-up pool must be for the paper account's 炸板 counts.
const PAPER_POOL_MAX_AGE_MS = 180_000;
// The owner's void of a plan entry (POST /api/plan/entries/void, /api/plan/void): the entry
// "v<version>-<b|h|s><n>", the target day, and an opId short enough that opId + ":" + an
// order id stays within the paper account's 80 (preflight S16).
const PLAN_ENTRY_ID_RE = /^v\d+-[bhs]\d{1,2}$/;
const PLAN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLAN_OP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/;
const PLAN_MAX_WHY = 200;
// The plan's evidence: at most this many stocks' last closes asked at a time of reading,
// the news of this many calendar days, and a run's folder name.
const PLAN_MAX_STOCKS = 80;
const PLAN_NEWS_DAYS = 3;
const PLAN_RUN_ID_RE = /^[A-Za-z0-9-]{1,80}$/;
// Workbench API methods that never write; every other method needs the write guard.
const READ_METHODS = new Set(["GET", "HEAD"]);
const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// The decisions the owner or an agent session may write into the lines
// ledger (POST /api/lines/decisions), with the keys each must carry besides
// kind, why and evidence. Catalysts, ignitions and theme changes are not
// among them: the model and the rules write those.
const DECISION_KEYS = Object.freeze({
  "line.create": ["line"],
  "line.rename": ["lineId", "name"],
  "line.merge": ["from", "into"],
  "tag.bind": ["tag", "lineId"],
  "tag.generic": ["tag"],
  "theme.link": ["themeId", "owner"],
});
const DECISION_BY = new Set(["owner", "session"]);
const NEW_LINE_KEYS = ["id", "name", "catalyst", "pending"];
const NEW_LINE_ID_RE = /^[a-z0-9]{1,12}$/;
const MAX_DECISIONS = 50;
const MAX_WHY = 300;
const MAX_EVIDENCE = 20;
const DECISIONS_BODY_LIMIT = 64 * 1024;
const isFilledText = (value) => typeof value === "string" && value.trim() !== "";

// What is wrong with a request of decisions, in words for the caller, or null.
function decisionsProblem(input) {
  if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "by" && key !== "decisions") || !DECISION_BY.has(input.by))
    return "要带 by 和 decisions：by 只能是 owner（所有者定的，会话代记）或 session（会话自己判断的）。";
  const { decisions } = input;
  if (!Array.isArray(decisions) || decisions.length === 0 || decisions.length > MAX_DECISIONS)
    return `decisions 要是 1 到 ${MAX_DECISIONS} 条决定。`;
  for (const [i, d] of decisions.entries()) {
    const at = `第 ${i + 1} 条`;
    if (!isPlainObject(d) || !Object.hasOwn(DECISION_KEYS, d.kind))
      return `${at}：只收建线（line.create）、改名（line.rename）、并线（line.merge）、标签归线（tag.bind）、泛标签（tag.generic）和题材归谁管（theme.link）。`;
    const keys = DECISION_KEYS[d.kind];
    const optional = d.kind === "tag.bind" ? ["match"] : [];
    if (Object.keys(d).some((key) => !["kind", "why", "evidence", ...keys, ...optional].includes(key)) || keys.some((key) => d[key] === undefined))
      return `${at}（${d.kind}）要带 ${keys.join("、")}，另外只能带 why 和 evidence${optional.length ? "，标签归线还可以带 match: \"word\"（按词归）" : ""}。`;
    if (d.match !== undefined && d.match !== "word") return `${at}：按词归写 match: "word"。`;
    if (!isFilledText(d.why) || [...d.why.trim()].length > MAX_WHY) return `${at}要带一句原因（why），${MAX_WHY} 字以内。`;
    if (d.evidence !== undefined && (!Array.isArray(d.evidence) || d.evidence.length > MAX_EVIDENCE || !d.evidence.every((e) => typeof e === "string")))
      return `${at}的 evidence 要是最多 ${MAX_EVIDENCE} 个文字。`;
    if (keys.some((key) => key !== "line" && !isFilledText(d[key]))) return `${at}（${d.kind}）的 ${keys.join("、")} 要是文字。`;
    if (d.kind === "theme.link" && d.owner !== "agent" && d.owner !== "owner")
      return `${at}：题材交给 agent 写 owner: "agent"，收回给所有者写 owner: "owner"。`;
    if (d.kind === "line.create") {
      const line = d.line;
      if (!isPlainObject(line) || Object.keys(line).some((key) => !NEW_LINE_KEYS.includes(key)) || !isFilledText(line.name))
        return `${at}：新线要带名字（line.name），另外只能带 id、catalyst、pending。`;
      if (line.id !== undefined && (typeof line.id !== "string" || !NEW_LINE_ID_RE.test(line.id)))
        return `${at}：新线的编号只能是 1 到 12 个小写字母或数字；不写就自动给一个。`;
      if ((line.catalyst !== undefined && typeof line.catalyst !== "string") || (line.pending !== undefined && typeof line.pending !== "boolean"))
        return `${at}：新线的 catalyst 要是文字，pending 要是 true 或 false。`;
    }
  }
  return null;
}
// Request bodies: invalid UTF-8 throws. ignoreBOM keeps a leading BOM in the
// text, so such a body still fails JSON.parse as it did before.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const port = Number(process.env.PORT || 4173);
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};
const allowed = new Set([
  "index.html",
  "app.js",
  "shell-ui.js",
  "page-io.js",
  "market-page.js",
  "watch-editor.js",
  "theme-editor.js",
  "holdings-page.js",
  "evolution-page.js",
  "mode-page.js",
  "mode-words.js",
  "review-page.js",
  "news-page.js",
  "memory-page.js",
  "cycle-view.js",
  "evolution-views.js",
  "market-defaults.js",
  "core-sector-ui.js",
  "cycle-review-ui.js",
  "cycle-review-data.js",
  "analysis-ui.js",
  "workbench.css",
  "legacy-modules.css",
  "favicon.svg",
]);
/**
 * Stock names from market.quotes, asked at most 20 codes at a time. A failed
 * ask ends the lookup with the names found so far; the themes service puts
 * the code in place of any name not found. A quote without data carries its
 * code as the name (market-service.mjs), so a name equal to the code is not found.
 */
export function createNameResolver(market) {
  return async (symbols) => {
    const names = new Map();
    try {
      for (let start = 0; start < symbols.length; start += 20) {
        const { quotes } = await market.quotes(symbols.slice(start, start + 20));
        for (const { symbol, name } of quotes)
          if (typeof name === "string" && name.trim() && name !== symbol) names.set(symbol, name);
      }
    } catch {
      // Names are a convenience: what was found is kept, the codes stand in for the rest.
    }
    return names;
  };
}
export function createWorkbenchServer({
  market,
  coreSectors,
  // Reads one symbol's daily bars from the source, for the market and sector
  // services the server builds itself. Left out, it is the real source behind
  // the machine's one gate, with Sina behind its own gate when that fails (see below).
  readDailyBars,
  analysis,
  store,
  cache,
  holdings,
  // The 记忆 tab: the book, its cards and the owner's rules (memory-service.mjs).
  memory,
  watchlist,
  themes,
  strongest,
  // The mode tab's 观察到的市场 and 周期理解 (cycle-service.mjs).
  cycle,
  // Eastmoney's pool pages: `up` the limit-up pool by day, `market` the
  // limit-down, 炸板 and yesterday's-limit-up pools. Every request the server
  // makes to them goes through one gate (eastmoney-gate.mjs).
  poolFetchers = EASTMONEY_POOLS,
  // The second source behind them (Tonghuashun's pool pages), asked only when
  // Eastmoney fails or its gate holds the ask, through a gate of its own. Left
  // out, it is Tonghuashun's when the pools are Eastmoney's own and none when
  // they were handed in (a test's never reach the network this way).
  backupPoolFetchers = poolFetchers === EASTMONEY_POOLS ? { up: fetchThsLimitUpPool, market: fetchThsMarketPool } : null,
  board,
  // The closed days' pools behind the market page's tracks (role-days.mjs).
  // Left out, they are asked of Tonghuashun through its gate when there is a
  // second pool source, and kept in the cache directory; without one, none.
  roleDays,
  review,
  // The new words after the close (new-words-service.mjs). Left out, the
  // server builds it: the 开盘啦口径 reasons through the zzshare gate, kept in
  // the cache directory, the runs in the data directory.
  newWords,
  // Whether the new words' timer runs with the server (starts when it listens,
  // stops when it closes). Off unless asked for, so a server built in a test
  // never asks zzshare on its own.
  autoNewWords = false,
  // The lines (line-service.mjs) and the naming model's cap and switch
  // (line-model.mjs). Left out, the server builds them on the workbench's data.
  lines,
  lineModel,
  // The "who leads" answers kept (line-answers.mjs). Left out, the server
  // keeps them in the data directory (line-answers.jsonl).
  answers,
  // Whether the lines ledger is started from the theme list when the server
  // listens (a no-op once it has records). Off unless asked for, so a server
  // built in a test never writes a ledger on its own.
  bootLines = false,
  // Where the naming model's runs go (one folder a run, deleted after 45
  // days): a folder of its own.
  linesRunDir = LINES_RUN_DIR,
  mode,
  // The evolution tab's 今天 and 改动 (evolution-service.mjs).
  evolutionPages,
  // The news tab (news-service.mjs).
  news,
  // The readers the news service asks (flash, announcements, posts); left out,
  // the real ones. A test hands in stand-ins.
  newsFetchers,
  // Whether the news service pulls on its own timer once the server listens.
  autoNews = false,
  // Where the owner's evolution ledger is: { store, namespace }, or null for
  // none. Left out, the environment says (LUNHUI_EVOLUTION_STORE).
  evolution,
  // Whether the daily review's timer runs with the server: it starts when the
  // server listens and stops when it closes. Off unless asked for, so a server
  // built in a test never reviews on its own.
  autoReview = false,
  // The extensions the news inbox answers: this repo's own (its id comes from
  // the folder it is loaded from), plus any listed in LUNHUI_NEWS_EXTENSION_IDS
  // (comma-separated) for a copy loaded from somewhere else.
  newsExtensionIds = [
    unpackedExtensionId(NEWS_EXTENSION_FOLDER),
    ...String(process.env.LUNHUI_NEWS_EXTENSION_IDS ?? "").split(",").map((id) => id.trim()).filter((id) => /^[a-p]{32}$/.test(id)),
  ],
  // Whether the mode service watches today's resting orders with the server
  // (a quote look a minute in the session, for 纠错对不对). Off unless asked for.
  watchSignals = false,
  // The backup way to Xueqiu (xueqiu-chrome.mjs): reads, every half hour,
  // through the debugging port of a Chrome of its own the owner opened with
  // scripts/xueqiu-chrome.sh. Off unless asked for; when asked for and that
  // Chrome is not open, it does nothing.
  xueqiuChrome = false,
  // The looks at the market (market-looks.mjs): the mode tab's days, each
  // day's looks, and the owner's 刷新.
  looks,
  // Whether the workbench looks at the market by itself at the key times
  // (9:25, 10:00, 11:30, 14:30, the close) while the server runs: the schedule
  // starts when it listens and stops when it closes. Off unless asked for.
  keyLooks = false,
  // The paper account (paper-account.mjs) and its quote watch
  // (quote-watcher.mjs). Left out, the server builds them on first use: the
  // account on paper-account.jsonl in the data directory, the watch reading
  // Tencent's five levels and keeping its tape in the cache directory's tape/.
  paper,
  quoteWatcher,
  // Whether the quote watch runs with the server (starts when it listens,
  // stops when it closes). Off unless asked for, so a server built in a test
  // never asks Tencent on its own.
  paperWatch = false,
  // While the watch runs: every tapeAdditionsEveryMs, the codes this returns
  // (or resolves to) are added to the tape list (an isolated copy's recording).
  tapeAdditions = null,
  tapeAdditionsEveryMs = 600_000,
  // The plan (stage 2): the model's rounds (plan-model.mjs; left out, built on the
  // data directory with LUNHUI_PLAN_MODEL as its switch, sharing the model lane
  // with the naming and answers). Whether the four rounds are scheduled with the
  // server (start when it listens, stop when it closes): off unless asked for,
  // so a server built in a test never runs a round on its own.
  planModel,
  planRounds = false,
  // Where the plan rounds' runs go (one folder a run, deleted after 45 days).
  plansRunDir = PLANS_RUN_DIR,
  // The timers the rounds' schedule uses ({ setTimeout, clearTimeout }); a test hands in its own.
  planTimers = globalThis,
  // How the models (naming, answers, plan) find the Codex configuration; a test hands in its own.
  configureModel = loadAnalysisConfiguration,
  getPhase = getWorkbenchPhase,
  // The clock of the workbench routes: the session's phase, and the holdings
  // and strongest-list services the server builds itself. Tests set it so they
  // do not depend on the wall clock.
  now = () => new Date(),
  listenPort = port,
} = {}) {
  // Every daily-bar read of this server (the theme board's, a leader's daily
  // K, an analysis run's) goes through one gate: the source cuts the machine
  // off when the reads add up, whoever made them. The gate's count is kept in
  // the machine's cache directory whatever `cache` is, so a second workbench
  // started beside this one counts with it. Built at the first read.
  // When Tencent fails or its gate holds the read, the same bars are read
  // from Sina, counted by a gate of its own (kept beside Tencent's).
  let dailyGate, sinaRead;
  readDailyBars ??= createDailyBarReader({
    primary: (symbol) => {
      dailyGate ??= createDailyBarGate({ state: gateStateIn(() => createStore({ dir: resolveCacheDir() })) });
      return fetchDailyBars(symbol, { gate: dailyGate });
    },
    backup: (symbol) => {
      sinaRead ??= createSinaDailyReader({
        gate: createDailyBarGate({ state: gateStateIn(() => createStore({ dir: resolveCacheDir() }), "sina-daily-gate.json") }),
      });
      return sinaRead(symbol);
    },
  });
  market ??= createMarketService({ fetchDailyBarsImpl: readDailyBars });
  analysis ||= createAnalysisService({ market });
  // Built on first use, so constructing the server reads and writes nothing.
  const workbenchStore = () => (store ??= createStore({ dir: resolveDataDir() }));
  const holdingsService = () =>
    (holdings ??= createHoldingsService({ store: workbenchStore(), market, now }));
  const memoryService = () =>
    (memory ??= createMemoryService({ store: workbenchStore(), now }));
  const watchlistService = () =>
    (watchlist ??= createWatchlistService({ store: workbenchStore() }));
  const themesService = () =>
    (themes ??= createThemesService({
      store: workbenchStore(),
      resolveNames: createNameResolver(market),
    }));
  // Eastmoney stops answering this machine when it is asked too often: the
  // pool requests go one at a time, three a minute at most, and after any
  // failure every one waits ten minutes. Like the daily-bar gate, its count is
  // kept in the machine's cache directory, so a restart or a second workbench
  // does not start it again.
  const poolGate = createPoolGate({ now, state: poolGateStateIn(() => createStore({ dir: resolveCacheDir() })) });
  // Tonghuashun behind Eastmoney, with the same limits in a gate of its own;
  // it gives no industries, so Eastmoney's are kept for it (pool-industries.json).
  // One gate for every ask to Tonghuashun: the second source's, and the
  // tracks' asks for a closed day's pools.
  const thsGate = backupPoolFetchers && createPoolGate({ now, name: "同花顺", state: poolGateStateIn(() => createStore({ dir: resolveCacheDir() }), "ths-pool-gate.json") });
  const poolSources = backupPoolFetchers && createPoolSources({
    primary: { ...poolFetchers, gate: poolGate },
    backup: { ...backupPoolFetchers, gate: thsGate },
    industries: createIndustryBook({ getStore: () => createStore({ dir: resolveCacheDir() }) }),
    quotes: (symbols) => fetchQuotes(symbols),
    now,
  });
  const gatedUpPool = poolSources ? poolSources.up : (dateYmd) => poolGate.run(() => poolFetchers.up(dateYmd));
  const gatedMarketPool = poolSources ? poolSources.market : (kind, dateYmd) => poolGate.run(() => poolFetchers.market(kind, dateYmd));
  const strongestService = () => (strongest ??= createStrongestService({ now, fetchPoolImpl: gatedUpPool }));
  // Reads the day's pools and the indices; it keeps nothing on disk.
  const cycleService = () =>
    (cycle ??= createCycleService({
      strongest: strongestService(), market, now, getPhase,
      gate: poolSources ?? poolGate, fetchPoolImpl: gatedMarketPool, fetchUpPoolImpl: gatedUpPool,
    }));
  // The daily review reads the limit-up pool itself, for the day it reviews;
  // the lines service groups it and keeps the theme list in step with the lines.
  const reviewService = () =>
    (review ??= createDailyReviewService({
      store: workbenchStore(),
      fetchPoolImpl: gatedUpPool,
      themes: themesService(),
      lines: lineService(),
      // Its looks during the session read the pool through the same service
      // as the page's 最强行业, so the two share one request window.
      strongest: strongestService(),
      now,
      time: parseReviewTime(process.env.LUNHUI_REVIEW_TIME),
    }));
  // Whether a code is a ChiNext or STAR stock on one of the themes' lists:
  // the daily K is shown for it, though the rest of the market API keeps to
  // the main board. Main-board codes go the old way.
  const isListedStock = (value) => {
    const symbol = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!isSectorStockSymbol(symbol) || /^(?:sh60|sz00)/.test(symbol)) return false;
    try {
      return themesService().list().some((theme) =>
        [...theme.cores, ...theme.followers].some((stock) => stock.symbol === symbol));
    } catch {
      return false; // a list that cannot be read admits nothing beyond the main board
    }
  };
  // Daily bars are kept apart from the owner's files: reading the board saves
  // them, and a GET must never create the data directory.
  const cacheStore = () => (cache ??= createStore({ dir: resolveCacheDir() }));
  // The sector board follows the editable theme list, read at each snapshot.
  coreSectors ??= createCoreSectorService({
    groups: () => themesService().list(),
    barCache: barCacheIn(cacheStore),
    fetchDailyBarsImpl: readDailyBars,
  });
  // The mode tab: the plan read from the evolution ledger, and the owner's
  // corrections, kept in the data directory. It only ever reads the ledger.
  // One reader for the ledger, shared by the mode tab and the evolution tab.
  const evolutionLedger = createEvolutionLedger();
  const modeService = () =>
    (mode ??= createModeService({
      store: workbenchStore(),
      market,
      now,
      getPhase,
      ledger: evolutionLedger,
      ...(evolution === undefined ? {} : { evolution }),
    }));
  // Every look goes through the cycle service and the Eastmoney gate; a
  // complete key look is handed to the mode, which switches a plan in force.
  const marketLooks = () =>
    (looks ??= createMarketLooks({
      store: workbenchStore(), cycle: cycleService(), market, fetchUpPool: gatedUpPool,
      judge: (record) => modeService().judge(record), current: (date) => modeService().modeNow(date), now, getPhase,
      // While the tape records, a key look's limit-up and 炸板 pools join the tape list (limit-ups first).
      seen: (record, { members, brokenMembers }) => {
        if (paperWatch && paperTapeOn) paperWatcher().addToTape([...(members ?? []), ...(brokenMembers ?? [])]);
      },
    }));
  // The paper account: started at first use, so a ledger with nothing in it
  // opens itself then (plan rule 25). It never reads the owner's trades.jsonl.
  // The 炸板 counts come from the strongest list, three minutes old at most.
  // The plan's executor sits on its hooks (triggers, entryHolds, planCancel):
  // with no plan in force it hands in nothing and cancels nothing.
  let paperStarted = false;
  const paperAccount = () => {
    paper ??= createPaperAccount({
      store: workbenchStore(), now, pool: { facts: paperPoolFacts }, log: (line) => console.log(line), ...planHooks(),
    });
    if (!paperStarted) {
      // Marked first: the executor's calls back into the account must not start it twice.
      paperStarted = true;
      paper.start();
    }
    return paper;
  };
  // For each code: its 炸板 count and whether it is in today's limit-up pool;
  // nothing when the pool shown is not today's fresh, whole one.
  async function paperPoolFacts(symbols) {
    const facts = new Map();
    const pool = await strongestService().snapshot({ maxAgeMs: PAPER_POOL_MAX_AGE_MS });
    // A pool cut off at one page cannot say a code is not in it.
    if ((pool.state !== "ok" && pool.state !== "empty") || pool.truncated) return facts;
    const members = new Map(pool.groups.flatMap((group) => group.members).map((member) => [member.symbol, member]));
    for (const symbol of symbols) {
      const member = members.get(symbol);
      facts.set(symbol, member ? { brokenCount: member.brokenCount, inUpPool: true } : { brokenCount: null, inUpPool: false });
    }
    return facts;
  }
  // LUNHUI_PAPER_TAPE=on records the tape list besides the account's own codes
  // (plan decision 10); the account's own codes are always on the tape, which
  // a restart rebuilds the day from.
  const paperTapeOn = process.env.LUNHUI_PAPER_TAPE === "on";
  const paperWatcher = () =>
    (quoteWatcher ??= createQuoteWatcher({
      account: paperAccount(),
      fetchText: fetchQuoteText,
      tape: createTape({ dir: join(resolveCacheDir(), "tape") }),
      now,
      recordOnly: paperTapeOn,
      previousUp: limitUpsBefore,
      cores: () => themesService().list().flatMap((theme) => theme.cores ?? []).map((core) => core.symbol),
      log: (line) => console.log(line),
    }));
  // The trading day before `date`: its limit-ups with their streaks, as its 15:00 look kept them.
  function limitUpsBefore(date) {
    const previous = previousTradingDates(date, 1)[0];
    if (!previous) return [];
    const kept = readLooks(workbenchStore(), previous).records.findLast((record) => record.keyTime === "15:00" && Array.isArray(record.members));
    return kept ? kept.members.map(({ symbol, streak }) => ({ symbol, streak })) : [];
  }
  // Adds what tapeAdditions gives to the tape list; one call at a time.
  let addingToTape = false;
  async function addToPaperTape() {
    if (addingToTape) return;
    addingToTape = true;
    try {
      const symbols = await tapeAdditions();
      if (Array.isArray(symbols) && symbols.length) paperWatcher().addToTape(symbols);
    } catch (error) {
      console.error(`录带子的名单没加上：${error?.message ?? error}`);
    } finally {
      addingToTape = false;
    }
  }
  // Reads the ledger the mode tab reads (the drill's while one is on).
  const evolutionService = () =>
    (evolutionPages ??= createEvolutionService({ mode: modeService(), ledger: evolutionLedger, market, store: workbenchStore(), now }));
  // A closed day's pools, asked by date of Tonghuashun (it keeps past days;
  // Eastmoney's gate is left to the session's own asks).
  const roleDayBook = () =>
    (roleDays ??= createDayBook({
      getStore: cacheStore,
      fetchDay: backupPoolFetchers
        ? (kind, dateYmd) => thsGate.run(() => (kind === "up" ? backupPoolFetchers.up(dateYmd) : backupPoolFetchers.market(kind, dateYmd)))
        : null,
      now,
      log: (line) => console.log(line),
    }));
  // Today's limit-up reasons, asked by date of Tonghuashun through its gate
  // (only while a stock still has none, five minutes apart at least) and kept
  // in the cache directory. Without a second pool source, none are asked.
  let reasonBook;
  const lineReasons = () =>
    (reasonBook ??= createReasonBook({
      getStore: cacheStore,
      fetchReasons: backupPoolFetchers
        ? (dateYmd) => thsGate.run(() => backupPoolFetchers.up(dateYmd)).then((pool) => pool.stocks)
        : null,
      now,
    }));
  // The naming model: on unless LUNHUI_LINES_MODEL says off. A value that
  // cannot be read turns it off (and says so) rather than stopping the server.
  let modelOn;
  const linesModelOn = () => {
    if (modelOn !== undefined) return modelOn;
    try {
      modelOn = parseLinesModelSwitch(process.env.LUNHUI_LINES_MODEL);
    } catch (error) {
      console.error(`${error.message}模型先关着。`);
      modelOn = false;
    }
    return modelOn;
  };
  // The neighbours and the day's other tags for the namer (line-neighbors.mjs):
  // on unless LUNHUI_LINES_NEIGHBORS says off; a value that cannot be read turns them off.
  let neighborsOn;
  const linesNeighborsOn = () => {
    if (neighborsOn !== undefined) return neighborsOn;
    try {
      neighborsOn = parseNeighborsSwitch(process.env.LUNHUI_LINES_NEIGHBORS);
    } catch (error) {
      console.error(`${error.message}相近标签先关着。`);
      neighborsOn = false;
    }
    return neighborsOn;
  };
  // One model run at a time, whoever asks: the naming, the answers and the
  // plan rounds share this lane (model-lane.mjs).
  let lane;
  const modelLane = () => (lane ??= createModelLane({ now }));
  const lineModelService = () =>
    (lineModel ??= createLineModel({
      store: workbenchStore(), directory: linesRunDir, enabled: linesModelOn(), now, log: (line) => console.log(line),
      lane: modelLane(), configure: configureModel,
    }));
  // What the namer reads besides the pool: the KOLs' posts and the flashes
  // the news tab already holds (nothing is fetched, nobody's tracked list is
  // read), and the text of the owner's rules in force. A flash is kept only
  // when it mentions a theme's name, a line's name or tag, or a candidate's
  // tag: flashes kept because they name a held stock stay out. Only these
  // fields are handed on; the holdings, trades and cash never are.
  const namerNews = async (date, { candidates } = {}) =>
    namerNewsOf(newsService().kept(), namerWordsOf(themesService().list(), lineService().state(), candidates));
  const namerRules = async () => {
    const memory = memoryService();
    const rules = typeof memory.rules === "function" ? memory.rules() : memory.view().rules;
    return (rules ?? []).map((rule) => rule?.text).filter((text) => typeof text === "string");
  };
  // The names of the stocks on each line's themes (merges followed), for the
  // namer: the theme list as the owner keeps it, nothing of the holdings.
  const namerMembers = (state) => lineMembersOf(themesService().list(), state);
  // The "who leads" answers, one a line a day, in the data directory.
  const answerBook = () => (answers ??= createAnswerBook({ store: workbenchStore(), now, newId: randomUUID }));
  // The stage the last key look of a day judged, from the look log.
  const stageOfDay = (date) => closingOf(readLooks(workbenchStore(), date).records)?.stage ?? null;
  // The answerer of a closed day: the board's facts, the kept flashes, the
  // who-leads judgment and the owner's rules; nothing of the holdings. Only
  // while LUNHUI_LINES_MODEL is not off.
  const lineAnswerer = () => createAnswerer({
    model: lineModelService(),
    // Built at the first answer, not with the lines service.
    // A line no theme is linked to is answered from the pools alone (lineFactsOf).
    board: { factsOf: (input) => boardService().factsOf(input), lineFactsOf: (input) => boardService().lineFactsOf(input) },
    lines: () => lineService(),
    book: answerBook,
    archive: { find: (query) => flashArchive().find(query) },
    judgment: () => readWhoLeads(),
    rules: namerRules,
    stageOf: stageOfDay,
    // The live lines as of `date`: the day records up to it.
    liveLines: (date) => {
      const records = new Map([...roleDayBook().days()].filter(([day]) => day <= date));
      return liveLinesOf({ state: lineService().state(), records, dates: [...records.keys()].sort() });
    },
    wordsOf: (themeId) => themesService().list().find((theme) => theme.id === themeId)?.reasonWords ?? [],
    nameOf: (symbol, date) => roleDayBook().days().get(date)?.up?.[symbol]?.n ?? null,
    // The closed day must be in the day book with its reasons before any model is asked.
    dayBook: roleDayBook(),
    log: (line) => console.log(line),
  });
  // A closed day's Tonghuashun reasons for the new words: the day book's, else
  // the day's reason book (pool-reasons.json: tags only, no names) while it is
  // still that day's; null when neither has it.
  function thsDayOf(date) {
    const kept = roleDayBook().days().get(date);
    if (kept?.reasons === true) return kept;
    try {
      const book = cacheStore().readJson("pool-reasons.json", null);
      if (book?.v !== 1 || book.date !== date || !isPlainObject(book.reasons)) return null;
      const up = {};
      for (const [symbol, tags] of Object.entries(book.reasons))
        if (Array.isArray(tags) && tags.length) up[symbol] = { s: 1, f: null, n: null, r: tags.filter((tag) => typeof tag === "string").join("+") };
      return { up, totals: { up: Object.keys(up).length }, reasons: true };
    } catch {
      return null;
    }
  }
  // At most this long for the day book to fetch a closed day before the new words run without it.
  const DAY_BOOK_WAIT_MS = 150_000;
  const newWordsService = () =>
    (newWords ??= createNewWordsService({
      store: workbenchStore(),
      getCacheStore: cacheStore,
      // Every ask to zzshare goes through this one gate, kept in the cache directory.
      gate: createZzshareGate({ now, state: zzshareGateStateIn(cacheStore) }),
      archive: createKplArchive({ getStore: cacheStore, now }),
      thsOf: thsDayOf,
      // The day book fetches the closed day's Tonghuashun pools (through its gate) before a run.
      beforeRun: (date) => Promise.race([
        Promise.resolve(roleDayBook().fill([date])),
        new Promise((done) => setTimeout(done, DAY_BOOK_WAIT_MS).unref?.()),
      ]),
      generic: () => [...lineService().state().generic.values()],
      reviewDueAt: (date) => reviewService().dueAt?.(date) ?? null,
      now,
    }));
  // One lines service per server, on lines.jsonl in the data directory.
  const lineService = () => {
    if (lines) return lines;
    const namer = createNamer({
      model: lineModelService(),
      lines: () => lineService(),
      news: namerNews,
      rules: namerRules,
      recent: (date, state) => recentLimitUps({ dayBook: roleDayBook(), date, state }),
      members: namerMembers,
      log: (line) => console.log(line),
    });
    return (lines = createLineService({
      store: workbenchStore(), themes: themesService(), reasons: lineReasons(), dayBook: roleDayBook(),
      now, log: (line) => console.log(line), namer, answers: answerBook(),
      answerer: linesModelOn() ? lineAnswerer() : null,
      wide: linesNeighborsOn(),
      // The day's new words after the close, for the closing round (the run before the morning's).
      newWordsOf: (date) => newWordsService().closeInputOf(date),
      // During the session, Tonghuashun's new words of each look's pool: only shown.
      hint: (input) => newWordsService().intradayOf(input),
      // Whether a day's close was already handed over before this start (the plan's close round).
      reviewSaved: (date) => reviewService().reviewOf(date).review !== null,
    }));
  };
  // The lines as the page shows them: merged-away lines left out, each with
  // its tags and the themes linked to it (merges followed). A link stays in
  // the ledger after its theme is retired or deleted; only themes still on
  // the list are shown.
  function linesView() {
    const state = lineService().state();
    const listed = new Set(themesService().list().map((theme) => theme.id));
    const live = [...state.lines.values()].filter((line) => line.mergedInto === null);
    const tagsOf = new Map(live.map((line) => [line.id, []]));
    for (const bound of state.tags.values()) tagsOf.get(lineOf(state, bound.lineId)?.id)?.push(bound.tag);
    const themesOf = new Map(live.map((line) => [line.id, []]));
    for (const [id, link] of state.themes)
      if (listed.has(id)) themesOf.get(lineOf(state, link.lineId)?.id)?.push({ id, owner: link.owner });
    return {
      lines: live.map(({ id, name, catalyst, pending }) => ({ id, name, catalyst, pending, tags: tagsOf.get(id), themes: themesOf.get(id) })),
      model: lineModelService().status(),
    };
  }
  // What the new words of `date` are read against: the list and the ledger as
  // they are now, what the model made of each word, whether the day's closing
  // round was made (its review is saved) and when it is due (Beijing HH:MM).
  function wordsContext(date, handed) {
    let due = null;
    try {
      const at = reviewService().dueAt?.(date);
      if (Number.isFinite(at)) due = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
    } catch { /* no time said */ }
    const lines = lineService();
    // A word whose theme found no room names the two agent themes longest without a limit-up.
    let spare = [];
    try {
      spare = typeof lines.spareThemes === "function" ? lines.spareThemes(date) ?? [] : [];
    } catch (error) {
      console.error(`${date} 可删的题材没算出来：${error?.message ?? error}`);
    }
    return { themes: themesService().list(), state: lines.state(), origins: typeof lines.wordOrigins === "function" ? lines.wordOrigins() : new Map(), handed, due, spare };
  }
  // The market line's new words: of the day the line shows (the session's
  // look, else the latest review), { date, line }; null without one.
  function withNewWords(state) {
    const date = [state?.live?.date, state?.review?.date].find((d) => typeof d === "string" && isRealDate(d));
    if (!date) return { ...state, newWords: null };
    try {
      const service = newWordsService();
      const line = typeof service.lineOf === "function" ? service.lineOf(date, wordsContext(date, state?.review?.date === date)) : null;
      return { ...state, newWords: line ? { date, line } : null };
    } catch (error) {
      console.error(`${date} 的盘后新词那半句没读出来：${error?.message ?? error}`);
      return { ...state, newWords: null };
    }
  }
  // How the model's runs about trading day `date` went (line-model.mjs
  // roundsOf), or null when that cannot be said: the reviews answer without it.
  function roundsOn(date) {
    try {
      const model = lineModelService();
      return typeof model.roundsOf === "function" ? model.roundsOf(date) : null;
    } catch (error) {
      console.error(`模型 ${date} 的轮数没读出来：${error?.message ?? error}`);
      return null;
    }
  }
  // The review's state with how the model's runs went on the days its line
  // may show (the session's look, the latest review): { enabled, rounds: { date: … } },
  // null when that cannot be said.
  function withModelRounds(state) {
    const days = [...new Set([state?.live?.date, state?.review?.date].filter((date) => typeof date === "string" && isRealDate(date)))];
    let model = null;
    try {
      const rounds = {};
      for (const date of days) {
        const found = roundsOn(date);
        if (found === null) throw new Error("no rounds");
        rounds[date] = found;
      }
      model = { enabled: lineModelService().status().enabled, rounds };
    } catch {
      model = null;
    }
    return { ...state, model };
  }
  const boardService = () =>
    (board ??= createMarketBoardService({
      themes: themesService(),
      coreSectors,
      market,
      holdings: holdingsService(),
      watchlist: watchlistService(),
      mode: modeService(),
      strongest: strongestService(),
      dayBook: roleDayBook(),
      // The stage the last key look of a day judged, from the look log.
      stageOf: stageOfDay,
      // The line a theme is linked to (merges followed), its tags and who looks after the theme; null when unreadable.
      lineOf: boardLineOf,
      // The kept flash headlines: the news service's own archive.
      headlines: (query) => flashArchive().find(query),
      answerOf: boardAnswerOf,
      now,
    }));
  // A theme's line's newest answer, and why its round failed on the last
  // closed day the answer round ran for, when it did and has no answer that
  // day; null without a line. Keyed on that day, not the board's today, so the
  // failure stays shown in the next session until a newer answer or round.
  function boardAnswerOf(themeId) {
    const line = boardLineOf(themeId);
    if (!line) return null;
    const book = answerBook();
    return { latest: book.latest(line.id), failed: book.failedLastRound(line.id) };
  }
  function boardLineOf(themeId) {
    try {
      const state = lineService().state();
      const link = state.themes.get(themeId);
      const line = link ? lineOf(state, link.lineId) : null;
      if (!line) return null;
      const tags = lineTagsOf(state).get(line.id) ?? [];
      // Who looks after the theme in the ledger: "owner" or "agent".
      return { id: line.id, name: line.name, tagKeys: new Set(tags.map((item) => item.key)), tags: tags.map((item) => item.tag),
        lineWords: tags.filter((item) => item.match === "word").map((item) => item.tag), owner: link.owner };
    } catch {
      return null;
    }
  }
  // Who the news tab follows: the holdings, the watchlist and today's real
  // signals by code (their announcements are asked for by code), and every
  // theme's name and member names as words a flash may mention. Each part that
  // cannot be read is left out; names missing are asked of the quotes.
  const sixDigitSymbol = /^(sh|sz)\d{6}$/;
  async function trackedForNews() {
    const bySymbol = new Map();
    const words = new Set();
    const themes = [];
    const add = (symbol, name, why) => {
      if (typeof symbol !== "string" || !sixDigitSymbol.test(symbol)) return;
      const entry = bySymbol.get(symbol) ?? { symbol, name: null, why: [] };
      if (!entry.name && typeof name === "string" && name.trim() && name !== symbol) entry.name = name.trim();
      if (!entry.why.includes(why)) entry.why.push(why);
      bySymbol.set(symbol, entry);
    };
    try {
      for (const position of (await holdingsService().view()).positions ?? []) add(position.symbol, position.name, "持仓");
    } catch { /* the holdings are left out */ }
    try {
      for (const symbol of (await watchlistService().list()).symbols) add(symbol, null, "自选");
    } catch { /* the watchlist is left out */ }
    try {
      const today = await modeService().signals();
      // A drill's signals are made up: nothing is asked about them.
      if (today.quoteState !== "drill") for (const signal of today.signals) add(signal.code, signal.name, "信号");
    } catch { /* the signals are left out */ }
    try {
      for (const theme of themesService().list()) {
        words.add(theme.name);
        themes.push(theme.name);
        for (const member of [...(theme.cores ?? []), ...(theme.followers ?? [])])
          if (typeof member?.name === "string" && member.name.length >= 2) words.add(member.name);
      }
    } catch { /* the themes are left out */ }
    try {
      for (const found of liveLinesTracked()) {
        for (const word of found.words) words.add(word);
        for (const [symbol, name] of found.stocks) add(symbol, name, "线");
      }
    } catch { /* the lines are left out */ }
    const unnamed = [...bySymbol.values()].filter((entry) => !entry.name).map((entry) => entry.symbol);
    if (unnamed.length) {
      const names = await createNameResolver(market)(unnamed);
      for (const symbol of unnamed) bySymbol.get(symbol).name = names.get(symbol) ?? null;
    }
    return { symbols: [...bySymbol.values()], words: [...words], themes };
  }
  // The live lines (at most 8, the most limit-ups on the last day read first),
  // each with its words (name, bound tags, the names of what it limited up in
  // its last 3 days read, 20 at most) and those stocks by code. Read from the
  // lines ledger and the kept day records; anything unreadable throws.
  function liveLinesTracked() {
    const records = roleDayBook().days();
    return liveLinesOf({ state: lineService().state(), records, dates: [...records.keys()].sort() });
  }
  // Every flash headline kept by day: one archive, written by the news service, read by the board.
  let archive;
  const flashArchive = () => (archive ??= createFlashArchive({ getStore: cacheStore, now }));
  const newsService = () =>
    (news ??= createNewsService({
      cache: cacheStore(),
      store: workbenchStore(),
      fetchers: newsFetchers,
      archive: flashArchive(),
      log: (line) => console.log(line),
      tracked: trackedForNews,
      now,
      getPhase,
      xueqiuChrome: () => backupChrome?.status() ?? null,
    }));
  const backupChrome = xueqiuChrome
    ? createXueqiuChrome({
        uids: () => readSettings(workbenchStore()).kols.map(xueqiuUid).filter(Boolean),
        ingest: (payload, options) => newsService().ingest(payload, options),
      })
    : null;
  // A holding's reminders, with the 注意 announcements the news tab has already read.
  async function holdingsWithNews() {
    const view = await holdingsService().view();
    if (!Array.isArray(view?.positions) || !view.positions.length) return view;
    let notes;
    try {
      notes = newsService().attentionFor(view.positions.map((position) => position.symbol));
    } catch {
      return view;
    }
    return {
      ...view,
      positions: view.positions.map((position) =>
        notes.has(position.symbol) ? { ...position, reminders: [...(position.reminders ?? []), ...notes.get(position.symbol)] } : position),
    };
  }
  // ---- The plan (stage 2: plan-*.mjs) ----
  // One plans' ledger (paper-plans.jsonl) for the executor, the rounds and the
  // page; its readers start it at first use (no read at construction).
  let plans = null;
  const planBook = () => (plans ??= createPlanBook({ store: workbenchStore(), now }));
  const openPlanBook = () => {
    const book = planBook();
    try {
      book.readable();
    } catch {
      book.start();
    }
    return book;
  };
  // The executor on the paper account's hooks. It calls the account only from
  // its hooks and the owner's void, never while either is being built.
  let executor = null;
  const planExecutor = () =>
    (executor ??= createPlanExecutor({ book: planBook(), account: () => paperAccount(), now, log: (line) => console.log(line) }));
  // The hooks of the account's last good look (bookOf, openOf): the auction
  // round's opens and the other rounds' last closes are read from them.
  let lastHooks = null;
  function planHooks() {
    const hooks = planExecutor();
    return {
      triggers: {
        symbols: () => hooks.triggers.symbols(),
        intents: (ctx) => {
          if (typeof ctx?.bookOf === "function") lastHooks = ctx;
          return hooks.triggers.intents(ctx);
        },
        placed: (intent, result) => hooks.triggers.placed(intent, result),
      },
      entryHolds: (ctx) => hooks.entryHolds(ctx),
      planCancel: (order, ctx) => hooks.planCancel(order, ctx),
    };
  }
  // The plan rounds' model: on unless LUNHUI_PLAN_MODEL says off; a value that
  // cannot be read turns it off (and says so) rather than stopping the server.
  let planOn;
  const planModelOn = () => {
    if (planOn !== undefined) return planOn;
    try {
      planOn = parsePlanModelSwitch(process.env.LUNHUI_PLAN_MODEL);
    } catch (error) {
      console.error(`${error.message}预案的模型先关着。`);
      planOn = false;
    }
    return planOn;
  };
  const planModelService = () =>
    (planModel ??= createPlanModel({
      store: workbenchStore(), directory: plansRunDir, lane: modelLane(), enabled: planModelOn(),
      configure: configureModel, now, log: (line) => console.log(line),
    }));
  // The book's paragraphs (all their ids, for the check of a plan's P-numbers —
  // preflight S20 — and the ones the evidence carries), read once.
  let lunhuiBook = null;
  function lunhuiParagraphs() {
    if (lunhuiBook) return lunhuiBook;
    const list = JSON.parse(readFileSync(join(LUNHUI_DIR, "paragraphs.json"), "utf8"));
    if (!Array.isArray(list)) throw new Error("书的段落文件格式不对");
    return (lunhuiBook = { ids: list.map((p) => p?.id).filter(isFilledText), paragraphs: bookParagraphs(list) });
  }
  function planBookIds() {
    try {
      return lunhuiParagraphs().ids;
    } catch (error) {
      console.error(`书的段落号没读出来，预案里的段落号只认证据里的：${error?.message ?? error}`);
      return [];
    }
  }
  let rounds = null;
  const planRoundsService = () =>
    (rounds ??= createPlanRounds({
      model: planModelService(),
      book: planBook(),
      executor: planExecutor(),
      evidence: planEvidence,
      closeSettled: (date) => lineService().closeSettled(date),
      reviewed: (date) => planExecutor().state(date).reviewed,
      now,
      timers: planTimers,
      auctionOn: process.env.LUNHUI_PLAN_AUCTION !== "off",
      bookIds: planBookIds(),
      log: (line) => console.log(line),
    }));

  // The cards of the emotion cycle for `stage` and the stages either side of
  // it (the memory tab's order, round the cycle); a card file not yet
  // reviewed by the owner marks each card draft.
  function cardsAround(stage) {
    const file = JSON.parse(readFileSync(join(LUNHUI_DIR, "cards", "emotion-cycle.json"), "utf8"));
    const cycle = MEMORY_STAGES.filter((s) => s !== ANY_STAGE);
    const at = cycle.indexOf(stage);
    if (at === -1) return [];
    const near = new Set([cycle[(at + cycle.length - 1) % cycle.length], stage, cycle[(at + 1) % cycle.length]]);
    const draft = !file?.reviewedOn;
    return (Array.isArray(file?.cards) ? file.cards : []).flatMap((card) => {
      const stages = cardStages(card, file.rows);
      if (!stages.some((s) => near.has(s))) return [];
      return [{ stages, kind: card.kind ?? null, text: card.text ?? null, sources: card.sources ?? [], ...(draft ? { draft: true } : {}) }];
    });
  }
  // A closed day's judgment and its record's readings; null-filled when the day judged nothing.
  function closeOf(date) {
    const { records } = readLooks(workbenchStore(), date);
    const closing = closingOf(records);
    if (!closing) return null;
    const record = records.findLast((r) => r.at === closing.at && r.keyTime === closing.keyTime);
    return {
      date, mode: closing.mode, stage: closing.stage, because: closing.because,
      reading: record?.snapshot?.reading ?? null, highLow: record?.snapshot?.highLow ?? null,
    };
  }
  // The lines of the closed day `date`: its themes with a line, the most
  // limit-ups that day first, one theme a line, eight at most; each member with
  // the owner's identity (the theme member's role), the model's (the line's
  // last answer) and the rules' (the lead is "领涨"). The board's facts read
  // nothing of the holdings.
  async function planLinesOf(date) {
    const facts = await boardService().factsOf({ date });
    const roles = new Map();
    for (const theme of await themesService().list())
      roles.set(theme.id, new Map([...(theme.cores ?? []), ...(theme.followers ?? [])].map((member) => [member.symbol, member.role])));
    const limitUps = (f) => f?.counts?.at(-1)?.lineUp ?? 0;
    const taken = new Set();
    const out = [];
    for (const f of (Array.isArray(facts) ? facts : []).filter((f) => isFilled(f?.line?.id)).sort((a, b) => limitUps(b) - limitUps(a))) {
      if (taken.has(f.line.id) || out.length >= MAX_LINES) continue;
      taken.add(f.line.id);
      const answer = answerBook().latest(f.line.id);
      const said = new Map((answer?.answer?.stocks ?? []).map((stock) => [stock.symbol, stock.identity]));
      const owned = roles.get(f.themeId) ?? new Map();
      const members = (f.members ?? []).map((member) => ({
        symbol: member.symbol, name: member.name ?? null, short: member.short ?? null,
        days: Array.isArray(member.days) ? member.days.slice(-MAX_CLOSES) : [],
      }));
      out.push({
        name: f.line.name || f.themeName || "",
        tags: f.line.tags ?? [],
        catalysts: f.catalysts ?? [],
        counts: (f.counts ?? []).slice(-MAX_CLOSES).map(({ date: day, read, lineUp, firstBoards, marketUp, marketDown }) => ({ date: day, read, lineUp, firstBoards, marketUp, marketDown })),
        members,
        answer: answer ? { day: answer.day, conclusion: answer.answer?.conclusion ?? null, stage: answer.answer?.stage ?? null } : null,
        identities: new Map(members.map((member) => [member.symbol, {
          owner: owned.get(member.symbol) ?? null,
          model: said.get(member.symbol) ?? null,
          rule: f.lead?.symbol === member.symbol ? "领涨" : null,
        }])),
      });
    }
    return out;
  }
  // A stock's open as the auction round reads it, from the account's last look:
  // price, change, the auction's amount (only from a 09:25–09:30 book), 一字 and its seal.
  function auctionStockOf(symbol, hooks) {
    let open = null;
    let book = null;
    try {
      open = hooks?.openOf(symbol) ?? null;
      book = hooks?.bookOf(symbol) ?? null;
    } catch { /* not read: left empty */ }
    const prev = Number.isInteger(book?.prevClose) && book.prevClose > 0 ? book.prevClose : null;
    if (!open) return { symbol, name: book?.name ?? null, openCents: null };
    return {
      symbol, name: book?.name ?? null, openCents: open.open,
      openChangePct: prev === null ? null : Math.round(((open.open - prev) * 10_000) / prev) / 100,
      auctionAmountWan: open.fromAuction === true && Number.isFinite(open.volume) ? Math.round((open.volume * open.open) / 1_000_000) : null,
      oneWord: open.oneWord === true,
      sealWan: open.oneWord === true ? Math.round((open.sealQty * open.open) / 1_000_000) : 0,
    };
  }
  const calendarDaysTo = (date, n) => Array.from({ length: n }, (_, i) => {
    const day = new Date(`${date}T12:00:00Z`);
    day.setUTCDate(day.getUTCDate() - (n - 1 - i));
    return day.toISOString().slice(0, 10);
  });

  /**
   * What a plan round reads (plan-evidence.mjs buildPlanEvidence's input), for
   * the target trading day `date`, the round started at `atIso`. Each part that
   * cannot be read is left empty and named in `missing`; the round goes on.
   * Nothing of the owner's real trading is read: not the holdings service, not
   * trades.jsonl — the account is the paper account.
   */
  async function planEvidenceInput(round, date, atIso) {
    const at = new Date(atIso);
    const { date: today } = beijing(at);
    const missing = [];
    const log = (what, error) => console.error(`预案证据（${round} ${date}）的${what}没读出来：${error?.message ?? error}`);
    const read = async (what, fn, fallback) => {
      try {
        return await fn();
      } catch (error) {
        missing.push(what);
        log(what, error);
        return fallback;
      }
    };
    const store = workbenchStore();
    // The last closed trading day: today in the close round, the one before today in the others.
    const lastClosed = await read("最近的收盘日", () => (round === "close" ? today : previousTradingDates(today, 1)[0] ?? null), null);
    if (lastClosed === null && !missing.includes("最近的收盘日")) missing.push("最近的收盘日");

    // The market: the last five closes, and today's looks in the midday round.
    const closeDates = lastClosed ? await read("最近几天的收盘", () => [lastClosed, ...previousTradingDates(lastClosed, MAX_CLOSES - 1)].reverse(), []) : [];
    const closes = [];
    for (const day of closeDates) {
      const close = await read(`${day} 的收盘`, () => closeOf(day), null);
      if (close) closes.push(close);
      else {
        if (!missing.includes(`${day} 的收盘`)) missing.push(`${day} 的收盘`);
        closes.push({ date: day, mode: null, stage: null, because: null, reading: null, highLow: null });
      }
    }
    const todayLooks = round === "midday"
      ? await read("今天的看盘", () => readLooks(store, today).records.map((record) => ({
        keyTime: record.keyTime ?? null, judged: record.judged ?? null, reading: record.snapshot?.reading ?? null,
      })), [])
      : [];

    const lines = lastClosed ? await read("线", () => planLinesOf(lastClosed), []) : [];

    // The paper account: its view (the notices are the only words of its own it keeps), the last ten closed, settings and gates.
    const account = await read("账户", () => paperAccount().view(), null);
    const closed = await read("了结", () => foldAccount(store.readLines(ACCOUNT_FILE).records).closed.slice(-MAX_CLOSED), []);

    // News: the kept flashes of the last three days naming a line, a tag, a member or a stock the account holds.
    const words = new Set();
    for (const line of lines) {
      words.add(line.name);
      for (const tag of line.tags) words.add(tag);
      for (const member of line.members) words.add(member.name);
    }
    for (const position of account?.positions ?? []) words.add(position.name);
    const news = await read("消息", () => flashArchive().find({
      dates: calendarDaysTo(today, PLAN_NEWS_DAYS), words: [...words].filter(isFilledText), max: MAX_NEWS, newest: true,
    }).map(({ time, title }) => ({ time, title })), []);

    // The rules: the owner's in full, the who-leads judgment, the cards of the stage now and either side, the book.
    const owner = await read("所有者的规矩", () => {
      const memory = memoryService();
      const rules = typeof memory.rules === "function" ? memory.rules() : memory.view().rules;
      return (rules ?? []).map((rule) => rule?.text).filter(isFilledText);
    }, []);
    const judgment = await read("判法", () => judgmentForAnswer(readWhoLeads()), null);
    const stage = todayLooks.findLast((look) => isFilledText(look.judged?.stage))?.judged.stage ?? closes.findLast((close) => close.stage)?.stage ?? null;
    let cards = [];
    if (stage) cards = await read("卡片", () => cardsAround(stage), []);
    else missing.push("卡片（阶段没读出来）");
    const book = await read("书", () => lunhuiParagraphs().paragraphs, []);

    // The auction round: the 09:25 look, the open of each stock the plan watches, today's orders, the version it revises.
    const hooks = lastHooks?.date === today ? lastHooks : null;
    let auction = null;
    if (round === "auction") {
      const look = await read("09:25 的竞价看盘", () => {
        const found = readLooks(store, today).records.findLast((record) => record.kind === "auction" && record.keyTime === "09:25");
        if (!found) throw new Error("今天没有 09:25 那一眼");
        return found.auction ?? null;
      }, null);
      const watched = await read("预案盯的股票", () => planExecutor().triggers.symbols(), []);
      const stocks = watched.map((symbol) => auctionStockOf(symbol, hooks));
      const unread = stocks.filter((stock) => stock.openCents === null).length;
      if (unread > 0) missing.push(`开盘（${unread} 只没读到）`);
      const previous = await read("盘前那一版", () => inForce(openPlanBook().day(today), at)?.plan ?? null, null);
      auction = { look, stocks, orders: account?.orders ?? [], previous };
    }
    const ownerVoided = await read("所有者作废过的", () => [...openPlanBook().day(date).voidedSymbols], []);

    // Every stock in the evidence, with its last close before the target day:
    // today's close in the close round (the quotes after the close), else the
    // account's book of today or the quote's previous close; 80 at most asked.
    const named = new Map();
    const add = (symbol, name) => {
      if (!isFilledText(symbol)) return;
      if (!named.get(symbol)) named.set(symbol, isFilledText(name) ? name : null);
    };
    for (const line of lines) for (const member of line.members) add(member.symbol, member.name);
    for (const item of [...(account?.positions ?? []), ...(account?.orders ?? [])]) add(item?.symbol, item?.name);
    for (const stock of auction?.stocks ?? []) add(stock.symbol, stock.name);
    for (const item of [...(auction?.previous?.buys ?? []), ...(auction?.previous?.holds ?? [])]) add(item?.symbol, item?.name);
    for (const symbol of ownerVoided) add(symbol, null);
    const asked = [...named.keys()].slice(0, PLAN_MAX_STOCKS);
    if (named.size > asked.length) missing.push(`昨收（只查了前 ${PLAN_MAX_STOCKS} 只）`);
    const prevClose = new Map();
    if (round !== "close" && hooks) {
      for (const symbol of asked) {
        try {
          const prev = hooks.bookOf(symbol)?.prevClose;
          if (Number.isInteger(prev) && prev > 0) prevClose.set(symbol, prev);
        } catch { /* asked of the quotes below */ }
      }
    }
    const rest = asked.filter((symbol) => !prevClose.has(symbol));
    for (let start = 0; start < rest.length; start += 20) {
      try {
        const { quotes } = await market.quotes(rest.slice(start, start + 20));
        for (const quote of quotes ?? []) {
          if (quote?.quality === "missing" || quote?.quality === "invalid") continue;
          const yuan = round === "close" ? quote.last : quote.previousClose;
          if (Number.isFinite(yuan) && yuan > 0) prevClose.set(quote.symbol, Math.round(yuan * 100));
          if (!named.get(quote.symbol) && isFilledText(quote.name) && quote.name !== quote.symbol) named.set(quote.symbol, quote.name);
        }
      } catch (error) {
        log("报价", error);
      }
    }
    const unpriced = asked.filter((symbol) => !prevClose.has(symbol)).length;
    if (unpriced > 0) missing.push(`昨收（${unpriced} 只没读到）`);
    const stocks = new Map([...named].map(([symbol, name]) => [symbol, { name, prevCloseCents: prevClose.get(symbol) ?? null }]));

    return {
      date, round, at: atIso,
      market: { closes, today: todayLooks },
      lines,
      forecast: null,
      auction,
      account,
      closed,
      settings: account?.settings ?? null,
      locks: account?.locks ?? null,
      news,
      rules: { owner, judgment, cards, book },
      stocks,
      ownerVoided,
      missing,
    };
  }
  // A round's frozen evidence. Too big even trimmed (a RangeError): the round
  // fails on record, so it is not built again at every look of its window.
  async function planEvidence(round, date, atIso) {
    const input = await planEvidenceInput(round, date, atIso);
    try {
      return buildPlanEvidence(input);
    } catch (error) {
      if (error instanceof RangeError) {
        try {
          openPlanBook().append({
            v: 1, kind: "round", id: `${date}:${round}:1`, date, round, try: 1, run: null, ok: false,
            code: "EVIDENCE_TOO_BIG", why: "证据裁到底还超过 200 KB，这一轮没跑",
          });
        } catch (failed) {
          console.error(`预案 ${round}（${date}）证据太大，这一轮没记上：${failed?.message ?? failed}`);
        }
      }
      throw error;
    }
  }

  // The line names a version's own evidence gave its line ids (L1 → 旅游), read from its run's folder once.
  const lineNamesByRun = new Map();
  function lineNamesOf(version) {
    const run = version?.run;
    if (!isFilled(run) || !PLAN_RUN_ID_RE.test(run)) return {};
    if (lineNamesByRun.has(run)) return lineNamesByRun.get(run);
    let names = {};
    try {
      const evidence = JSON.parse(readFileSync(join(plansRunDir, run, "evidence.json"), "utf8"));
      for (const line of Array.isArray(evidence?.lines) ? evidence.lines : [])
        if (isFilled(line?.id) && typeof line.name === "string") names[line.id] = line.name;
    } catch {
      names = {}; // the ids are shown without names
    }
    lineNamesByRun.set(run, names);
    return names;
  }
  // The mode tab's 今天的操作 (plan-view.mjs): the day it is about, that day's
  // plans and the executor's state of it at the same moment, the paper view,
  // the rounds' and the model's status, the first plan day (the trial).
  function planPage() {
    const at = now();
    const { date: today, clock } = beijing(at);
    const phase = phaseAt(at);
    const date = planDayOf({ today, phase });
    const book = openPlanBook();
    const readable = book.readable();
    const plans = readable ? book.day(date) : null;
    const said = (what, fn) => {
      try {
        return fn();
      } catch (error) {
        console.error(`今天的操作：${what}没读出来：${error?.message ?? error}`);
        return null;
      }
    };
    return planView({
      today, clock, phase, date, plans,
      state: said("执行的状态", () => planExecutor().state(date)),
      paper: said("模拟账户", () => paperAccount().view()),
      rounds: said("预案轮次", () => planRoundsService().status()),
      model: said("预案模型", () => planModelService().status()),
      trial: readable ? firstPlanDate(book.all()) : null,
      lineNames: lineNamesOf(inForce(plans, new Date(`${today}T${clock}+08:00`))),
    });
  }
  // An owner's void request: the body's keys and their shapes, else a 400.
  const planVoidBody = async (req, keys) => {
    const input = await paperBody(req, [...keys, "why"]);
    if (keys.some((key) => input[key] === undefined)) throw badRequest(`要带 ${keys.join("、")}，why 可以不带。`);
    if (typeof input.opId !== "string" || !PLAN_OP_ID_RE.test(input.opId))
      throw badRequest("操作编号 opId 只能是字母、数字和 . _ : -，最多 40 个字。");
    if (typeof input.date !== "string" || !PLAN_DATE_RE.test(input.date)) throw badRequest("日期要写成 YYYY-MM-DD。");
    if (keys.includes("entryId") && (typeof input.entryId !== "string" || !PLAN_ENTRY_ID_RE.test(input.entryId)))
      throw badRequest("条目编号不对，刷新页面后再试。");
    if (input.why !== undefined && input.why !== null && (typeof input.why !== "string" || input.why.length > PLAN_MAX_WHY))
      throw badRequest(`why 要是 ${PLAN_MAX_WHY} 字以内的一句话。`);
    return input;
  };

  // One token per server (the process runs one): the analysis routes take it
  // in X-Analysis-Token, the workbench writes in X-Workbench-Token.
  const requestToken = randomBytes(32).toString("hex");
  const guardWrite = (req, headerName) => {
    const origin = req.headers.origin;
    const token = Buffer.from(String(req.headers[headerName] || ""));
    const expected = Buffer.from(requestToken);
    return (
      (!origin || origin === `http://${req.headers.host}`) &&
      req.headers["sec-fetch-site"] !== "cross-site" &&
      token.length === expected.length &&
      timingSafeEqual(token, expected)
    );
  };
  const notFound = (message) => Object.assign(new Error(message), { httpStatus: 404, code: "NOT_FOUND" });
  const isFilled = (value) => typeof value === "string" && value.trim() !== "";
  // A kept answer by its id (a failed round is none), else 404.
  const keptAnswer = (answerId) => {
    let id;
    try { id = decodeURIComponent(answerId); } catch { id = null; }
    const answer = id ? answerBook().byId(id) : null;
    if (!answer) throw notFound("没有这份答案，刷新页面后再试。");
    return answer;
  };
  // An adoption by the lines service: its reasons for refusing are 400s.
  const adoptThrough = async (adopt) => {
    try {
      return await adopt();
    } catch (error) {
      if (error instanceof RangeError) throw badRequest(error.message);
      throw error;
    }
  };
  const badRequest = (message) =>
    Object.assign(new Error(message), {
      httpStatus: 400,
      code: "INVALID_REQUEST",
    });
  // A path capture as text, or null when it is not valid percent-encoding.
  const pathPart = (raw) => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  };
  // A paper write's body: an object with no keys but `keys`, else a 400.
  const paperBody = async (req, keys) => {
    const input = await body(req);
    if (!isPlainObject(input) || Object.keys(input).some((key) => !keys.includes(key)))
      throw badRequest(`这个操作只带 ${keys.join("、")}。`);
    return input;
  };
  const json = (res, status, data) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(data));
  };
  const body = async (req, limit = 4096) => {
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || ""))
      throw Object.assign(new Error("请求需要 JSON 格式。"), {
        httpStatus: 415,
        code: "INVALID_REQUEST",
      });
    // Bytes are collected and decoded once, so a character split across two
    // chunks survives; bytes that are not UTF-8 are refused, never replaced.
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit)
        throw Object.assign(new Error("请求内容过大。"), {
          httpStatus: 413,
          code: "INVALID_REQUEST",
        });
      chunks.push(chunk);
    }
    try {
      return JSON.parse(utf8.decode(Buffer.concat(chunks)) || "{}");
    } catch {
      throw Object.assign(new Error("请求不是有效 JSON。"), {
        httpStatus: 400,
        code: "INVALID_REQUEST",
      });
    }
  };
  // True when a request carries any body bytes. Reading stops at the first
  // byte, however long the body is: the caller answers with Connection: close,
  // so what is left unread goes with the connection.
  const hasBody = (req) =>
    new Promise((resolve, reject) => {
      const done = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        req.pause();
      };
      const onData = (chunk) => {
        if (chunk.length === 0) return;
        done();
        resolve(true);
      };
      const onEnd = () => {
        done();
        resolve(false);
      };
      const onError = (error) => {
        done();
        reject(error);
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
    });
  // Workbench API. Each route takes exactly the methods it lists (anything
  // else is 405) and no query string; handlers get the path's captures.
  // Every method but GET and HEAD is a write: the dispatcher refuses it with
  // 403 unless guardWrite passes, before the handler runs, so no write route
  // can be registered without the guard.
  const apiRoutes = [
    {
      path: /^\/api\/session$/,
      methods: {
        GET: (req, res) => {
          const { phase, label, date, session } = getPhase(now());
          json(res, 200, {
            requestToken,
            phase,
            label,
            date,
            sessionLabel: session.label,
            nextTradingDate: session.nextTradingDate,
          });
        },
      },
    },
    {
      path: /^\/api\/holdings$/,
      methods: {
        GET: async (req, res) => json(res, 200, await holdingsWithNews()),
      },
    },
    {
      path: /^\/api\/holdings\/opening$/,
      methods: {
        POST: async (req, res) =>
          json(res, 201, holdingsService().recordOpening(await body(req))),
      },
    },
    {
      path: /^\/api\/holdings\/trades$/,
      methods: {
        POST: async (req, res) =>
          json(res, 201, holdingsService().recordTrade(await body(req))),
      },
    },
    {
      path: /^\/api\/holdings\/records\/(.+)\/void$/,
      methods: {
        POST: async (req, res, [id]) => {
          if (!UUID_RE.test(id)) throw badRequest("记录编号不对，刷新页面后再试。");
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "opId"))
            throw badRequest("撤销只需要带操作标识。");
          json(res, 201, holdingsService().voidRecord(id, { opId: input.opId }));
        },
      },
    },
    {
      path: /^\/api\/paper$/,
      methods: {
        GET: async (req, res) => json(res, 200, { ...paperAccount().view(), watch: paperWatcher().status() }),
      },
    },
    {
      path: /^\/api\/paper\/stop$/,
      methods: {
        POST: async (req, res) => json(res, 201, paperAccount().stop(await paperBody(req, ["opId", "why"]))),
      },
    },
    {
      path: /^\/api\/paper\/resume$/,
      methods: {
        POST: async (req, res) => json(res, 201, paperAccount().resume(await paperBody(req, ["opId"]))),
      },
    },
    {
      path: /^\/api\/paper\/orders\/([^/]+)\/cancel$/,
      methods: {
        POST: async (req, res, [raw]) => {
          const id = pathPart(raw);
          if (!id || !PAPER_ORDER_ID_RE.test(id)) throw badRequest("单子编号不对，刷新页面后再试。");
          json(res, 201, paperAccount().cancelOrder(id, await paperBody(req, ["opId"])));
        },
      },
    },
    {
      path: /^\/api\/paper\/positions\/([^/]+)\/sell$/,
      methods: {
        POST: async (req, res, [raw]) => {
          const symbol = pathPart(raw);
          if (!symbol || !PAPER_SYMBOL_RE.test(symbol)) throw badRequest("代码不对：只卖沪深主板的股票，写成 sh60xxxx 或 sz00xxxx。");
          json(res, 201, paperAccount().sellNow(symbol, await paperBody(req, ["opId"])));
        },
      },
    },
    {
      path: /^\/api\/paper\/gates\/drawdown\/resume$/,
      methods: {
        POST: async (req, res) => json(res, 201, paperAccount().resumeDrawdown(await paperBody(req, ["opId"]))),
      },
    },
    {
      path: /^\/api\/paper\/reset$/,
      methods: {
        POST: async (req, res) => json(res, 201, paperAccount().reset(await paperBody(req, ["opId", "confirm"]))),
      },
    },
    {
      path: /^\/api\/paper\/settings$/,
      methods: {
        POST: async (req, res) => json(res, 201, paperAccount().saveSettings(await paperBody(req, ["opId", "values", "why"]))),
      },
    },
    {
      path: /^\/api\/plan$/,
      methods: {
        GET: async (req, res) => json(res, 200, planPage()),
      },
    },
    {
      // The owner voids one entry of a plan (a buy or a skip; a hold is a 422).
      path: /^\/api\/plan\/entries\/void$/,
      methods: {
        POST: async (req, res) => {
          const { opId, date, entryId, why } = await planVoidBody(req, ["opId", "date", "entryId"]);
          json(res, 201, planExecutor().ownerVoid({ opId, date, entryId, why: why ?? null }));
        },
      },
    },
    {
      // The owner voids the version in force: every buy of it.
      path: /^\/api\/plan\/void$/,
      methods: {
        POST: async (req, res) => {
          const { opId, date, why } = await planVoidBody(req, ["opId", "date"]);
          json(res, 201, planExecutor().ownerVoid({ opId, date, entryId: null, why: why ?? null }));
        },
      },
    },
    {
      path: /^\/api\/memory$/,
      methods: {
        GET: async (req, res) => json(res, 200, memoryService().view()),
      },
    },
    {
      path: /^\/api\/memory\/rules$/,
      methods: {
        POST: async (req, res) =>
          json(res, 201, memoryService().recordRule(await body(req))),
      },
    },
    {
      path: /^\/api\/memory\/rules\/(.+)\/void$/,
      methods: {
        POST: async (req, res, [id]) => {
          if (!UUID_RE.test(id)) throw badRequest("记录编号不对，刷新页面后再试。");
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "opId"))
            throw badRequest("作废只需要带操作标识。");
          json(res, 201, memoryService().voidRule(id, { opId: input.opId }));
        },
      },
    },
    {
      path: /^\/api\/news$/,
      methods: {
        GET: async (req, res) => json(res, 200, await newsService().view()),
      },
    },
    {
      // The key the browser extension needs, for the owner to copy into it.
      // Made the first time it is asked for, so asking is a write.
      path: /^\/api\/news\/inbox-key$/,
      methods: {
        POST: async (req, res) => {
          if (await hasBody(req)) {
            res.setHeader("Connection", "close");
            throw badRequest("要口令不用带内容。");
          }
          json(res, 200, { key: newsService().inboxKey() });
        },
      },
    },
    {
      path: /^\/api\/watchlist$/,
      methods: {
        GET: async (req, res) => json(res, 200, await watchlistService().list()),
        PUT: async (req, res) => {
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "symbols"))
            throw badRequest("保存自选只需要带股票代码列表。");
          let saved;
          try {
            saved = await watchlistService().replace(input.symbols);
          } catch (error) {
            // The service's reason is written for the page; pass it through.
            if (error instanceof RangeError) throw badRequest(error.message);
            throw error;
          }
          json(res, 200, saved);
        },
      },
    },
    {
      path: /^\/api\/themes$/,
      methods: {
        GET: async (req, res) => json(res, 200, { themes: themesService().list() }),
      },
    },
    {
      path: /^\/api\/market\/strongest$/,
      methods: {
        GET: async (req, res) => json(res, 200, await strongestService().snapshot()),
      },
    },
    {
      path: /^\/api\/cycle$/,
      methods: {
        GET: async (req, res) => json(res, 200, await cycleService().snapshot()),
      },
    },
    {
      path: /^\/api\/market\/board$/,
      methods: {
        GET: async (req, res) => json(res, 200, await boardService().snapshot()),
      },
    },
    {
      path: /^\/api\/mode$/,
      methods: {
        GET: async (req, res) => json(res, 200, await modeService().view()),
      },
    },
    {
      path: /^\/api\/mode\/signals$/,
      methods: {
        GET: async (req, res) => json(res, 200, await modeService().signals()),
      },
    },
    {
      path: /^\/api\/mode\/days$/,
      methods: {
        GET: async (req, res) => json(res, 200, marketLooks().days()),
      },
    },
    {
      // One day's looks; a date that is not a real day is refused.
      path: /^\/api\/mode\/looks\/(\d{4}-\d{2}-\d{2})$/,
      methods: {
        GET: async (req, res, [date]) => {
          let view;
          try {
            view = marketLooks().dayView(date);
          } catch (error) {
            if (error instanceof RangeError) throw badRequest(error.message);
            throw error;
          }
          json(res, 200, view);
        },
      },
    },
    {
      // The owner's 刷新: a look now. 201 when one was written, 202 while it is
      // still going (it is written when done), 200 for one taken within the
      // minute or when nothing could be read.
      path: /^\/api\/mode\/looks$/,
      methods: {
        POST: async (req, res) => {
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).length) throw badRequest("刷新不用带内容。");
          const answer = await marketLooks().refresh();
          json(res, answer.status === "saved" ? 201 : answer.status === "running" ? 202 : 200, answer);
        },
      },
    },
    {
      // One correction of today's plan. The same operation sent again is
      // answered with the first record and 200.
      path: /^\/api\/mode\/corrections$/,
      methods: {
        POST: async (req, res) => {
          const result = await modeService().correct(await body(req));
          json(res, result.duplicate ? 200 : 201, result);
        },
      },
    },
    {
      // Switches the drill on or off; repeating it changes nothing, so it
      // takes no opId.
      path: /^\/api\/mode\/drill$/,
      methods: {
        PUT: async (req, res) => {
          const input = await body(req);
          if (!isPlainObject(input) || typeof input.on !== "boolean" || Object.keys(input).some((key) => key !== "on"))
            throw badRequest("开关演练只需要带 on：true 或者 false。");
          json(res, 200, await modeService().setDrill(input.on));
        },
      },
    },
    {
      path: /^\/api\/evolution\/today$/,
      methods: {
        GET: async (req, res) => json(res, 200, await evolutionService().today()),
      },
    },
    {
      path: /^\/api\/evolution\/changes$/,
      methods: {
        GET: async (req, res) => json(res, 200, await evolutionService().changes()),
      },
    },
    {
      path: /^\/api\/review$/,
      methods: {
        GET: async (req, res) => json(res, 200, withNewWords(withModelRounds(reviewService().status()))),
      },
    },
    {
      // One day's review, for the 复盘 tab.
      path: /^\/api\/review\/(\d{4}-\d{2}-\d{2})$/,
      methods: {
        GET: async (req, res, [date]) => {
          let day;
          try {
            day = reviewService().reviewOf(date);
          } catch (error) {
            if (error instanceof RangeError) throw badRequest(error.message);
            throw error;
          }
          // The changes are an extra: when they cannot be read, the day is answered without them.
          let changes = [];
          try {
            changes = lineService().changes(date);
          } catch (error) {
            console.error(`${date} 的改动没读出来：${error?.message ?? error}`);
          }
          // The new words of the day are an extra too, read against the list and the ledger as they are now.
          let words = null;
          try {
            words = newWordsService().viewOf(date, wordsContext(date, day.review != null)) ?? null;
          } catch (error) {
            console.error(`${date} 的盘后新词没读出来：${error?.message ?? error}`);
          }
          json(res, 200, { ...day, changes, model: { ...lineModelService().status(), rounds: roundsOn(date) }, newWords: words });
        },
      },
    },
    {
      path: /^\/api\/lines$/,
      methods: {
        GET: async (req, res) => json(res, 200, linesView()),
      },
    },
    {
      // A day's "who leads" answers: every record of the day (an answer, or a
      // round that failed with its reason), and the model's count and switch.
      path: /^\/api\/lines\/answers$/,
      query: ["date"],
      methods: {
        GET: async (req, res, params, query) => {
          const date = query.get("date");
          if (typeof date !== "string" || !isRealDate(date)) throw badRequest("日期要写成 YYYY-MM-DD，比如 ?date=2026-12-14。");
          json(res, 200, { date, answers: answerBook().ofDay(date), model: lineModelService().status() });
        },
      },
    },
    {
      // The owner adopts one stock's identity from a kept answer onto one
      // theme: the identity and its suffix are the answer's, never the page's.
      path: /^\/api\/lines\/answers\/([^/]+)\/adopt$/,
      methods: {
        POST: async (req, res, [answerId]) => {
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "themeId" && key !== "symbol") ||
              !isFilled(input.themeId) || !isFilled(input.symbol))
            throw badRequest("采纳只带题材编号和股票代码，身份照那份答案里的。");
          const answer = keptAnswer(answerId);
          const proposed = (answer.answer?.stocks ?? []).find((stock) => stock?.symbol === input.symbol);
          if (!proposed) throw badRequest("这份答案里没有这只股票的这个身份。");
          json(res, 200, { theme: await adoptThrough(() => lineService().adopt({
            themeId: input.themeId, symbol: input.symbol, identity: proposed.identity, suffix: proposed.suffix ?? null, answerId: answer.id,
          })) });
        },
      },
    },
    {
      // The owner takes a kept answer's ignition day and driver onto one theme.
      path: /^\/api\/lines\/answers\/([^/]+)\/ignition$/,
      methods: {
        POST: async (req, res, [answerId]) => {
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "themeId") || !isFilled(input.themeId))
            throw badRequest("写起爆日只带题材编号，日子和驱动照那份答案里的。");
          const answer = keptAnswer(answerId);
          json(res, 200, { theme: await adoptThrough(() => lineService().adoptIgnition({ themeId: input.themeId, answerId: answer.id })) });
        },
      },
    },
    {
      // Decisions about the lines, by the owner (said by him, written down by
      // a session) or by an agent session on its own judgment: lines, tags and
      // who keeps a listed theme, each with its reason. They are taken in
      // order; what the ledger refuses comes back with its place and reason,
      // the rest are written. One already in effect is neither, so a caller
      // can send the same again.
      path: /^\/api\/lines\/decisions$/,
      methods: {
        POST: async (req, res) => {
          const input = await body(req, DECISIONS_BODY_LIMIT);
          const problem = decisionsProblem(input);
          if (problem) throw badRequest(problem);
          const service = lineService();
          const result = await service.decide(input.decisions, { by: input.by, run: null, why: "" });
          json(res, 200, {
            applied: result.applied,
            records: result.records.map((r) => ({ id: r.id, kind: r.kind, text: service.describe(r), ...(r.kind === "line.create" ? { lineId: r.line.id } : {}) })),
            refused: result.refused.map(({ decision, reason }) => ({ index: input.decisions.indexOf(decision), kind: decision.kind, reason })),
          });
        },
      },
    },
    {
      // The owner's 撤回 of one record of the lines ledger (a change of the
      // day's list); the ledger's reason for refusing is passed through.
      path: /^\/api\/lines\/undo$/,
      methods: {
        POST: async (req, res) => {
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "id") ||
              typeof input.id !== "string" || !input.id.trim())
            throw badRequest("撤回要带上那条记录的编号。");
          try {
            await lineService().undo(input.id);
          } catch (error) {
            if (error instanceof RangeError) throw badRequest(error.message);
            throw error;
          }
          json(res, 200, { undone: true });
        },
      },
    },
    {
      // Reviews the latest completed trading day now, whatever the hour; a day
      // already reviewed is answered as it stands. Takes no body, like DELETE.
      path: /^\/api\/review\/run$/,
      methods: {
        POST: async (req, res) => {
          if (await hasBody(req)) {
            res.setHeader("Connection", "close");
            throw badRequest("复盘不用带内容。");
          }
          json(res, 200, await reviewService().run());
        },
      },
    },
    {
      // PUT and DELETE write one whole theme, so repeating them changes
      // nothing and they take no opId. The path names the theme.
      path: /^\/api\/themes\/(.+)$/,
      methods: {
        PUT: async (req, res, [id]) => {
          if (!THEME_ID_RE.test(id)) throw badRequest("题材编号不对，刷新页面后再试。");
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => !THEME_KEYS.includes(key)))
            throw badRequest(`保存题材只能带这些内容：${THEME_KEYS.join("、")}。`);
          if (input.id !== undefined && input.id !== id)
            throw badRequest("请求里的题材编号和地址里的不一样，刷新页面后再试。");
          let theme;
          try {
            theme = await themesService().upsert({ ...input, id });
          } catch (error) {
            // The service's reason is written for the page; pass it through.
            if (error instanceof RangeError) throw badRequest(error.message);
            throw error;
          }
          json(res, 200, { theme });
        },
        // Takes no body, so no Content-Type is needed; any body is refused.
        DELETE: async (req, res, [id]) => {
          if (!THEME_ID_RE.test(id)) throw badRequest("题材编号不对，刷新页面后再试。");
          if (await hasBody(req)) {
            // The rest of the body is never read: the connection closes after the answer.
            res.setHeader("Connection", "close");
            throw badRequest("删除题材不用带内容。");
          }
          const service = themesService();
          const gone = service.list().find((theme) => theme.id === id);
          if (!gone) {
            json(res, 404, {
              error: { code: "NOT_FOUND", message: "没有这个题材，刷新页面后再试。" },
            });
            return;
          }
          service.remove(id);
          // Its link to a line ends on record (the lines ledger keeps it among the themes the owner deleted).
          try {
            await lineService().themeDeleted?.(id, gone.name);
          } catch (error) {
            console.error(`删题材后账本没记上挂靠结束：${error?.message ?? error}`);
          }
          // Room made: a new word's theme waiting for it is made now, not at the next look (not waited for).
          try {
            const lines = lineService();
            if (typeof lines.fillNewWords === "function")
              Promise.resolve(lines.fillNewWords()).catch((error) => console.error(`删题材后补建盘后新词的题材没成：${error?.message ?? error}`));
          } catch (error) {
            console.error(`删题材后补建盘后新词的题材没成：${error?.message ?? error}`);
          }
          res.writeHead(204, { "Cache-Control": "no-store" });
          res.end();
        },
      },
    },
  ];
  const findApiRoute = (pathname) => {
    for (const { path, methods, query } of apiRoutes) {
      const match = path.exec(pathname);
      if (match) return { methods, query: query ?? null, params: match.slice(1) };
    }
    return null;
  };
  const server = http.createServer(async (req, res) => {
    try {
      const boundPort = req.socket.localPort || listenPort;
      const allowedHosts = new Set([
        `127.0.0.1:${boundPort}`,
        `localhost:${boundPort}`,
      ]);
      if (!allowedHosts.has(req.headers.host)) {
        json(res, 403, {
          error: { code: "HOST_REJECTED", message: "仅允许本机工作台请求。" },
        });
        return;
      }
      const url = new URL(req.url, "http://localhost");
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.startsWith("/api/analysis/")) {
        if (req.method === "GET" && pathname === "/api/analysis/status") {
          json(res, 200, { ...(await analysis.status()), requestToken });
          return;
        }
        const match =
          /^\/api\/analysis\/runs\/([a-f0-9-]{36})(\/cancel)?$/.exec(pathname);
        if (req.method === "GET" && match && !match[2]) {
          json(res, 200, await analysis.get(match[1]));
          return;
        }
        if (
          req.method === "POST" &&
          (pathname === "/api/analysis/runs" || match?.[2])
        ) {
          if (!guardWrite(req, "x-analysis-token")) {
            json(res, 403, {
              error: {
                code: "REQUEST_REJECTED",
                message: "分析请求校验失败，请刷新本机工作台后重试。",
              },
            });
            return;
          }
          const input = await body(req);
          if (match?.[2]) {
            if (Object.keys(input).length)
              throw new RangeError("Cancel body must be empty");
            json(res, 200, await analysis.cancel(match[1]));
          } else json(res, 202, await analysis.start(input));
          return;
        }
        json(res, 404, {
          error: { code: "NOT_FOUND", message: "没有找到该分析接口。" },
        });
        return;
      }
      // The news inbox: what the owner's browser extension sends in (posts
      // from Taoguba's 我的关注 page, and from the Xueqiu authors' profile
      // pages the owner keeps open). It is not a page write, so it does not
      // take the page's token: it takes its own key (X-News-Key), comes from
      // this repo's extension or no origin at all, and can only add news
      // entries. The extension asks for the key itself the first time it
      // runs, so the owner never copies it; only this repo's extension is
      // given it. No web page or other extension can send that origin. A
      // program on this machine could read the key file anyway: the key keeps
      // pages and other extensions out, not local programs.
      // Chrome may check with the workbench before the extension's request
      // (CORS, and its local-network check): this repo's extension is answered
      // yes, anything else no. Either way the knock is noted.
      const ourExtension = (origin) => newsExtensionIds.some((id) => origin === `chrome-extension://${id}`);
      if (pathname === "/api/news/inbox" || pathname === "/api/news/inbox/pair") {
        const origin = String(req.headers.origin ?? "");
        const what = pathname.endsWith("/pair") ? "pair" : "send";
        if (ourExtension(origin)) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Vary", "Origin");
        }
        if (req.method === "OPTIONS") {
          if (!ourExtension(origin)) {
            newsService().knock?.(what, origin.startsWith("chrome-extension://") ? "预检被拒：不是本仓库的扩展。" : "预检被拒：不是扩展。");
            res.writeHead(403);
            res.end();
            return;
          }
          newsService().knock?.(what, "预检通过，等正式请求。");
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "POST",
            "Access-Control-Allow-Headers": "Content-Type, X-News-Key",
            "Access-Control-Allow-Private-Network": "true",
            "Access-Control-Max-Age": "600",
          });
          res.end();
          return;
        }
      }
      if (pathname === "/api/news/inbox/pair") {
        if (req.method !== "POST") {
          res.writeHead(405, { Allow: "POST" });
          res.end();
          return;
        }
        if (url.search) throw badRequest("这个接口不带查询参数。");
        if (!ourExtension(String(req.headers.origin ?? ""))) {
          newsService().knock?.("pair", `被拒：来源是 ${String(req.headers.origin ?? "空").slice(0, 60)}`);
          json(res, 403, { error: { code: "REQUEST_REJECTED", message: "只有本仓库的扩展能这样取口令（frontend/extension/tgb-follow）。" } });
          return;
        }
        newsService().knock?.("pair", "给了口令。");
        json(res, 200, { key: newsService().inboxKey() });
        return;
      }
      if (pathname === "/api/news/inbox") {
        if (req.method !== "POST") {
          res.writeHead(405, { Allow: "POST" });
          res.end();
          return;
        }
        if (url.search) throw badRequest("这个接口不带查询参数。");
        const origin = req.headers.origin;
        if ((origin && !ourExtension(origin)) || !newsService().keyMatches(req.headers["x-news-key"])) {
          newsService().knock?.("send", origin && !ourExtension(origin)
            ? (String(origin).startsWith("chrome-extension://") ? "被拒：不是本仓库的扩展。" : "被拒：不是扩展发来的。")
            : "被拒：口令不对。");
          json(res, 403, { error: { code: "REQUEST_REJECTED", message: "口令不对，或者不是本仓库的扩展发来的。" } });
          return;
        }
        let input;
        try {
          input = await body(req, 64 * 1024);
        } catch (error) {
          if (error.httpStatus === 413) res.setHeader("Connection", "close");
          throw error;
        }
        try {
          json(res, 200, await newsService().ingest(input));
        } catch (error) {
          newsService().knock?.("send", `被拒：${error instanceof RangeError ? "内容不对" : "工作台出错"}。`);
          if (error instanceof RangeError) throw badRequest(error.message);
          throw error;
        }
        return;
      }
      const route = findApiRoute(pathname);
      if (route) {
        if (!Object.hasOwn(route.methods, req.method)) {
          res.writeHead(405, { Allow: Object.keys(route.methods).join(", ") });
          res.end();
          return;
        }
        // A route that takes a query names its keys, each given once at most.
        if (url.search && (!route.query || [...url.searchParams.keys()].some((key) => !route.query.includes(key) || url.searchParams.getAll(key).length > 1)))
          throw badRequest(route.query ? `这个接口的查询参数只能是 ${route.query.join("、")}，各一个。` : "这个接口不带查询参数。");
        const write = !READ_METHODS.has(req.method);
        if (write && !guardWrite(req, "x-workbench-token")) {
          json(res, 403, {
            error: {
              code: "REQUEST_REJECTED",
              message: "请求校验失败，请刷新本机工作台后重试。",
            },
          });
          return;
        }
        try {
          await route.methods[req.method](req, res, route.params, url.searchParams);
        } catch (error) {
          // A TypeError in a write is a fault here, not in the request: it is
          // logged, and the page is told plainly that nothing was recorded.
          // The reasons the services give on purpose (LedgerError, and the
          // RangeErrors the handlers turn into 400s) pass through unchanged.
          if (write && error instanceof TypeError) {
            console.error(error);
            throw Object.assign(new Error("服务出错了，这一笔没有记上。"), {
              httpStatus: 500,
              code: "INTERNAL_ERROR",
            });
          }
          throw error;
        }
        return;
      }
      if (!["GET", "HEAD"].includes(req.method)) {
        res.writeHead(405);
        res.end();
        return;
      }
      if (pathname === "/api/market/yang-quotes") {
        if (url.searchParams.size) throw new RangeError("This watchlist is fixed");
        if (req.method === "HEAD") {
          res.writeHead(200, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        json(res, 200, await market.yangQuotes());
        return;
      }
      if (pathname === "/api/market/core-sectors") {
        if ([...url.searchParams.keys()].some((key) => key !== "date") ||
            url.searchParams.getAll("date").length > 1)
          throw new RangeError("Only one observation date is supported");
        let date;
        try {
          date = coreSectors.validateDate(url.searchParams.get("date") || undefined);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          json(res, 400, { error: { code: "INVALID_DATE", message: error.message } });
          return;
        }
        if (req.method === "HEAD") {
          res.writeHead(200, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        json(res, 200, await coreSectors.snapshot({ date }));
        return;
      }
      if (
        pathname === "/api/market/snapshot" ||
        pathname === "/api/market/history"
      ) {
        // HEAD never performs an upstream request. All symbols pass the fixed
        // market allowlist; a daily K also takes a ChiNext or STAR stock on
        // one of the themes' lists (to look at only).
        const asked = pathname.endsWith("history")
          ? [url.searchParams.get("symbol") || "sh000001"]
          : url.searchParams.get("symbols") || undefined;
        const listed = pathname.endsWith("history") && isListedStock(asked[0]);
        const symbols = listed ? [asked[0].trim().toLowerCase()] : validateSymbols(asked);
        if (pathname.endsWith("history") && symbols.length !== 1)
          throw new RangeError("Expected one symbol");
        if (req.method === "HEAD") {
          res.writeHead(200, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const data = pathname.endsWith("snapshot")
          ? await market.snapshot(symbols)
          : await market.history(symbols[0], listed ? { listed } : undefined);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(JSON.stringify(data));
        return;
      }
      const name = pathname === "/" ? "index.html" : pathname.slice(1);
      const file = resolve(root, name);
      if (!file.startsWith(root + sep) || !allowed.has(name)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const fileBody = await readFile(file);
      res.writeHead(200, {
        "Content-Type": types[extname(file)] || "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
      });
      res.end(req.method === "HEAD" ? undefined : fileBody);
    } catch (error) {
      if (error instanceof LedgerError) {
        json(res, error.code === "OPERATION_CONFLICT" ? 409 : 422, {
          error: { code: error.code, message: error.message },
        });
        return;
      }
      const invalid =
        error instanceof RangeError ||
        error instanceof URIError ||
        error instanceof TypeError;
      res.writeHead(error.httpStatus || (invalid ? 400 : 503), {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          error: {
            code:
              error.code && error.httpStatus
                ? error.code
                : invalid
                  ? "INVALID_REQUEST"
                  : "SERVICE_UNAVAILABLE",
            message: error.httpStatus
              ? error.message
              : invalid
                ? "无效请求或不支持的证券代码"
                : "服务暂不可用",
          },
        }),
      );
    }
  });
  // Before the review's timer, so the boot is first in the lines' queue. Then
  // the latest closed trading day's answers still missing are asked (not in
  // the session; nothing while the model is off), whatever came of the boot.
  if (bootLines)
    server.once("listening", () => {
      Promise.resolve()
        .then(() => lineService().bootstrap())
        .catch((error) => console.error(`线的账本没起好：${error?.message ?? error}`))
        .then(() => (typeof lineService().catchUp === "function" ? lineService().catchUp() : undefined))
        .catch((error) => console.error(`启动时没补问答案：${error?.message ?? error}`));
    });
  if (autoReview) {
    server.once("listening", () => reviewService().start());
    server.once("close", () => reviewService().stop());
  }
  if (autoNewWords) {
    server.once("listening", () => newWordsService().start());
    server.once("close", () => newWordsService().stop());
  }
  if (watchSignals) server.once("listening", () => modeService().startWatch());
  if (autoNews) {
    server.once("listening", () => newsService().start());
    server.once("close", () => newsService().stop());
  }
  if (backupChrome) {
    server.once("listening", () => backupChrome.start());
    server.once("close", () => backupChrome.stop());
  }
  if (keyLooks) {
    server.once("listening", () => marketLooks().start());
    server.once("close", () => marketLooks().stop());
  }
  if (paperWatch) {
    let additions = null;
    server.once("listening", () => {
      try {
        paperAccount();
        // start() returns the watch's first run; a rejection there must not take the service down.
        Promise.resolve(paperWatcher().start()).catch((error) => console.error(`模拟账户的盯盘出错：${error?.message ?? error}`));
      } catch (error) {
        console.error(`模拟账户的盯盘没起来：${error?.message ?? error}`);
        return;
      }
      if (typeof tapeAdditions === "function") {
        additions = setInterval(addToPaperTape, tapeAdditionsEveryMs);
        additions.unref?.();
      }
    });
    server.once("close", () => {
      if (additions !== null) clearInterval(additions);
      quoteWatcher?.stop();
    });
  }
  // The four plan rounds run with the server only when asked for, and only
  // while the plan's model is on: off, no round runs and the page says so.
  if (planRounds) {
    server.once("listening", () => {
      try {
        if (planModelService().status().enabled !== true) {
          console.log("预案的模型关着，四轮预案不排。");
          return;
        }
        planRoundsService().start();
      } catch (error) {
        console.error(`预案的四轮没排上：${error?.message ?? error}`);
      }
    });
    server.once("close", () => rounds?.stop());
  }
  // A drill's files and the watch go when the server does; a mode service never used has neither.
  server.once("close", () => mode?.close?.());
  internals.set(server, {
    modelLane, lineModel: lineModelService, planModel: planModelService, planEvidenceInput, planEvidence,
  });
  return server;
}

// What the tests look at inside a server: the shared model lane, the models
// built on it, and the plan's evidence as a round would read it.
const internals = new WeakMap();
/** Tests only: the server's model lane, models and plan evidence readers. */
export function workbenchInternalsForTests(server) {
  return internals.get(server);
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // A review time that cannot be read stops the start, with its reason.
  parseReviewTime(process.env.LUNHUI_REVIEW_TIME);
  // LUNHUI_NEW_WORDS=off keeps the new words' timer (and its asks to zzshare) off.
  createWorkbenchServer({ autoReview: true, autoNewWords: process.env.LUNHUI_NEW_WORDS !== "off", bootLines: true, watchSignals: true, keyLooks: true, paperWatch: true, xueqiuChrome: true, autoNews: true, planRounds: true }).listen(port, "127.0.0.1", () =>
    console.log(`Lunhui workbench: http://127.0.0.1:${port}`),
  );
}
