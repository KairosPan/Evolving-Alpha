// One line's "who leads" answer, by hand, on COPIES of the owner's files: the
// theme list, the lines ledger, the rules, the taught examples, the looks, the
// kept day records and the kept daily bars are copied into a temporary directory (the given
// directories are only read), the services are built on the copies with no
// source behind them (no quote, no pool, no daily-bar read: the bars are the
// copied daily-bars.json), the clock is that day 21:00 Beijing, and the
// answerer runs once for the theme's line, with the owner's identities taken
// out (stripRoles) unless --keep-roles is given. Of the answers kept, only
// those of days before --date are copied: the last one is shown to the model as
// in the evening, and one of that day would stop the line being asked. Without --yes nothing is sent to the model.
//
//   node scripts/who-leads-once.mjs --data ~/.lunhui/workbench --cache ~/.lunhui/workbench-cache \
//     --date 2026-12-14 --theme quantum [--no-ignition] [--headlines <手工标题.json>] [--work <dir>] [--keep-roles] \
//     [--teach <例子.json>] [--drop-rule <字样>]... [--rule <一句话>] [--judgment <判法.json>] (--dry | --yes)
//
// The copies also hold the kept flash archive (flash-*.json); --headlines adds to it.
// --work:        the working directory to use. A new or empty one is filled with
//                fresh copies; one left by an earlier run is reused as it is (its
//                stored answers stay, so the next day's run sees the last answer).
// --no-ignition: the copy of the theme loses its ignition (and its catalysts).
// --headlines:   handmade headlines ({ items: [{ date, title, url? }] }) are
//                written into the copy's flash archive, each at its day 09:00.
// --keep-roles:  leaves the owner's identities where the evening round has them.
// --teach:       one example or a list of them, { themeId?, symbol, name, day,
//                identity, why }, kept in the copy on the line of its theme
//                (themeId left out: --theme).
// --drop-rule:   voids, in the copy, every rule in use that has these words; may
//                be given more than once. Words no rule has: exit code 2.
// --rule:        records one rule of the who-leads judgment in the copy.
// --judgment:    another who-leads judgment file in place of the repo's.
// --teach, --drop-rule and --rule are refused on a --work dir left by an earlier
// run: they would be recorded twice.
// --dry:         builds the evidence the model would get, writes it into the
//                temporary directory and stops.
// --yes:         asks the model once (the real line model, counted in the copy).
// The last lines name the examples in the evidence, each with the rule drafted
// from it and the words of the rules it names (same, against), and the time taken.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createFlashArchive } from "../flash-archive.mjs";
import { answerRulesOf, judgmentForAnswer, readWhoLeads } from "../line-answer-evidence.mjs";
import { ANSWERS_FILE, createAnswerBook } from "../line-answers.mjs";
import { IDENTITIES } from "../line-answer-contract.mjs";
import { createAnswerer, isDirty } from "../line-answerer.mjs";
import { lineTagsOf, liveLinesOf } from "../line-days.mjs";
import { lineOf } from "../line-ledger.mjs";
import { createLineModel, parseLinesModelSwitch } from "../line-model.mjs";
import { isRealDate } from "../line-naming.mjs";
import { createLineService } from "../line-service.mjs";
import { createTeachingBook, TEACHINGS_FILE } from "../line-teachings.mjs";
import { closingOf, readLooks } from "../look-log.mjs";
import { isKnownTradingDate } from "../market-calendar.mjs";
import { createMarketBoardService } from "../market-board-service.mjs";
import { normalizeRule } from "../memory-rules.mjs";
import { createMemoryService } from "../memory-service.mjs";
import { createDayBook } from "../role-days.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";

