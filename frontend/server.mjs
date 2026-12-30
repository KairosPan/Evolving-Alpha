import http from "node:http";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createMarketService, validateSymbols } from "./market-service.mjs";
import { fetchDailyBars, fetchQuoteText, fetchQuotes, parseTencentBooks } from "./market-provider.mjs";
import { createQuoteDays } from "./quote-days.mjs";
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
import { IDENTITIES } from "./line-answer-contract.mjs";
import { createTeachingBook, GIVE_UP_DAYS } from "./line-teachings.mjs";
import { wordsProblem } from "./line-settle.mjs";
import { answerRulesOf, judgmentForAnswer, readWhoLeads } from "./line-answer-evidence.mjs";
import { isRealDate } from "./line-naming.mjs";
import { createMarketBoardService } from "./market-board-service.mjs";
import { createDayBook } from "./role-days.mjs";
import { createFlashArchive } from "./flash-archive.mjs";
import { createKplArchive } from "./kpl-reasons.mjs";
import { createNewWordsService } from "./new-words-service.mjs";
import { createZzshareGate, zzshareGateStateIn } from "./zzshare-gate.mjs";
import { lineTagsOf, liveLinesOf } from "./line-days.mjs";
import { closePoolOf, closingOf, readLooks } from "./look-log.mjs";
import { createModeService } from "./mode-service.mjs";
import { createMarketLooks } from "./market-looks.mjs";
import { createEvolutionLedger } from "./evolution-ledger.mjs";
import { createEvolutionService } from "./evolution-service.mjs";
import { createNewsService, readSettings, xueqiuUid } from "./news-service.mjs";
import { createXueqiuChrome } from "./xueqiu-chrome.mjs";
import { getWorkbenchPhase, isKnownTradingDate, previousTradingDates } from "./market-calendar.mjs";
import { createPaperAccount } from "./paper-account.mjs";
import { beijing, phaseAt } from "./exchange-rules.mjs";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { createModelLane } from "./model-lane.mjs";
import { createPlanModel, parsePlanModelSwitch } from "./plan-model.mjs";
import { ownerIdentityOf } from "./plan-contract.mjs";
import { createPlanBook, firstPlanDate, inForce } from "./plan-ledger.mjs";
import { createPlanExecutor } from "./plan-executor.mjs";
import { createPlanRounds } from "./plan-rounds.mjs";
import { nextPlanTime } from "./plan-times.mjs";
import { createKeepAwake } from "./keep-awake.mjs";
import { planDayOf, planView } from "./plan-view.mjs";
import { createPlanEvidenceReader } from "./plan-evidence-input.mjs";
import { REPO_ROOT } from "./memory-book.mjs";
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
// The owner's identity for a stock, with why (POST /api/lines/teach).
const TEACH_KEYS = ["opId", "answerId", "themeId", "symbol", "identity", "why"];
const TEACH_IDENTITIES = IDENTITIES.filter((word) => word !== "还看不出");
// Room for the longest reason (or rule) in emoji (one can take some 30 bytes).
const TEACH_BODY_LIMIT = 16 * 1024;
// A run's folder name (the plan's, the lines model's).
const RUN_ID_RE = /^[A-Za-z0-9-]{1,80}$/;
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
// What is wrong with a request to settle an identity, in words for the page, or null.
function teachProblem(input) {
  if (!isPlainObject(input) || Object.keys(input).some((key) => key !== "by" && !TEACH_KEYS.includes(key)) ||
      TEACH_KEYS.some((key) => input[key] === undefined) || !["answerId", "themeId", "symbol"].every((key) => isFilledText(input[key])))
    return `定身份要带 ${TEACH_KEYS.join("、")}，另外只能带 by。`;
  // A UUID in lower case: the evidence file is named after it.
  if (typeof input.opId !== "string" || !UUID_RE.test(input.opId)) return "操作标识不对，刷新页面后再试。";
  if (!TEACH_IDENTITIES.includes(input.identity)) return `身份只能是：${TEACH_IDENTITIES.join("、")}。`;
  const why = wordsProblem(input.why, { empty: "写一句为什么。", what: "原因", dirty: "写了那条线晚上就不会问模型。" });
  if (why) return why;
  if (input.by !== undefined && input.by !== "owner" && input.by !== "claude") return "by 只能是 owner 或 claude。";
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
  // The closes the answerer reads before it asks (quote-days.mjs), through a
  // gate and a daily account of their own. Left out, it is Tencent's quotes
  // when the pools are Eastmoney's own and none when they were handed in, as above.
  quoteDays,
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
  // The five-level books the plan rounds ask instead of the market's quotes
  // (their stocks' numbers of the day need the levels), one request a call:
  // (symbols) → parseTencentBooks's books. Left out, Tencent's when the market
  // service is the server's own, and none when a market was handed in (a
  // test's never reach the network this way): the rounds then ask the market's
  // quotes for the previous closes, and only the account's books give the
  // day's numbers.
  planBooks = market === undefined ? async (symbols) => parseTencentBooks(await fetchQuoteText(symbols), symbols) : null,
  // The timers the rounds' schedule uses ({ setTimeout, clearTimeout }); a test hands in its own.
  planTimers = globalThis,
  // Whether the Mac is kept awake on trading days 09:05:00–15:35:00 (keep-awake.mjs,
  // `caffeinate -i -w <pid>`), started when the server listens and ended when it
  // closes. Off unless asked for, so a server built in a test never runs caffeinate;
  // keepAwakeService stands in for the real one in a test.
  keepAwake = false,
  keepAwakeService,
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
    // Tonghuashun cannot count a run with a day off before it ("7天5板"): it
    // is counted from the closed days kept for the tracks (role-days.json),
    // read from disk, nothing asked.
    pastDays: () => roleDayBook().days(),
    quotes: (symbols) => fetchQuotes(symbols),
    now,
  });
  const gatedUpPool = poolSources ? poolSources.up : (dateYmd) => poolGate.run(() => poolFetchers.up(dateYmd));
  const gatedMarketPool = poolSources ? poolSources.market : (kind, dateYmd) => poolGate.run(() => poolFetchers.market(kind, dateYmd));
  const strongestService = () => (strongest ??= createStrongestService({ now, fetchPoolImpl: gatedUpPool }));
  // Reads the day's pools and the indices, and the days before from the looks on disk; it keeps nothing there.
  const cycleService = () =>
    (cycle ??= createCycleService({
      strongest: strongestService(), market, now, getPhase,
      gate: poolSources ?? poolGate, fetchPoolImpl: gatedMarketPool, fetchUpPoolImpl: gatedUpPool,
      keptPool: (date) => closePoolOf(readLooks(workbenchStore(), date).records),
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
  if (quoteDays === undefined) quoteDays = poolFetchers === EASTMONEY_POOLS ? createQuoteDays({ getStore: cacheStore, now }) : null;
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
  // The last key board look's pools, for the plan's midday round: a look's record keeps
  // its members only at the close. Gone after a restart; the round then says so.
  let lookPools = null;
  // Every look goes through the cycle service and the Eastmoney gate; a
  // complete key look is handed to the mode, which switches a plan in force.
  const marketLooks = () =>
    (looks ??= createMarketLooks({
      store: workbenchStore(), cycle: cycleService(), market, fetchUpPool: gatedUpPool,
      judge: (record) => modeService().judge(record), current: (date) => modeService().modeNow(date), now, getPhase,
      // While the tape records, a key look's limit-up and 炸板 pools join the tape list (limit-ups first).
      seen: (record, { members, brokenMembers }) => {
        if (members) lookPools = { date: record.date, at: record.at, members, brokenMembers: brokenMembers ?? null };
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
  // For each code: its 炸板 count, whether it is in today's limit-up pool and
  // when that pool was received; nothing when the pool shown is not today's fresh, whole one.
  async function paperPoolFacts(symbols) {
    const facts = new Map();
    const pool = await strongestService().snapshot({ maxAgeMs: PAPER_POOL_MAX_AGE_MS });
    // A pool cut off at one page cannot say a code is not in it.
    if ((pool.state !== "ok" && pool.state !== "empty") || pool.truncated) return facts;
    const members = new Map(pool.groups.flatMap((group) => group.members).map((member) => [member.symbol, member]));
    for (const symbol of symbols) {
      const member = members.get(symbol);
      // receivedAt: when the pool shown was fetched (it may be up to PAPER_POOL_MAX_AGE_MS old).
      const fact = member ? { brokenCount: member.brokenCount, inUpPool: true } : { brokenCount: null, inUpPool: false };
      facts.set(symbol, { ...fact, receivedAt: pool.receivedAt ?? null });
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
  // plan rounds share this lane (model-lane.mjs). 09:20–09:30 is kept for the
  // auction round only on a trading day with the plan rounds on.
  const plansRunOn = (at) => planRounds === true && isKnownTradingDate(beijing(at).date) === true;
  let lane;
  const modelLane = () => (lane ??= createModelLane({ now, reserved: plansRunOn }));
  const lineModelService = () =>
    (lineModel ??= createLineModel({
      store: workbenchStore(), directory: linesRunDir, enabled: linesModelOn(), now, log: (line) => console.log(line),
      lane: modelLane(), configure: configureModel,
      // An answer leaves the plan rounds their time, on the same days.
      planAhead: (at) => (plansRunOn(at) ? nextPlanTime(at) : null),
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
  // What the answerer reads of them: those of the who-leads judgment and those the owner typed without naming one, with their ids.
  const answerRules = async () => {
    const memory = memoryService();
    return answerRulesOf(typeof memory.rules === "function" ? memory.rules() : memory.view().rules);
  };
  // The names of the stocks on each line's themes (merges followed), for the
  // namer: the theme list as the owner keeps it, nothing of the holdings.
  const namerMembers = (state) => lineMembersOf(themesService().list(), state);
  // The "who leads" answers, one a line a day, in the data directory.
  const answerBook = () => (answers ??= createAnswerBook({ store: workbenchStore(), now, newId: randomUUID }));
  // The owner's judged examples, in the data directory. Throws while the file
  // cannot be read, and is tried again at the next use: only what needs the
  // examples stops, never the lines service.
  let teachings = null;
  const teachingBook = () =>
    (teachings ??= createTeachingBook({ store: workbenchStore(), now, newId: randomUUID, lineOf: (id) => lineOf(lineService().state(), id)?.id }));
  // What the lines model was shown in `run`, or null when it is not there (its
  // folder goes after 45 days). A file that is there but cannot be read throws.
  const lineEvidenceOf = (run) => {
    if (typeof run !== "string" || !RUN_ID_RE.test(run)) return null;
    let text;
    try {
      text = readFileSync(join(linesRunDir, run, "evidence.json"), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    const evidence = JSON.parse(text);
    if (!isPlainObject(evidence)) throw new Error("evidence.json 里不是一个对象");
    return evidence;
  };
  // The stage the last key look of a day judged, from the look log.
  const stageOfDay = (date) => closingOf(readLooks(workbenchStore(), date).records)?.stage ?? null;
  // The live lines as of `date`: the day records up to it; the first 8 unless `limit` is given.
  const liveLinesOn = (date, limit) => {
    const records = new Map([...roleDayBook().days()].filter(([day]) => day <= date));
    return liveLinesOf({ state: lineService().state(), records, dates: [...records.keys()].sort(), limit });
  };
  // The answerer of a closed day: the board's facts, the kept flashes, the
  // who-leads judgment, the owner's rules and examples; nothing of the holdings. Only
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
    rules: answerRules,
    teachings: teachingBook,
    stageOf: stageOfDay,
    liveLines: (date) => liveLinesOn(date),
    allLiveLines: (date) => liveLinesOn(date, Infinity),
    wordsOf: (themeId) => themesService().list().find((theme) => theme.id === themeId)?.reasonWords ?? [],
    nameOf: (symbol, date) => roleDayBook().days().get(date)?.up?.[symbol]?.n ?? null,
    // The closed day must be in the day book with its reasons before any model is asked.
    dayBook: roleDayBook(),
    closesFor: quoteDays ? (date, symbols) => quoteDays.closesFor(date, symbols) : null,
    now,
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
      teachings: teachingBook, memory: memoryService, evidenceOf: lineEvidenceOf,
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
  // With them, the owner's examples of the line (taughtOn).
  function boardAnswerOf(themeId, today, pass = {}) {
    const line = boardLineOf(themeId);
    if (!line) return null;
    const book = answerBook();
    return { latest: book.latest(line.id), failed: book.failedLastRound(line.id), taught: taughtOn(line.id, book, pass) };
  }
  // The board is asked often: what is wrong with a part is said once, and again only after it went well.
  const taughtFaults = new Map();
  const taughtFault = (part, error) => {
    const fault = String(error?.message ?? error);
    if (taughtFaults.get(part) !== fault) console.error(`${part}：${fault}`);
    taughtFaults.set(part, fault);
  };
  const UNREAD = "行情栏没带上所有者教的例子";
  const UNPLACED = "例子是没动静还是没轮到，没算出来";
  const UNRULED = "起草的规矩跟哪条旧的对不上，没读出来";
  // The line's examples and where each stands, for its card; [] while they
  // cannot be read (one try a board: `pass`).
  function taughtOn(lineId, book, pass) {
    if (pass.unread) return [];
    let taught;
    try {
      const view = teachingBook().view(lineId);
      const symbols = new Set(view.map((example) => example.symbol));
      taught = view.map((example) => ({ ...standingOf(example, lineId, book), before: beforeOf(example, book), ...followUpOf(example, book, symbols, pass) }));
      taughtFaults.delete(UNREAD);
    } catch (error) {
      pass.unread = true;
      taughtFault(UNREAD, error);
      return [];
    }
    const day = book.lastDay();
    // A line judged again by itself is no round of the day: the others had no turn in it.
    // Nor is an answer asked before the example was there, however late it came.
    const passed = day === null ? [] : taught.filter((item) => item.state === "waiting" && book.ofDay(day).some((round) => (round.asked ?? round.at) > item.at && !Object.hasOwn(round, "revises")));
    if (passed.length) {
      if (pass.live === undefined) pass.live = liveIdsAfter(day);
      if (pass.live) for (const item of passed) item[pass.live.has(lineId) ? "skipped" : "cold"] = true;
    }
    return taught;
  }
  // An example as the card shows it, the line's failed rounds counted in.
  function standingOf(example, lineId, book) {
    const item = { ...example, cold: false, skipped: false };
    const failure = book.lastFailure(lineId);
    // A round stopped before the model is noted in the answer book alone.
    if (["waiting", "failed"].includes(item.state) && failure !== null && failure.at > item.at) {
      // The answerer no longer puts such a line first (line-answerer.mjs examplesFor).
      if (book.failedDays(lineId, item.at) >= GIVE_UP_DAYS) item.state = "gaveUp";
      else if (book.failedLastRound(lineId) !== null) item.state = "failed";
      if (item.state !== "waiting") item.reason = failure.reason;
    }
    // An older failure's reason stays in the book once the example is judged.
    if (!["failed", "gaveUp"].includes(item.state)) item.reason = null;
    return item;
  }
  // What the stock was before it was taught. Judged again on a later day than
  // it was taught on: as that day's last answer asked before then had it, null
  // when it did not name the stock.
  function beforeOf({ symbol, day, at, before, answerId }, book) {
    let answer = answerId === null ? null : book.byId(answerId);
    if (!answer?.revises || answer.day === day) return before;
    while (answer?.revises && (answer.asked ?? answer.at) > at) answer = book.byId(answer.revises);
    if (!answer || (answer.asked ?? answer.at) > at) return before;
    const said = (answer.answer?.stocks ?? []).find((stock) => stock.symbol === symbol);
    return said ? { identity: said.identity, suffix: said.suffix ?? null } : null;
  }
  // What came of an example: how far its line's re-judge got, the rule drafted
  // from it while the owner has not said (never shown to the model), how that
  // closed, and what else the re-judge changed (`taught`: the line's taught stocks).
  function followUpOf({ id, lesson, settled, open, answerId }, book, taught, pass) {
    // Its closing record may not have been written: the lesson says as much.
    const drafted = lesson === null || open ? null : lesson.same !== null ? "same" : lesson.text === null ? "only" : null;
    const choice = settled?.choice ?? drafted;
    return {
      judging: lineService().judgingOf?.(id) ?? null,
      proposal: open ? { text: lesson.text, against: lesson.against.map((ruleId) => rulesInForce(pass).get(ruleId)).filter(Boolean) } : null,
      closed: choice === null ? null : { choice, sameDay: choice === "same" ? rulesInForce(pass).get(settled?.ruleId ?? lesson?.same)?.day ?? null : null },
      changed: changedBy(answerId, book, taught),
    };
  }
  // The identities a re-judge gave otherwise than the answer it took the place of; [] for an evening's answer.
  function changedBy(answerId, book, taught) {
    const answer = answerId === null ? null : book.byId(answerId);
    const before = answer?.revises ? book.byId(answer.revises) : null;
    if (!before) return [];
    const was = new Map((before.answer?.stocks ?? []).map((stock) => [stock.symbol, stock.identity]));
    return (answer.answer?.stocks ?? [])
      .filter(({ symbol, identity }) => !taught.has(symbol) && was.has(symbol) && was.get(symbol) !== identity)
      .map(({ symbol, name, identity }) => ({ name, from: was.get(symbol), to: identity }));
  }
  // The owner's rules in force as the card shows them, by id: { id, text, day, settles }.
  // Read once a board; none while they cannot be read.
  function rulesInForce(pass) {
    if (pass.rules) return pass.rules;
    try {
      pass.rules = new Map(memoryService().rules().map(({ id, text, recordedAt, settles }) => [id, { id, text, day: beijing(new Date(recordedAt)).date, settles: Boolean(settles) }]));
      taughtFaults.delete(UNRULED);
    } catch (error) {
      pass.rules = new Map();
      taughtFault(UNRULED, error);
    }
    return pass.rules;
  }
  // The ids of every line live on `day`, once its answer round is over: a
  // waiting example's line had no turn (`skipped`) when it is one of them, and
  // was not live (`cold`) when not. Null when that cannot be said: the round is
  // still to come or going, the day book lacks the day, or a fault.
  function liveIdsAfter(day) {
    try {
      const pending = lineService().answersPending?.(day) === true;
      const live = pending || roleDayBook().reasonsOf(day) === null ? null : new Set(liveLinesOn(day, Infinity).map((line) => line.lineId));
      taughtFaults.delete(UNPLACED);
      return live;
    } catch (error) {
      taughtFault(UNPLACED, error);
      return null;
    }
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
  // What a plan round reads (plan-evidence-input.mjs), from the services here;
  // nothing of the holdings service or trades.jsonl is handed to it.
  let evidenceReader = null;
  const planEvidenceReader = () =>
    (evidenceReader ??= createPlanEvidenceReader({
      store: workbenchStore,
      board: boardService,
      themes: themesService,
      answers: answerBook,
      account: paperAccount,
      flashes: flashArchive,
      memory: memoryService,
      executor: planExecutor,
      plans: openPlanBook,
      market: () => market,
      books: planBooks,
      lastHooks: () => lastHooks,
      dayRecords: () => roleDayBook().days(),
      lookPools: () => lookPools,
      whoLeads: () => readWhoLeads(),
      judgmentOf: judgmentForAnswer,
      lunhuiDir: LUNHUI_DIR,
      log: (line) => console.error(line),
    }));
  let rounds = null;
  const planRoundsService = () =>
    (rounds ??= createPlanRounds({
      model: planModelService(),
      book: planBook(),
      executor: planExecutor(),
      evidence: (round, date, atIso) => planEvidenceReader().evidence(round, date, atIso),
      closeSettled: (date) => lineService().closeSettled(date),
      reviewed: (date) => planExecutor().state(date).reviewed,
      now,
      timers: planTimers,
      auctionOn: process.env.LUNHUI_PLAN_AUCTION !== "off",
      bookIds: planEvidenceReader().bookIds(),
      log: (line) => console.log(line),
    }));


  // What a version's own evidence says for the block, read from its run's folder once it can be read:
  // the names it gave its line ids (L1 → 旅游) and its stocks (sz002017 → 东信和平), and the owner's
  // identity of each buy (buy id → word).
  const evidenceWordsByRun = new Map();
  function evidenceWordsOf(version) {
    const none = { lineNames: {}, stockNames: {}, owners: {} };
    const run = version?.run;
    if (!isFilled(run) || !RUN_ID_RE.test(run)) return none;
    if (evidenceWordsByRun.has(run)) return evidenceWordsByRun.get(run);
    const words = { lineNames: {}, stockNames: {}, owners: {} };
    try {
      const evidence = JSON.parse(readFileSync(join(plansRunDir, run, "evidence.json"), "utf8"));
      const lines = Array.isArray(evidence?.lines) ? evidence.lines : [];
      for (const line of lines)
        if (isFilled(line?.id) && typeof line.name === "string") words.lineNames[line.id] = line.name;
      for (const [symbol, stock] of Object.entries(evidence?.stocks ?? {})) if (isFilled(stock?.name)) words.stockNames[symbol] = stock.name;
      for (const buy of Array.isArray(version.plan?.buys) ? version.plan.buys : []) {
        const owner = ownerIdentityOf({ lines }, buy);
        if (owner) words.owners[buy.id] = owner;
      }
    } catch {
      return none; // the ids are shown without names this time; read again next time
    }
    evidenceWordsByRun.set(run, words);
    return words;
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
      ledgerError: readable ? null : book.error() ?? "预案账本读不出来",
      ...evidenceWordsOf(inForce(plans, new Date(`${today}T${clock}+08:00`))),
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
  // An adoption or a settled identity by the lines service: its reasons for refusing are 400s.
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
      // `confirm: true` goes on after a 409 CONFIRM_NEEDED.
      path: /^\/api\/lines\/answers\/([^/]+)\/adopt$/,
      methods: {
        POST: async (req, res, [answerId]) => {
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => !["themeId", "symbol", "confirm"].includes(key)) ||
              !isFilled(input.themeId) || !isFilled(input.symbol) || (input.confirm !== undefined && input.confirm !== true))
            throw badRequest("采纳只带题材编号和股票代码，身份照那份答案里的。");
          const answer = keptAnswer(answerId);
          const proposed = (answer.answer?.stocks ?? []).find((stock) => stock?.symbol === input.symbol);
          if (!proposed) throw badRequest("这份答案里没有这只股票的这个身份。");
          json(res, 200, { theme: await adoptThrough(() => lineService().adopt({
            themeId: input.themeId, symbol: input.symbol, identity: proposed.identity, suffix: proposed.suffix ?? null, answerId: answer.id, confirm: input.confirm === true,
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
      // The owner settles a stock's identity on one theme, with why: the list
      // changes at once and the reason is kept as an example for the model.
      // The same opId again is answered with what was kept.
      path: /^\/api\/lines\/teach$/,
      methods: {
        POST: async (req, res) => {
          const input = await body(req, TEACH_BODY_LIMIT);
          const problem = teachProblem(input);
          if (problem) throw badRequest(problem);
          const result = await adoptThrough(() => lineService().teach({ ...input, why: input.why.trim(), by: input.by ?? "owner" }));
          json(res, result.duplicate ? 200 : 201, result);
        },
      },
    },
    {
      // What the owner says of the rule drafted from an example: record it, in
      // their own words or not, or not at all, and the old rules voided for it.
      // One already settled is answered with what was settled.
      path: /^\/api\/lines\/teach\/([^/]+)\/settle$/,
      methods: {
        POST: async (req, res, [id]) => {
          const input = await body(req, TEACH_BODY_LIMIT);
          if (!isPlainObject(input) || input.choice === undefined || Object.keys(input).some((key) => !["choice", "text", "voids"].includes(key)))
            throw badRequest("定规矩只带 choice，另外只能带 text 和 voids。");
          const result = await adoptThrough(() => lineService().settle({ ...input, id: pathPart(id) }));
          json(res, result.duplicate ? 200 : 201, result);
        },
      },
    },
    {
      // Takes an example back; the list stays. Takes no body, like DELETE.
      path: /^\/api\/lines\/teach\/([^/]+)\/void$/,
      methods: {
        POST: async (req, res, [id]) => {
          if (await hasBody(req)) {
            res.setHeader("Connection", "close");
            throw badRequest("撤例子不用带内容。");
          }
          json(res, 200, await adoptThrough(() => lineService().voidTeaching(pathPart(id))));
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
      // A PUT may say who edits (?by=session; the owner when left out).
      path: /^\/api\/themes\/(.+)$/,
      query: { PUT: ["by"] },
      methods: {
        PUT: async (req, res, [id], query) => {
          if (!THEME_ID_RE.test(id)) throw badRequest("题材编号不对，刷新页面后再试。");
          const by = query.get("by") ?? "owner";
          if (by !== "owner" && by !== "session") throw badRequest("by 只能是 owner 或 session。");
          const input = await body(req);
          if (!isPlainObject(input) || Object.keys(input).some((key) => !THEME_KEYS.includes(key)))
            throw badRequest(`保存题材只能带这些内容：${THEME_KEYS.join("、")}。`);
          if (input.id !== undefined && input.id !== id)
            throw badRequest("请求里的题材编号和地址里的不一样，刷新页面后再试。");
          const save = () => themesService().upsert({ ...input, id });
          // The lines service saves and records in one turn; without it the theme is still saved.
          let service = null;
          try {
            service = lineService();
          } catch (error) {
            console.error(`改题材后账本没记上：${error?.message ?? error}`);
          }
          let theme;
          try {
            theme = typeof service?.editTheme === "function" ? await service.editTheme(id, save, by) : await save();
          } catch (error) {
            // The themes service's reason is written for the page; pass it through.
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
          // A new word's theme waiting for room is made at the next look that finds its line on the main tier.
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
        // A route that takes a query names its keys (for every method, or by method), each given once at most.
        const queryKeys = Array.isArray(route.query) ? route.query : route.query?.[req.method] ?? null;
        if (url.search && (!queryKeys || [...url.searchParams.keys()].some((key) => !queryKeys.includes(key) || url.searchParams.getAll(key).length > 1)))
          throw badRequest(queryKeys ? `这个接口的查询参数只能是 ${queryKeys.join("、")}，各一个。` : "这个接口不带查询参数。");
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
  if (keepAwake) {
    const awake = keepAwakeService ?? createKeepAwake({ log: (message) => console.log(message) });
    server.once("listening", () => {
      try {
        awake.start();
      } catch (error) {
        console.error(`防睡没起来：${error?.message ?? error}`);
      }
    });
    server.once("close", () => awake.stop());
  }
  // A drill's files and the watch go when the server does; a mode service never used has neither.
  server.once("close", () => mode?.close?.());
  internals.set(server, {
    modelLane, quoteDays, lineModel: lineModelService, planModel: planModelService, paperAccount, paperPoolFacts,
    planEvidenceInput: (...args) => planEvidenceReader().input(...args),
    planEvidence: (...args) => planEvidenceReader().evidence(...args),
  });
  return server;
}

/**
 * The live service's options: every timer of the workbench on. LUNHUI_NEW_WORDS=off
 * keeps the new words' timer (and its asks to zzshare) off; the four plan rounds
 * run only with LUNHUI_PLAN_ROUNDS=on (off by default until the owner turns them on),
 * and the Mac is kept awake in trading hours only with LUNHUI_KEEP_AWAKE=on.
 */
export function liveServerOptions(env = process.env) {
  return {
    autoReview: true, autoNewWords: env.LUNHUI_NEW_WORDS !== "off", bootLines: true, watchSignals: true, keyLooks: true,
    paperWatch: true, xueqiuChrome: true, autoNews: true, planRounds: env.LUNHUI_PLAN_ROUNDS === "on",
    keepAwake: env.LUNHUI_KEEP_AWAKE === "on",
  };
}

// What the tests look at inside a server: the shared model lane, the models
// built on it, and the plan's evidence as a round would read it.
const internals = new WeakMap();
/** Tests only: the server's model lane, closes' reader, models, the account's pool facts and plan evidence readers. */
export function workbenchInternalsForTests(server) {
  return internals.get(server);
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // A review time that cannot be read stops the start, with its reason.
  parseReviewTime(process.env.LUNHUI_REVIEW_TIME);
  createWorkbenchServer(liveServerOptions()).listen(port, "127.0.0.1", () =>
    console.log(`Lunhui workbench: http://127.0.0.1:${port}`),
  );
}
