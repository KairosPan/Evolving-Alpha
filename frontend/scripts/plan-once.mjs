// One plan round, by hand, on COPIES of the owner's files: the theme list,
// the lines ledger and answers, the rules, the looks, the paper account, its
// settings and plans (in the data directory), the day records, the daily bars
// and the kept flashes (in the cache directory) are copied into --work (the
// given directories are only read; the owner's real trades are not copied).
// The services are built on the copies with no source behind them (no pool,
// no daily-bar read, no quote: with --tape, the quotes are the tape's last
// books up to the round's time), the clock starts at the round's time on its
// day (the close round: the evening before the target day) and runs on from
// there, and the evidence of the round is built as the server builds it.
//
//   node scripts/plan-once.mjs --data <dir> --cache <dir> --date <目标交易日> \
//     --round close|pre|auction|midday --work <dir> [--tape <file>] [--pools <file>] (--dry | --yes)
//
// --work: a new or empty directory is filled with fresh copies; one this
//         script left is reused as it is (the plans it took stay in its copy,
//         so the auction round sees the pre round's version).
// --tape: a recorded day of quotes; its looks of the round's day up to the
//         round's time go to the copy's paper account (the auction round's
//         opens), and the newest book of each stock up to then is its quote
//         (the auction and midday rounds read it as the book, as the server
//         reads Tencent's: the members' numbers of today come from it).
// --pools: the limit-up and 炸板 pools of the day's last look, as the server
//         hands them to the midday round: { date, at, members: [{ symbol,
//         name, streak }], brokenMembers: [symbol] }.
// --dry:  builds the evidence, writes it into --work, prints its size, its
//         ids, and the two reading tools' size and an estimated token count
//         (preflight S18); no model.
// --yes:  asks the real plan model once (counted in the copy, no retry),
//         writes the Plan and its check against the evidence read back from
//         the file into --work, and adds it to --work/plans.json, the input of
//         replay-plan.mjs; a plan in before the deadline is taken in the copy.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAnalysisConfiguration } from "../analysis-config.mjs";
import { beijing } from "../exchange-rules.mjs";
import { createFlashArchive } from "../flash-archive.mjs";
import { planPreset } from "../harness/plan-plugin.mjs";
import { judgmentForAnswer, readWhoLeads } from "../line-answer-evidence.mjs";
import { createAnswerBook } from "../line-answers.mjs";
import { lineTagsOf } from "../line-days.mjs";
import { lineOf } from "../line-ledger.mjs";
import { createLineService } from "../line-service.mjs";
import { closingOf, readLooks } from "../look-log.mjs";
import { isKnownTradingDate, previousTradingDates } from "../market-calendar.mjs";
import { createMarketBoardService } from "../market-board-service.mjs";
import { REPO_ROOT } from "../memory-book.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { createModelLane } from "../model-lane.mjs";
import { createPaperAccount } from "../paper-account.mjs";
import { ROUNDS, validatePlan } from "../plan-contract.mjs";
import { createPlanEvidenceReader } from "../plan-evidence-input.mjs";
import { createPlanExecutor } from "../plan-executor.mjs";
import { createPlanBook, nextVersion } from "../plan-ledger.mjs";
import { createPlanModel, parsePlanModelSwitch } from "../plan-model.mjs";
import { ROUND_TIMES, targetOf } from "../plan-rounds.mjs";
import { lookOf } from "../quote-watcher.mjs";
import { createDayBook } from "../role-days.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";
import { readTapeFile } from "./replay-tape.mjs";