const USAGE = "用法：node scripts/who-leads-once.mjs --data <数据目录> --cache <缓存目录> --date YYYY-MM-DD --theme <题材编号> [--no-ignition] [--headlines <手工标题.json>] [--work <工作目录>] [--keep-roles] [--teach <例子.json>] [--drop-rule <字样>]... [--rule <一句话>] [--judgment <判法.json>] (--dry | --yes)";
const DATA_FILES = ["themes.json", "lines.jsonl", "memory.jsonl", TEACHINGS_FILE, ANSWERS_FILE];
const LOOKS_RE = /^looks-\d{4}-\d{2}-\d{2}\.jsonl$/;
const CACHE_FILES = ["role-days.json", "daily-bars.json"];
const FLASH_RE = /^flash-\d{4}-\d{2}-\d{2}\.json$/;
const HANDMADE_NOTE = "手工标题：下面这些快讯是手工整理进副本的（不是工作台存下的快讯），时间一律写成那天 09:00。";
const NO_SOURCE = "验收脚本不接行情源。";

const LESSON_KEYS = ["symbol", "name", "day", "identity", "why"];
const TAUGHT_IDENTITIES = IDENTITIES.filter((word) => word !== "还看不出");
const MAX_WHY = 200;
const graphemes = new Intl.Segmenter("zh", { granularity: "grapheme" });
const isFilled = (value) => typeof value === "string" && value.trim() !== "";

function readJsonOf(flag, path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RangeError(`${flag} 的文件读不了（${path}）：${error.message}`);
  }
}

// The examples of --teach, checked as the page's are (server.mjs teachProblem,
// which it keeps to itself: a change there belongs here too).
function readLessons(path) {
  const saved = readJsonOf("--teach", path);
  const lessons = Array.isArray(saved) ? saved : [saved];
  if (!lessons.length) throw new RangeError("--teach 的文件里一条例子都没有。");
  for (const [i, lesson] of lessons.entries()) {
    const at = `--teach 第 ${i + 1} 条`;
    if (lesson === null || typeof lesson !== "object" || Object.keys(lesson).some((key) => key !== "themeId" && !LESSON_KEYS.includes(key)) ||
        !LESSON_KEYS.every((key) => isFilled(lesson[key])) || (lesson.themeId !== undefined && !isFilled(lesson.themeId)))
      throw new RangeError(`${at}要带 ${LESSON_KEYS.join("、")}，另外只能带 themeId，都是文字。`);
    if (!isRealDate(lesson.day)) throw new RangeError(`${at}的 day 要是 YYYY-MM-DD。`);
    if (!TAUGHT_IDENTITIES.includes(lesson.identity)) throw new RangeError(`${at}的身份只能是：${TAUGHT_IDENTITIES.join("、")}。`);
    if ([...graphemes.segment(lesson.why.trim())].length > MAX_WHY) throw new RangeError(`${at}的原因最多 ${MAX_WHY} 个字。`);
    if ([lesson.name, lesson.why].some((text) => isDirty(text) || /https?:|www\./i.test(text))) throw new RangeError(`${at}里不要写段落号或链接。`);
  }
  return lessons.map((lesson) => ({ ...lesson, why: lesson.why.trim() }));
}

function readJudgment(path) {
  const file = readJsonOf("--judgment", path);
  if (file?.id !== "who-leads" || !judgmentForAnswer(file).groups.some((group) => group.items.length))
    throw new RangeError(`--judgment 的文件不是“谁是龙头”的判法（${path}）。`);
  return file;
}

function parseArgs(argv) {
  const args = { yes: false, dry: false, noIgnition: false, keepRoles: false, dropRules: [], lessons: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--yes") args.yes = true;
    else if (flag === "--dry") args.dry = true;
    else if (flag === "--no-ignition") args.noIgnition = true;
    else if (flag === "--keep-roles") args.keepRoles = true;
    else if (["--data", "--cache", "--date", "--theme", "--headlines", "--work", "--teach", "--drop-rule", "--rule", "--judgment"].includes(flag)) {
      const value = argv[++i];
      if (value === undefined) throw new RangeError(`${flag} 后面要跟一个值`);
      if (flag === "--drop-rule") args.dropRules.push(value);
      else args[flag.slice(2)] = value;
    } else throw new RangeError(`不认识的参数：${flag}`);
  }
  for (const need of ["data", "cache", "date", "theme"]) if (!args[need]) throw new RangeError(`缺 --${need}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date) || isKnownTradingDate(args.date) !== true) throw new RangeError("--date 要是交易日历里的一个交易日。");
  if (args.yes && args.dry) throw new RangeError("--yes 和 --dry 只能选一个。");
  if (!args.dropRules.every(isFilled)) throw new RangeError("--drop-rule 后面要写规矩里的字样。");
  if (args.teach !== undefined) args.lessons = readLessons(args.teach);
  if (args.rule !== undefined) args.newRule = normalizeRule({ opId: randomUUID(), text: args.rule, by: "claude", note: "验收脚本记在副本里的", judgment: "who-leads" });
  if (args.judgment !== undefined) args.judgmentFile = readJudgment(args.judgment);
  return args;
}

// Every file of a directory (not its subdirectories) by name → sha256; none when it does not exist.
function hashesOf(dir, names = null) {
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const name of names ?? readdirSync(dir)) {
    const path = join(dir, name);
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    out.set(name, createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  return out;
}
const sameHashes = (a, b) => a.size === b.size && [...a].every(([name, hash]) => b.get(name) === hash);

// The source files the answer reads (those that exist): the theme list, the
// ledger, the rules and the looks; the day records, the daily bars and the kept flashes.
function sourceFiles(args) {
  const listed = (dir, re) => (existsSync(dir) ? readdirSync(dir).filter((name) => re.test(name)).sort() : []);
  return {
    data: [...DATA_FILES, ...listed(args.data, LOOKS_RE)].filter((name) => existsSync(join(args.data, name))),
    cache: [...CACHE_FILES, ...listed(args.cache, FLASH_RE)].filter((name) => existsSync(join(args.cache, name))),
  };
}

// The kept answers of days before `date`, line for line.
function answersBefore(path, date) {
  return readFileSync(path, "utf8").split("\n").filter((line) => {
    try {
      const day = JSON.parse(line)?.day;
      return typeof day === "string" && day < date;
    } catch {
      return false;
    }
  }).map((line) => `${line}\n`).join("");
}

// Copies them into `dataDir` and `cacheDir`; the sources are only read.
function copyInputs(args, files, dataDir, cacheDir) {
  for (const name of files.data) {
    if (name === ANSWERS_FILE) writeFileSync(join(dataDir, name), answersBefore(join(args.data, name), args.date), { mode: 0o600 });
    else copyFileSync(join(args.data, name), join(dataDir, name));
  }
  for (const name of files.cache) copyFileSync(join(args.cache, name), join(cacheDir, name));
}

// The working directory: --work when given (reused when it already holds a
// copy, made and filled when it is new or empty), else a new temporary one.
// A work dir is never inside the source dirs, nor are they inside it; one
// that is reused was made from the same sources (STAMP).
const STAMP = "who-leads-once.json";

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

function workDirectory(args) {
  if (!args.work) return { root: mkdtempSync(join(tmpdir(), "who-leads-once-")), reused: false };
  const root = realOf(args.work);
  const sources = { data: realOf(args.data), cache: realOf(args.cache) };
  for (const source of Object.values(sources)) {
    if (within(root, source) || within(source, root)) throw new RangeError(`--work ${root} 和源目录 ${source} 重叠了（不能在源目录里面，也不能包住源目录）。`);
  }
  const used = existsSync(root) && readdirSync(root).length > 0;
  if (used) {
    let stamp = null;
    try { stamp = JSON.parse(readFileSync(join(root, STAMP), "utf8")); } catch { /* none */ }
    if (!stamp) throw new RangeError(`--work ${root} 不是空的，也不是这个脚本留下的工作目录。`);
    if (stamp.data !== sources.data || stamp.cache !== sources.cache)
      throw new RangeError(`--work ${root} 是从别的源目录复制的（${stamp.data}、${stamp.cache}），不接着用。`);
    if (args.lessons.length || args.dropRules.length || args.newRule)
      throw new RangeError(`--work ${root} 是上一次留下的，再用 --teach、--drop-rule、--rule 会重复记。换一个新目录。`);
    return { root, reused: true };
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileSync(join(root, STAMP), `${JSON.stringify({ v: 1, ...sources })}\n`, { mode: 0o600 });
  return { root, reused: false };
}

// The run dirs under `dir` (each a model try), by name.
const runDirsIn = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : []);
function harnessOf(runDir) {
  try {
    const h = JSON.parse(readFileSync(join(runDir, "harness.json"), "utf8"));
    return { startedAt: h.startedAt ?? null, completedAt: h.completedAt ?? null, steps: h.steps ?? null, toolCalls: h.toolCalls ?? null };
  } catch {
    return null;
  }
}

// The copied daily bars by symbol, up to `date`: what the board's sector snapshot would hold.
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

const refuse = () => { throw new Error(NO_SOURCE); };
const offline = {
  market: { quotes: async () => refuse() },
  holdings: { view: async () => refuse() },
  watchlist: { list: async () => refuse() },
  mode: { boardSignals: async () => refuse(), driftAlert: async () => null },
};

// The handmade headlines as the flash archive keeps them, at their day 09:00.
function handmadeFlashes(file) {
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const items = Array.isArray(saved) ? saved : Array.isArray(saved?.items) ? saved.items : [];
  return items
    .filter((item) => typeof item?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date) && typeof item.title === "string" && item.title.trim())
    .map((item, i) => ({ id: `handmade-${i + 1}`, time: `${item.date} 09:00`, title: item.title.trim(), url: typeof item.url === "string" ? item.url : "" }));
}

const textOf = (value) => (typeof value === "string" ? value : "");
const md = (date) => (typeof date === "string" ? date.slice(5) : "?");

function printEvidence(evidence, facts, { keepRoles }) {
  console.log(`证据：${Buffer.byteLength(JSON.stringify(evidence))} 字节`);
  console.log(`股票 ${evidence.stocks.length} 只：${evidence.stocks.map((s) => `${s.id} ${s.symbol} ${s.name}${s.gain === null ? "" : `（${s.gain}%）`}`).join("、") || "没有"}`);
  const lead = facts;
  if (lead) {
    const names = (lead.columns ?? []).map((c) => c.name).join("、") || "没有";
    // With the identities taken out, the columns are the members with a 身位最高 or 涨幅第一 event; none such, the list's first 3.
    const telling = lead.events instanceof Map && [...lead.events.values()].some((events) => (events ?? []).some((event) => event?.kind === "highest" || event?.kind === "gainTop"));
    const how = keepRoles ? "" : telling
      ? "（按“身位最高 / 涨幅第一”事件挑的成员）"
      : "（没有哪只成员有“身位最高 / 涨幅第一”事件，按回退取了名单前 3 只）";
    console.log(`表的列：${names}${how}`);
  }
  if (evidence.ignition.kept) console.log(`起爆日：已定的 ${evidence.ignition.kept.date}（${evidence.ignition.kept.driver}）`);
  else {
    const candidates = evidence.ignition.candidates ?? [];
    console.log(`起爆日：没定，候选日 ${candidates.length} 个`);
    const titles = new Map(evidence.news.map((n) => [n.id, `${n.time} ${n.title}`]));
    for (const c of candidates) {
      console.log(`  ${c.id} ${c.date}：同线涨停 ${c.lineUp} 家、首板 ${c.firstBoards} 家；标题 ${c.news.length} 条`);
      for (const id of c.news) console.log(`    ${id} ${titles.get(id)}`);
    }
  }
  console.log(`事件 ${evidence.events.length} 条；标题 ${evidence.news.length} 条（起爆之后 ${evidence.after.length} 条）；规矩 ${evidence.rules.length} 条；那天模式栏的阶段：${evidence.stageToday ?? "没有"}；上一次的答案：${evidence.previous ? evidence.previous.date : "没有"}`);
}

// What an example taught, under it: the rule drafted from it, and the words of the rules it names.
function printLesson(lesson, wordsOf) {
  if (!lesson) {
    console.log("    还没写规矩");
    return;
  }
  console.log(`    写出来的规矩：${lesson.text ?? "没有（null：推不到别的票上）"}`);
  if (lesson.same) console.log(`    已经有的同一条（same）：${wordsOf(lesson.same)}`);
  for (const id of lesson.against) console.log(`    跟这条对不上（against）：${wordsOf(id)}`);
}

// The last lines of a run: what it was given of the owner's, the rules drafted
// (read off the copy: `lessonOf` an example's lasting id), and what it took.
function printTotals(evidence, { lessonOf, wordsOf, ms = null, tries = 0 }) {
  console.log(`证据里的例子 ${evidence.examples.length} 条${evidence.examples.length ? "：" : ""}`);
  for (const x of evidence.examples) {
    console.log(`  ${x.id} ${x.name} ${x.date} ${x.identity}：${x.why}${x.stock ? "" : "（这只不在表的列里）"}`);
    printLesson(lessonOf(evidence.hidden.examples.get(x.id)), wordsOf);
  }
  console.log(`要写规矩的例子：${evidence.lessons?.join("、") ?? "没有"}`);
  console.log(`规矩 ${evidence.rules.length} 条`);
  console.log(tries ? `用时 ${(ms / 1000).toFixed(1)} 秒，重试 ${tries - 1} 次` : "用时：没调模型");
}

// The switches that change the copy: --drop-rule, --rule, --teach. Everything
// is looked up before anything is written. `lineOfTheme`: a theme's line or null.
// What cannot be done is thrown as a RangeError.
function changeCopy(args, { memory, teachings, lineOfTheme }) {
  const inUse = memory.rules();
  const dropped = new Map();
  for (const words of args.dropRules) {
    const found = inUse.filter((rule) => rule.text.includes(words));
    if (!found.length) throw new RangeError(`--drop-rule：在用的规矩里没有一条带“${words}”。`);
    for (const rule of found) dropped.set(rule.id, rule);
  }
  const lessons = args.lessons.map((lesson) => {
    const themeId = lesson.themeId ?? args.theme;
    const line = lineOfTheme(themeId);
    if (!line) throw new RangeError(`--teach：“${themeId}”在线的账本里没有线，例子没处放。`);
    return { ...lesson, themeId, lineId: line.id, lineName: line.name };
  });
  if (args.newRule) {
    memory.recordRule(args.newRule);
    console.log(`副本里记了一条规矩：${args.newRule.text}`);
  }
  for (const rule of dropped.values()) {
    const { id, text } = rule;
    memory.voidRule(id, { opId: randomUUID() });
    console.log(`副本里作废了：${text}${answerRulesOf([rule]).length ? "" : "（它本来就不进“谁是龙头”的证据）"}`);
  }
  for (const lesson of lessons) {
    teachings.add({ ...lesson, opId: randomUUID(), by: "claude", answerId: null, before: null, evidenceFile: null });
    console.log(`副本里教了一条（${lesson.themeId}，线 ${lesson.lineId} ${lesson.lineName}）：${lesson.name} ${lesson.day} ${lesson.identity}：${lesson.why}`);
  }
}

function printComparison(resolved, example) {
  const rows = Array.isArray(example?.rows) ? example.rows : [];
  console.log(`和样板对照（${textOf(example?.title)}，${textOf(example?.scope)}）：`);
  console.log("| 股票 | 样板的身份 | 这次的身份 | 对上了吗 | 样板的话 | 这次的依据 |");
  console.log("|---|---|---|---|---|---|");
  const stocks = Array.isArray(resolved?.stocks) ? resolved.stocks : [];
  const named = new Set();
  const identityOf = (stock) => (stock ? `${stock.identity}${stock.suffix ? `，${stock.suffix}` : ""}` : "（没答）");
  const basisOf = (stock) => (stock?.basis ?? []).map((b) => `${md(b.date)} ${b.name}：${b.text}`).join("；") || "—";
  for (const row of rows) {
    const stock = stocks.find((s) => s.name === row.name);
    if (stock) named.add(stock.symbol);
    console.log(`| ${row.name} | ${row.tag} | ${identityOf(stock)} | ${stock?.identity === row.tag ? "是" : "否"} | ${row.text} | ${basisOf(stock)} |`);
  }
  for (const stock of stocks.filter((s) => !named.has(s.symbol))) console.log(`| ${stock.name} | （样板没有） | ${identityOf(stock)} | — | — | ${basisOf(stock)} |`);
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
  let root, reused;
  try {
    ({ root, reused } = workDirectory(args));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  const dataDir = join(root, "data");
  const cacheDir = join(root, "cache");
  const copied = sourceFiles(args);
  // The source files, hashed: checked again at the end.
  const before = { data: hashesOf(args.data, copied.data), cache: hashesOf(args.cache, copied.cache) };
  if (reused) console.log(`接着用上一次的工作目录（没有重新复制，之前存下的答案还在）：${root}`);
  else {
    mkdirSync(dataDir, { mode: 0o700 });
    mkdirSync(cacheDir, { mode: 0o700 });
    copyInputs(args, copied, dataDir, cacheDir);
    console.log(`复制进${args.work ? "新的工作目录" : "临时目录"}：${[...copied.data, ...copied.cache].join("、")}`);
  }
  try {
    await run(args, { root, dataDir, cacheDir });
  } finally {
    const after = { data: hashesOf(args.data, copied.data), cache: hashesOf(args.cache, copied.cache) };
    console.log(sameHashes(before.data, after.data) && sameHashes(before.cache, after.cache)
      ? "原目录里要读的文件跑前跑后一样。"
      : "注意：原目录里要读的文件跑前跑后不一样（可能是常驻服务在写，比如快讯），这个脚本只读不写。");
    console.log(`临时目录：${root}`);
  }
}

async function run(args, { root, dataDir, cacheDir }) {
  const { date } = args;
  const at = new Date(`${date}T21:00:00+08:00`);
  const now = () => new Date(at);
  const store = createStore({ dir: dataDir });
  const cache = createStore({ dir: cacheDir });
  const log = (line) => console.log(`  [日志] ${line}`);

  // The theme, in the copy only.
  const savedThemes = store.readJson("themes.json", null);
  const theme = savedThemes?.themes?.find?.((item) => item?.id === args.theme);
  if (!theme) {
    console.log(`题材名单里没有“${args.theme}”。`);
    process.exitCode = 1;
    return;
  }
  if (args.noIgnition) {
    delete theme.ignition;
    delete theme.catalysts;
    store.writeJson("themes.json", savedThemes);
    console.log(`副本里去掉了“${theme.name}”的起爆日和之后的催化。`);
  }
  const archive = createFlashArchive({ getStore: () => cache, now });
  const notes = [];
  if (args.headlines) {
    const flashes = handmadeFlashes(args.headlines);
    archive.add(flashes);
    notes.push(HANDMADE_NOTE, ...flashes.map((f) => `  ${f.time} ${f.title}`));
    console.log(`${HANDMADE_NOTE}共 ${flashes.length} 条。`);
  }

  const themes = createThemesService({ store });
  const dayBook = createDayBook({ getStore: () => cache, fetchDay: null, now });
  const answers = createAnswerBook({ store, now, newId: randomUUID });
  const lines = createLineService({ store, themes, reasons: null, dayBook, now, log, answers });
  const memory = createMemoryService({ store, now });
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
  const line = boardLineOf(theme.id);
  if (!line) {
    console.log(`“${theme.name}”在线的账本里没有线，答不了。`);
    process.exitCode = 1;
    return;
  }
  const teachings = createTeachingBook({ store, now, newId: randomUUID, lineOf: (id) => lineOf(lines.state(), id)?.id });
  try {
    changeCopy(args, { memory, teachings, lineOfTheme: boardLineOf });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.error(`${error.message}${args.work ? `\n这个工作目录里一条都没改（${root}）；改好开关后换一个新目录再跑。` : ""}`);
    process.exitCode = 2;
    return;
  }
  console.log(`题材：${theme.id} ${theme.name}；线：${line.id} ${line.name}（${line.owner === "agent" ? "agent 管" : "所有者管"}）；日期 ${date}，时钟定在北京 21:00`);
  console.log(args.keepRoles ? "身份：留着所有者定的，跟晚上那一轮一样（--keep-roles）" : "身份：去掉了所有者定的（stripRoles）");

  const realBoard = createMarketBoardService({
    themes, coreSectors: sectorsFromCopies({ themes, cache, date }), ...offline,
    strongest: null, dayBook, stageOf, lineOf: boardLineOf, headlines: (query) => archive.find(query), now,
  });
  const seen = { facts: null, evidence: null, reply: null, ms: null, tries: [] };
  const board = {
    async factsOf(options) {
      const facts = await realBoard.factsOf(options);
      seen.facts = facts.find((item) => item.themeId === theme.id) ?? null;
      return facts;
    },
  };

  // The live lines of that day; the line asked for is answered even when the rule does not call it live.
  const liveLines = (day) => {
    const records = dayBook.days();
    const dates = [...records.keys()].filter((d) => d <= day).sort();
    const live = liveLinesOf({ state: lines.state(), records, dates });
    if (live.some((item) => item.lineId === line.id)) {
      console.log("这条线按规则那天是活的。");
      return live;
    }
    console.log("这条线按规则那天不算活的；脚本指定了它，照样答。");
    const themeIds = [...lines.state().themes].filter(([, link]) => lineOf(lines.state(), link.lineId)?.id === line.id).map(([id]) => id);
    return [...live, { lineId: line.id, lineName: line.name, themeIds, lineUp: 0, words: [], stocks: new Map() }];
  };

  let model;
  const runsDir = join(root, "runs");
  if (args.dry) {
    model = {
      ready: async () => ({ ok: true }),
      request: async ({ evidence }) => {
        seen.evidence = evidence;
        return { status: "skipped", reason: "只建了证据，没调模型。" };
      },
    };
  } else {
    let enabled;
    try {
      enabled = parseLinesModelSwitch(process.env.LUNHUI_LINES_MODEL);
    } catch (error) {
      console.log(error.message);
      process.exitCode = 2;
      return;
    }
    // The count of the day is the copy's; the run directories go into the temporary directory.
    const real = createLineModel({ store, directory: runsDir, enabled, log });
    model = {
      ready: (kind) => real.ready(kind),
      async request(input) {
        seen.evidence = input.evidence;
        const started = Date.now();
        const had = new Set(runDirsIn(runsDir));
        seen.reply = await real.request(input);
        seen.ms = Date.now() - started;
        // Each try leaves a run dir: one, or two when the line model tried again.
        seen.tries = runDirsIn(runsDir).filter((name) => !had.has(name));
        return seen.reply;
      },
    };
  }

  // The owner's rules as the server hands them over; the answerer takes their paragraph numbers out.
  const rules = answerRulesOf(memory.rules());
  const withParas = rules.filter(({ text }) => /P\d{4}/.test(text)).length;
  if (withParas) console.log(`规矩 ${rules.length} 条里有 ${withParas} 条带段落号，答案员会去掉段落号再给模型。`);
  const judgment = args.judgmentFile ?? readWhoLeads();
  if (args.judgmentFile) console.log(`判法换成了：${args.judgment}`);
  const answerer = createAnswerer({
    model, board, lines, book: answers, archive, judgment,
    rules: () => rules, teachings,
    stageOf, liveLines,
    wordsOf: (themeId) => themes.list().find((item) => item.id === themeId)?.reasonWords ?? [],
    nameOf: (symbol, day) => dayBook.days().get(day)?.up?.[symbol]?.n ?? null,
    log,
  });
  const results = await answerer.answer({ date, at: at.toISOString(), only: [line.id], stripRoles: !args.keepRoles });

  if (!seen.evidence) {
    console.log(`没有建出证据：${JSON.stringify(results)}`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(join(root, "evidence.json"), JSON.stringify(seen.evidence, null, 2), { mode: 0o600 });
  if (notes.length) writeFileSync(join(root, "evidence-note.txt"), `${notes.join("\n")}\n`, { mode: 0o600 });
  printEvidence(seen.evidence, seen.facts, args);
  console.log(`证据写在：${join(root, "evidence.json")}${notes.length ? `（旁边 evidence-note.txt 写明了手工标题）` : ""}`);
  const drafted = { lessonOf: teachings.lessonOf, wordsOf: (id) => memory.ruleById(id)?.text ?? `（记忆里没有 ${id}）` };
  if (args.dry) {
    printTotals(seen.evidence, drafted);
    console.log("只建了证据，没调模型；加 --yes 会调一次模型。");
    return;
  }

  const result = results.find((item) => item.lineId === line.id) ?? null;
  const reply = seen.reply;
  const runDir = reply?.run ? join(runsDir, reply.run) : null;
  let harness = null;
  try { harness = runDir ? JSON.parse(readFileSync(join(runDir, "harness.json"), "utf8")) : null; } catch { /* no harness.json */ }
  const call = {
    at: new Date().toISOString(), date, theme: theme.id, lineId: line.id, noIgnition: args.noIgnition, keepRoles: args.keepRoles, handmade: Boolean(args.headlines),
    status: result?.status ?? reply?.status ?? null, reason: result?.reason ?? reply?.reason ?? null, run: reply?.run ?? null,
    ms: seen.ms, startedAt: harness?.startedAt ?? null, completedAt: harness?.completedAt ?? null,
    steps: harness?.steps ?? null, toolCalls: harness?.toolCalls ?? null,
    tries: seen.tries.length, // 0 when the model was not run (skipped), else 1 or 2
    // The try before the last, when there was one: its run and, if it got that far, its harness numbers.
    ...(seen.tries.length > 1 ? { earlierTries: seen.tries.filter((name) => name !== reply?.run).map((name) => ({ run: name, harness: harnessOf(join(runsDir, name)) })) } : {}),
  };
  appendFileSync(join(root, "calls.jsonl"), `${JSON.stringify(call)}\n`, { mode: 0o600 });
  console.log(`这一次：${call.status}${call.reason ? `（${call.reason}）` : ""}；试了 ${call.tries} 次；用了 ${call.ms === null ? "?" : (call.ms / 1000).toFixed(1)} 秒、${call.steps ?? "?"} 步、${call.toolCalls ?? "?"} 次工具调用（记在 ${join(root, "calls.jsonl")}）`);
  if (runDir) console.log(`这一轮的目录：${runDir}`);
  const took = { ...drafted, ms: seen.ms, tries: seen.tries.length };
  if (reply?.status !== "done") {
    printTotals(seen.evidence, took);
    return;
  }
  let raw = null;
  try { raw = readFileSync(join(runDir, "output.json"), "utf8"); } catch { /* not written */ }
  console.log("模型答的（原样）：");
  console.log(raw ?? JSON.stringify(reply.output, null, 2));
  const stored = answers.latest(line.id, { before: "9999-12-31" });
  console.log("核过之后的样子：");
  console.log(JSON.stringify(stored?.answer ?? null, null, 2));
  printComparison(stored?.answer, judgment.example);
  printTotals(seen.evidence, took);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