const USAGE = "用法：node scripts/plan-once.mjs --data <数据目录> --cache <缓存目录> --date <目标交易日> --round close|pre|auction|midday --work <工作目录> [--tape <带子文件>] [--pools <看盘涨停池文件>] (--dry | --yes)";
const LUNHUI_DIR = join(REPO_ROOT, "references", "lunhui");
// What a plan round reads; never trades.jsonl or the holdings.
const DATA_FILES = ["themes.json", "lines.jsonl", "line-answers.jsonl", "memory.jsonl", "paper-account.jsonl", "paper-settings.jsonl", "paper-plans.jsonl"];
const LOOKS_RE = /^looks-\d{4}-\d{2}-\d{2}\.jsonl$/;
const CACHE_FILES = ["role-days.json", "daily-bars.json"];
const FLASH_RE = /^flash-\d{4}-\d{2}-\d{2}\.json$/;
const STAMP = "plan-once.json";
const NO_SOURCE = "验收脚本不接行情源。";

export function parseArgs(argv) {
  const args = { yes: false, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--yes") args.yes = true;
    else if (flag === "--dry") args.dry = true;
    else if (["--data", "--cache", "--date", "--round", "--work", "--tape", "--pools"].includes(flag)) {
      const value = argv[++i];
      if (value === undefined) throw new RangeError(`${flag} 后面要跟一个值`);
      args[flag.slice(2)] = value;
    } else throw new RangeError(`不认识的参数：${flag}`);
  }
  for (const need of ["data", "cache", "date", "round", "work"]) if (!args[need]) throw new RangeError(`缺 --${need}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date) || isKnownTradingDate(args.date) !== true) throw new RangeError("--date 要是交易日历里的一个交易日。");
  if (!ROUNDS.includes(args.round)) throw new RangeError(`--round 要是 ${ROUNDS.join("、")} 之一。`);
  if (args.yes && args.dry) throw new RangeError("--yes 和 --dry 只能选一个。");
  return args;
}

/**
 * A rough token count of a text the model reads: a Han character or CJK
 * punctuation as 1.5, any other 3.5 characters as 1 (preflight S18: 200 KB
 * of mostly Chinese JSON is about 70–100k tokens). Only for sizing.
 */
export function estimateTokens(text) {
  const han = (text.match(/[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/gu) ?? []).length;
  return Math.round(han * 1.5 + (text.length - han) / 3.5);
}

// ---- the copies ----

// The real path of `path`: its nearest existing ancestor resolved, the rest appended.
function realOf(path) {
  let head = resolve(path);
  const rest = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) break;
    rest.unshift(basename(head));
    head = up;
  }
  return join(realpathSync(head), ...rest);
}
const within = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

function sourceFiles(args) {
  const listed = (dir, re) => (existsSync(dir) ? readdirSync(dir).filter((name) => re.test(name)).sort() : []);
  const present = (dir) => (name) => existsSync(join(dir, name)) && statSync(join(dir, name)).isFile();
  return {
    data: [...DATA_FILES, ...listed(args.data, LOOKS_RE)].filter(present(args.data)),
    cache: [...CACHE_FILES, ...listed(args.cache, FLASH_RE)].filter(present(args.cache)),
  };
}

function hashesOf(dir, names) {
  return new Map(names.filter((name) => existsSync(join(dir, name))).map((name) => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));
}
const sameHashes = (a, b) => a.size === b.size && [...a].every(([name, hash]) => b.get(name) === hash);

// --work: never inside the sources nor around them; a non-empty one only when this script left it from the same sources.
function workDirectory(args) {
  const root = realOf(args.work);
  const sources = { data: realOf(args.data), cache: realOf(args.cache) };
  for (const source of Object.values(sources)) {
    if (within(root, source) || within(source, root)) throw new RangeError(`--work ${root} 和源目录 ${source} 重叠了（不能在源目录里面，也不能包住源目录）。`);
  }
  // The live data's home is never written, whatever the sources are.
  const live = realOf(join(homedir(), ".lunhui"));
  if (within(root, live) || within(live, root)) throw new RangeError(`--work ${root} 和线上数据目录 ${live} 重叠了，换一个工作目录。`);
  if (existsSync(root) && readdirSync(root).length > 0) {
    let stamp = null;
    try { stamp = JSON.parse(readFileSync(join(root, STAMP), "utf8")); } catch { /* none */ }
    if (!stamp) throw new RangeError(`--work ${root} 不是空的，也不是这个脚本留下的工作目录。`);
    if (stamp.data !== sources.data || stamp.cache !== sources.cache)
      throw new RangeError(`--work ${root} 是从别的源目录复制的（${stamp.data}、${stamp.cache}），不接着用。`);
    return { root, reused: true };
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, STAMP), `${JSON.stringify({ v: 1, ...sources })}\n`, { mode: 0o600 });
  return { root, reused: false };
}

// ---- the services on the copies ----

// The copied daily bars by symbol, up to `date`.
function barsIn(cache, date) {
  const saved = cache.readJson("daily-bars.json", null);
  const out = new Map();
  for (const [key, entry] of Object.entries(saved?.v === 1 && saved.entries && typeof saved.entries === "object" ? saved.entries : {})) {
    const match = /^stock:((?:sh|sz)\d{6})$/.exec(key);
    if (!match || !Array.isArray(entry?.data?.bars)) continue;
    out.set(match[1], entry.data.bars.filter((bar) => typeof bar?.date === "string" && bar.date <= date).map((bar) => ({ ...bar })));
  }
  return out;
}

// A sector service that reads nothing: each theme's members with the copied bars.
function sectorsFromCopies({ themes, cache, date }) {
  return {
    async snapshot() {
      const bars = barsIn(cache, date);
      const observe = (member) => ({ symbol: member.symbol, name: member.name, bars: bars.get(member.symbol) ?? [] });
      return {
        date,
        cache: { state: "cached" },
        groups: themes.list().map((theme) => ({ id: theme.id, cores: theme.cores.map(observe), followers: theme.followers.map(observe) })),
      };
    },
  };
}

const refuseSource = () => { throw new Error(NO_SOURCE); };
const offline = {
  market: { quotes: async () => refuseSource(), books: async () => refuseSource() },
  holdings: { view: async () => refuseSource() },
  watchlist: { list: async () => refuseSource() },
  mode: { boardSignals: async () => refuseSource(), driftAlert: async () => null },
};

// The quotes the tape gives up to `atMs`: each stock's newest book, as the market service's quote (yuan),
// and as the book itself (the auction and midday rounds read the books, their members' today from them).
function tapeQuotes(lines, atMs) {
  const newest = new Map();
  for (const line of lines) {
    if (Date.parse(line.at) > atMs) break;
    const look = lookOf(line);
    for (const [symbol, b] of look.books) if (Number.isFinite(b.quotedMs) && b.quotedMs <= atMs) newest.set(symbol, b);
  }
  return {
    async quotes(symbols) {
      return {
        quotes: symbols.filter((symbol) => newest.has(symbol)).map((symbol) => {
          const b = newest.get(symbol);
          return { symbol, name: b.name, last: b.last / 100, previousClose: b.prevClose / 100, quotedAt: b.quotedAt, quality: "ok" };
        }),
      };
    },
    async books(symbols) {
      return symbols.filter((symbol) => newest.has(symbol)).map((symbol) => newest.get(symbol));
    },
  };
}

/** The round's day (the close round's: the trading day before `date`) and its start, ISO +08:00. */
export function roundStart(round, date) {
  const day = round === "close" ? previousTradingDates(date, 1)[0] : date;
  if (!day) throw new RangeError(`${date} 前一个交易日不在日历里。`);
  const at = `${day}T${ROUND_TIMES[round].from}+08:00`;
  if (targetOf(round, new Date(at)) !== date) throw new RangeError(`${round} 那一轮在 ${at} 出的不是 ${date} 的预案。`);
  return { day, at };
}

function buildServices({ dataDir, cacheDir, now, log, market, pools }) {
  const store = createStore({ dir: dataDir });
  const cache = createStore({ dir: cacheDir });
  const themes = createThemesService({ store });
  const dayBook = createDayBook({ getStore: () => cache, fetchDay: null, now });
  const answers = createAnswerBook({ store, now, newId: randomUUID });
  const lines = createLineService({ store, themes, reasons: null, dayBook, now, log, answers });
  const memory = createMemoryService({ store, now });
  const archive = createFlashArchive({ getStore: () => cache, now });
  const stageOf = (day) => closingOf(readLooks(store, day).records)?.stage ?? null;
  const boardLineOf = (themeId) => {
    try {
      const state = lines.state();
      const link = state.themes.get(themeId);
      const line = link ? lineOf(state, link.lineId) : null;
      if (!line) return null;
      const tags = lineTagsOf(state).get(line.id) ?? [];
      return { id: line.id, name: line.name, tagKeys: new Set(tags.map((item) => item.key)), tags: tags.map((item) => item.tag),
        lineWords: tags.filter((item) => item.match === "word").map((item) => item.tag), owner: link.owner };
    } catch {
      return null;
    }
  };
  const board = createMarketBoardService({
    themes, coreSectors: sectorsFromCopies({ themes, cache, date: beijing(now()).date }), ...offline,
    strongest: null, dayBook, stageOf, lineOf: boardLineOf, headlines: (query) => archive.find(query), now,
  });
  const plans = createPlanBook({ store, now });
  plans.start();
  let account = null;
  const executor = createPlanExecutor({ book: plans, account: () => account, now, log });
  // The hooks of the account's last good look, as the server keeps them (the auction round's opens).
  let lastHooks = null;
  account = createPaperAccount({
    store, now, log,
    triggers: {
      symbols: () => executor.triggers.symbols(),
      intents: (ctx) => {
        if (typeof ctx?.bookOf === "function") lastHooks = ctx;
        return executor.triggers.intents(ctx);
      },
      placed: (intent, result) => executor.triggers.placed(intent, result),
    },
    entryHolds: (ctx) => executor.entryHolds(ctx),
    planCancel: (order, ctx) => executor.planCancel(order, ctx),
  });
  account.start();
  const reader = createPlanEvidenceReader({
    store: () => store, board: () => board, themes: () => themes, answers: () => answers, account: () => account,
    flashes: () => archive, memory: () => memory, executor: () => executor, plans: () => plans, market: () => market,
    books: (symbols) => market.books(symbols), lastHooks: () => lastHooks, dayRecords: () => dayBook.days(), lookPools: () => pools,
    whoLeads: () => readWhoLeads(), judgmentOf: judgmentForAnswer, lunhuiDir: LUNHUI_DIR, log,
  });
  return { store, account, executor, plans, reader };
}

// ---- the round ----

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

/** Runs the round on the copies in --work; prints with `print`. → { root, evidenceFile, result? } */
export async function planOnce(args, { print = console.log, env = process.env } = {}) {
  const { round, date } = args;
  const { day, at } = roundStart(round, date);
  const auctionOn = env.LUNHUI_PLAN_AUCTION !== "off";
  const tape = args.tape ? readTapeFile(args.tape) : null;
  const { root, reused } = workDirectory(args);
  const dataDir = join(root, "data");
  const cacheDir = join(root, "cache");
  const copied = sourceFiles(args);
  const before = { data: hashesOf(args.data, copied.data), cache: hashesOf(args.cache, copied.cache) };
  if (reused) print(`接着用上一次的工作目录（没有重新复制，副本里之前收下的预案还在）：${root}`);
  else {
    mkdirSync(dataDir, { mode: 0o700 });
    mkdirSync(cacheDir, { mode: 0o700 });
    for (const name of copied.data) copyFileSync(join(args.data, name), join(dataDir, name));
    for (const name of copied.cache) copyFileSync(join(args.cache, name), join(cacheDir, name));
    print(`复制进工作目录：${[...copied.data, ...copied.cache].join("、") || "（源目录里没有要读的文件）"}`);
  }
  try {
    return { root, ...(await runRound(args, { root, dataDir, cacheDir, day, at, auctionOn, tape, print, env })) };
  } finally {
    const after = { data: hashesOf(args.data, copied.data), cache: hashesOf(args.cache, copied.cache) };
    print(sameHashes(before.data, after.data) && sameHashes(before.cache, after.cache)
      ? "原目录里要读的文件跑前跑后一样。"
      : "注意：原目录里要读的文件跑前跑后不一样（可能是常驻服务在写），这个脚本只读不写。");
  }
}

async function runRound(args, { root, dataDir, cacheDir, day, at, auctionOn, tape, print, env }) {
  const { round, date } = args;
  const startMs = Date.parse(at);
  // The tape's looks of the round's day up to its start, handed to the copy's account.
  const fed = tape ? tape.lines.filter((line) => Date.parse(line.at) <= startMs && beijing(new Date(line.at)).date === day) : [];
  // The clock: fixed while the services are built and the tape is fed (at the first look fed, else the
  // round's start), then the round's start running on with the wall clock.
  let fixed = fed.length ? Date.parse(fed[0].at) : startMs;
  let wallStart = Date.now();
  const now = () => new Date(fixed ?? startMs + (Date.now() - wallStart));
  const log = (line) => print(`  [日志] ${line}`);
  const market = tape ? tapeQuotes(tape.lines, startMs) : offline.market;
  const pools = args.pools ? JSON.parse(readFileSync(args.pools, "utf8")) : null;
  const services = buildServices({ dataDir, cacheDir, now, log, market, pools });
  for (const line of fed) {
    const look = lookOf(line);
    fixed = look.at.getTime();
    services.account.onLook(look);
  }
  if (tape) print(`带子 ${tape.lines.length} 行${tape.damaged ? `，坏行 ${tape.damaged}` : ""}；交给副本账户的：${day} ${ROUND_TIMES[round].from} 以前的 ${fed.length} 眼`);
  fixed = null;
  wallStart = Date.now();
  print(`${round} 那一轮，目标交易日 ${date}；时钟从北京 ${day} ${ROUND_TIMES[round].from} 起走；竞价里的四种${auctionOn ? "收" : "不收（LUNHUI_PLAN_AUCTION=off）"}`);

  const bookIds = services.reader.bookIds();
  const evidence = await services.reader.evidence(round, date, at);
  const evidenceFile = join(root, `evidence-${date}-${round}.json`);
  writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2), { mode: 0o600 });
  const reads = planPreset(evidence, { round, auctionOn, bookIds }).reads;
  const readBytes = reads.map(([, , text]) => Buffer.byteLength(text));
  const tokens = reads.map(([, , text]) => estimateTokens(text));
  print(`证据 ${kb(evidence.size.bytes)}（超过 ${kb(evidence.size.budget)} 才裁${evidence.size.over ? "，裁完还超" : ""}）；编号 ${evidence.ids.size} 个；股票 ${Object.keys(evidence.stocks).length} 只`);
  print(`两个工具读的：${reads.map(([name], i) => `${name} ${kb(readBytes[i])}、约 ${tokens[i]} token`).join("；")}；合计 ${kb(readBytes[0] + readBytes[1])}、约 ${tokens[0] + tokens[1]} token（粗估：汉字 1.5、其余 3.5 个字符 1）`);
  if (Object.keys(evidence.trimmed).length) print(`裁掉的：${Object.entries(evidence.trimmed).map(([k, n]) => `${k} ${n}`).join("、")}`);
  if (evidence.missing.length) print(`没读到的：${evidence.missing.join("、")}`);
  print(`证据写在：${evidenceFile}`);
  const sizing = { bytes: evidence.size.bytes, budget: evidence.size.budget, ids: evidence.ids.size, readBytes, tokens };
  if (args.dry) {
    print("只建了证据，没调模型；加 --yes 会调一次模型。");
    return { evidenceFile, sizing };
  }
  return { evidenceFile, sizing, result: await askOnce(args, { root, dataDir, evidence, bookIds, auctionOn, day, now, log, print, services, env }) };
}

async function askOnce(args, { root, dataDir, evidence, bookIds, auctionOn, day, now, log, print, services, env }) {
  const { round, date } = args;
  const times = ROUND_TIMES[round];
  const startBy = new Date(`${day}T${times.startBy}+08:00`);
  const deadline = new Date(`${day}T${times.deadline}+08:00`);
  const enabled = parsePlanModelSwitch(env.LUNHUI_PLAN_MODEL);
  // Counted in the copy; one try (no retry), its run directory in --work.
  const model = createPlanModel({
    store: createStore({ dir: dataDir }), directory: join(root, "runs"), lane: createModelLane({ now }), enabled,
    configure: loadAnalysisConfiguration, now, log,
  });
  const started = Date.now();
  const answer = await model.request({ round, evidence, startBy, deadline, retry: false, auctionOn, bookIds });
  const received = now();
  const late = received.getTime() >= deadline.getTime();
  const call = {
    at: new Date().toISOString(), date, round, status: answer.status, reason: answer.reason ?? null, code: answer.code ?? null,
    run: answer.run ?? null, ms: Date.now() - started, received: received.toISOString(), late,
  };
  appendFileSync(join(root, "calls.jsonl"), `${JSON.stringify(call)}\n`, { mode: 0o600 });
  print(`这一次：${answer.status}${answer.reason ? `（${answer.reason}）` : ""}；用了 ${(call.ms / 1000).toFixed(1)} 秒${answer.run ? `；运行目录 ${join(root, "runs", answer.run)}` : ""}（记在 ${join(root, "calls.jsonl")}）`);
  if (answer.status !== "done") return call;

  // The check replay-plan.mjs makes: against the evidence as the file gives it back (preflight S17).
  const fromFile = JSON.parse(JSON.stringify(evidence));
  let check;
  try {
    validatePlan(answer.output, fromFile, { round, auctionOn, bookIds });
    check = { ok: true, error: null };
  } catch (error) {
    check = { ok: false, error: `${error?.category ? `[${error.category}] ` : ""}${error?.message ?? error}` };
  }
  const receivedIso = `${beijing(received).date}T${beijing(received).clock}+08:00`;
  const planFile = join(root, `plan-${date}-${round}.json`);
  writeFileSync(planFile, JSON.stringify({ at: receivedIso, round, run: answer.run, late, check, plan: answer.output }, null, 2), { mode: 0o600 });
  print(`交上来的预案写在：${planFile}；按文件里的证据再核一遍：${check.ok ? "过了" : `没过：${check.error}`}`);
  if (late) print(`${beijing(received).clock} 才交上来，过了 ${times.deadline}：线上不收，副本里也不收。`);
  else {
    const version = nextVersion(services.plans.day(date));
    services.plans.append({
      v: 1, kind: "version", id: `${date}:v${version}`, at: receivedIso, date, version, round, run: answer.run ?? null,
      effectiveAt: times.effective ? `${day}T${times.effective}+08:00` : receivedIso, plan: answer.output,
    });
    print(`副本里收下了，是 ${date} 的第 ${version} 版。`);
  }
  // The input of replay-plan.mjs, one entry a plan taken.
  const plansFile = join(root, "plans.json");
  let list = [];
  try { list = JSON.parse(readFileSync(plansFile, "utf8")); } catch { /* the first */ }
  if (!late) {
    list.push({ at: receivedIso, round, plan: answer.output, evidence: fromFile });
    writeFileSync(plansFile, JSON.stringify(list, null, 2), { mode: 0o600 });
    print(`加进了 ${plansFile}（replay-plan.mjs 的 --plans）。`);
  }
  return { ...call, check };
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (!args.yes && !args.dry) {
    console.log("这会真实调用一次模型。只看证据加 --dry；确认要跑，加上 --yes。");
    return;
  }
  try {
    await planOnce(args);
  } catch (error) {
    console.error(error?.message ?? error);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
