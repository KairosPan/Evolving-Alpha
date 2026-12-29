// The lines service: the ledger in lines.jsonl (line-ledger.mjs) put to work.
// bootstrap() makes a line of every theme the ledger does not know (all of
// them on an empty ledger; a look and a close do the same); look() groups a
// limit-up pool by lines (line-groups.mjs), moves the theme list by the rules
// (line-themes.mjs) and records each change; closeDay() hands the day's
// unnamed candidates to the namer and, once that call has ended, the closed
// day to the answerer ("who leads"); decide() and undo() write decisions and
// undos; changes() says in words what was changed about a trading day (the
// record's `day`, else the Beijing date it was written), with the agent's own
// reason for each (the model's or a session's); recheck() reads a review's candidates again from the
// ledger as it stands (the model answers after the day's review is saved).
//
// A "who leads" answer (line-answer-contract.mjs, Resolved) lands through
// applyAnswer(): the ignition the model picked goes on the line (line.ignition),
// the driver and what came after on its catalyst (line.catalyst), and both on
// the line's agent themes (theme.change, action "ignition"); an owner's theme
// only gets a proposal. Identities are never written by it: the owner adopts
// one with adopt() (which asks first when that would overwrite what the owner
// settled since, or a stock taught), or settles one with a reason with teach()
// (theme.change, action "role"; the reason is kept as an example in
// teachings.jsonl, and the line is judged again at once), and says with settle()
// what becomes of the rule drafted from it (line-settle.mjs); an owner's theme takes
// an answer's ignition with adoptIgnition(). Theme writes are recorded with
// the whole theme before and after, so the rules' hand-edit check still finds
// the agent's own last write, and every one can be undone.
//
// Every write goes through one promise chain, so two calls never interleave
// their reads and appends. The day's reasons are found before a look (or a
// close) takes its turn, and an ask for them waits askTimeoutMs at most: what
// the reason book already holds is used and the ask finishes in the background
// for the next look. So a busy Tonghuashun gate never holds up an undo or a
// decision. The namer (and the answerer) is never awaited inside a look or a close: its calls are kept for
// settled().
//
// Besides the ledger kinds, the file keeps one note the fold skips:
//   { v: 1, id, at, by: "rule", run: null, why: <reason>, evidence: [], day, kind: "theme.noRoom", themeId, lineId, name, origin? }
// written at most once a trading day per theme (or per line still without one);
// `origin` (a new word's) when the theme was a new word's line's.
import { randomUUID } from "node:crypto";
import { LEDGER_FILE, ROUND_WHY, foldLedger, lineOf, planDecision, planUndo, tagKey } from "./line-ledger.mjs";
import { groupByLines, meetsNamingBar, lineCounts } from "./line-groups.mjs";
import { pickRound, unboundTagsOf, handKeysOf, tagsOfGroup } from "./line-neighbors.mjs";
import { HAND_EDITED_WHY, QUIET_DAYS, handEdited, planThemeSync, themeForLine, wordsOf } from "./line-themes.mjs";
import { newWordTheme } from "./new-word-theme.mjs";
import { noRoomReason } from "./themes-service.mjs";
import { DEFAULT_ROLE_WORDS, identityOf, withIdentity } from "./role-identity.mjs";
import { shortRole } from "./role-tracks.mjs";
import { conflict } from "./line-teachings.mjs";
import { ruleOfExample, settleExample } from "./line-settle.mjs";
import { NOT_IN_DAY_BOOK } from "./line-answerer.mjs";
import { getMarketSession, getWorkbenchPhase, previousTradingDates } from "./market-calendar.mjs";
import { MAX_CANDIDATES, newsLinks } from "./line-naming.mjs";
import { newWordCandidates } from "./new-word-candidates.mjs";
import { dayOfPool, lineBelongsOf, lineStages, stageLabel, stageSaid, stageSentence } from "./line-stages.mjs";
import { planThemeFold, themesSharingLines } from "./line-themes.mjs";

const NO_ROOM = "theme.noRoom";
const BOOT_WHY = "起步";
const AGENT_NOTE_RE = /^\d{4}-\d{2}-\d{2} (盘中自动加的|收盘后自动加的)：/;
const POOL_URL = "https://data.10jqka.com.cn/datacenterph/limitup/limtupInfo.html";
const CHANGED_SINCE = "这个题材之后又改过，撤回会盖掉后来的改动。先在行情栏里改它。";
const CLOSE_MIN_LIMIT_UPS = 3;
const ASK_TIMEOUT_MS = 5_000;
// A close's answer whose day was not in the day book yet, or that a plan round
// goes before, is tried again this often, this many times at most for each (same date);
// so is a taught line's re-judge.
const ANSWER_RETRY_MS = 10 * 60_000;
const ANSWER_RETRIES = 6;
// A close round the model did not come through for (its naming, or a line's
// answer) is made again this long after, this many times a day at most.
const CLOSE_RETRY_MS = 30 * 60_000;
const CLOSE_RETRIES = 2;
const MODEL_OFF = "模型关着。";
const PLAN_FIRST = "排在预案后面。";
const JUDGE_ERRORED = "这一轮出错了。";
const DECIDE_BY = new Set(["model", "owner", "session"]);
const AGENT_BY = new Set(["model", "session"]);
const ROUND_WORDS = new Set(Object.values(ROUND_WHY));
const RULE_ONLY = "题材的归属和改动只由规则来记。";
const WORD_BY_HOST = "按词归只由宿主给新词记，或者由你定。";
const NOT_LISTED = "名单里没有这个题材，刷新页面后再试。";
const KEEPER_ONLY = "交给谁管只改归谁管，不改题材挂在哪条线上。";
const UNREADABLE_RECORD = "这条记录看不懂，没有撤回。";
const NO_ANSWER = "没有这份答案，刷新页面后再试。";
const NO_THEME = "没有这个题材，刷新页面后再试。";
const NOT_ITS_THEME = "这份答案说的不是这个题材。";
const NOT_IN_ANSWER = "这份答案里没有这只股票的这个身份。";
const NOT_ON_THEME = "这个题材里没有这只股票。";
const NO_IGNITION = "这份答案没有起爆日和驱动。";
const ANSWER_WHY = "模型答“谁是龙头”";
const isNewWordOrigin = (r) => r?.origin?.kind === "newWord" && typeof r.origin.word === "string" && r.origin.word !== "";
const ADOPT_WHY = "你采纳了模型的提议";
const NO_EXAMPLE = "没有这条例子，刷新页面后再试。";
const UNDO_VOID_WHY = "定下的身份撤回了";
const EDIT_WHY = Object.freeze({ owner: "你在编辑框里改的", session: "会话里改的" });
const VOID_WHY = Object.freeze({ owner: "你在编辑框里改了它的身份", session: "会话里改了它的身份" });

// Refusals and faults of teaching, as the page is told them.
const failure = (httpStatus, code, message) => Object.assign(new Error(message), { httpStatus, code });
const notRecorded = () => failure(503, "LEDGER_WRITE_FAILED", "账本没写进去，名单没有改，再试一次。");
const halfRecorded = () => failure(503, "LEDGER_WRITE_HALF", "名单改了，但没记进账本，撤不回来；请刷新页面核对。");
const teachingsUnread = () => failure(503, "TEACHINGS_UNREADABLE", "存原因的文件读不出来，什么都没改，稍后再试。");
const exampleVoided = () => failure(409, "OPERATION_CONFLICT", "这条例子已经撤了，刷新页面后再试。");
const changedAfterTeach = () => failure(409, "OPERATION_CONFLICT", "这只票的身份之后又变过，刷新页面后再试。");
const confirmNeeded = (message) => failure(409, "CONFIRM_NEEDED", message);
const exampleNotStored = (listChanged) => failure(503, "TEACH_HALF", listChanged ? "名单改了，原因没存上，再点一次。" : "原因没存上，再点一次。");

const BEIJING_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const beijingDate = (iso) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? BEIJING_DATE.format(ms) : null;
};
const BEIJING_CLOCK = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const isoOf = (at) => new Date(at).toISOString();
// The trading day a record is about: its own `day`, else the Beijing date it was written.
const dayOf = (r) => (typeof r?.day === "string" ? r.day : beijingDate(r?.at));
// The instant a trading day closes (15:00 Beijing).
const closeOf = (date) => Date.parse(`${date}T15:00:00+08:00`);
// The latest trading day closed at `at` (Beijing): today after the close,
// else the trading day before; null during the session or off the calendar.
function latestClosedDay(at) {
  const session = getMarketSession(at);
  if (session.status === "postmarket") return session.date;
  return session.expectedQuoteDate && session.expectedQuoteDate !== session.date ? session.expectedQuoteDate : null;
}

// Key-order-free structural form, so only values (and array order) matter.
function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canon(value[k])]));
  return value;
}
// No sources and an empty list of them are the same (undoing an edit that added some leaves an empty one).
const withoutEmpty = (theme) => {
  if (!Array.isArray(theme?.sources) || theme.sources.length > 0) return theme ?? null;
  const { sources, ...rest } = theme;
  return rest;
};
const sameTheme = (a, b) => JSON.stringify(canon(withoutEmpty(a))) === JSON.stringify(canon(withoutEmpty(b)));
// A limit-up's whole reason ("a+b"), as the day book keeps it or from its tags;
// a word counts when it is found anywhere in it (line-days.mjs belongsTo).
const reasonText = (reason) => (typeof reason === "string" ? reason : Array.isArray(reason) ? reason.join("+") : "");
const hasWord = (text, words) => text !== "" && words.some((word) => text.includes(word));

// --- Words for the changes list ---------------------------------------------

const membersOf = (theme) => [...(theme?.cores ?? []), ...(theme?.followers ?? [])];
const names = (members) => members.map((m) => m.name).join("、");
const identityWord = (role) => (identityOf(role) ?? shortRole(role)) || "没写身份";
const monthDay = (date) => (typeof date === "string" ? date.slice(5) : "");

// The stocks on both lists whose identity word is not the same: [{ symbol, name, from, to }], roles whole.
function identityChanges(before, after) {
  const had = new Map(membersOf(before).map((m) => [m.symbol, m.role]));
  return membersOf(after)
    .filter((m) => had.has(m.symbol) && identityOf(had.get(m.symbol)) !== identityOf(m.role))
    .map((m) => ({ symbol: m.symbol, name: m.name, from: had.get(m.symbol), to: m.role }));
}

// The stocks an edit put on the list with an identity, as identityChanges gives
// them; a role the list gives by itself (龙头, 同题材观察) is nobody's word.
function identitiesAdded(before, after) {
  const had = new Set(membersOf(before).map((m) => m.symbol));
  return membersOf(after)
    .filter((m) => !had.has(m.symbol) && identityOf(m.role) !== null && !DEFAULT_ROLE_WORDS.has(m.role))
    .map((m) => ({ symbol: m.symbol, name: m.name, from: null, to: m.role }));
}

// What a hand edit changed: identities, who came and went, the name; anything
// else (a note, the order, the words) only as changed content.
function editText(before, after) {
  const turned = identityChanges(before, after);
  const had = new Set(membersOf(before).map((m) => m.symbol));
  const has = new Set(membersOf(after).map((m) => m.symbol));
  const added = membersOf(after).filter((m) => !had.has(m.symbol));
  const gone = membersOf(before).filter((m) => !has.has(m.symbol));
  const said = new Set(turned.map((x) => x.symbol));
  const stayed = (list) => (list ?? []).filter((m) => had.has(m.symbol) && has.has(m.symbol)).map((m) => (said.has(m.symbol) ? { ...m, role: null } : m));
  const rest = (theme) => ({ ...theme, name: null, cores: stayed(theme?.cores), followers: stayed(theme?.followers) });
  const parts = turned.map((x) => `${x.name} ${identityWord(x.from)} → ${identityWord(x.to)}`);
  if (added.length) parts.push(`加 ${names(added)}`);
  if (gone.length) parts.push(`去 ${names(gone)}`);
  if (before?.name !== after?.name) parts.push(`改名 ${before?.name} → ${after?.name}`);
  if (parts.length === 0 || !sameTheme(rest(before), rest(after))) parts.push("改了内容");
  return parts.join("；");
}

function themeChangeText(r) {
  const name = r.after?.name ?? r.before?.name ?? r.themeName ?? r.themeId;
  switch (r.action) {
    case "create": return `新建题材“${name}”`;
    case "rename": return `题材改名：${r.before?.name} → ${r.after?.name}`;
    case "members": {
      const had = new Set(membersOf(r.before).map((m) => m.symbol));
      const has = new Set(membersOf(r.after).map((m) => m.symbol));
      const parts = [];
      const added = membersOf(r.after).filter((m) => !had.has(m.symbol));
      const gone = membersOf(r.before).filter((m) => !has.has(m.symbol));
      if (added.length) parts.push(`加 ${names(added)}`);
      if (gone.length) parts.push(`去 ${names(gone)}`);
      return `题材“${name}”换了成员：${parts.length ? parts.join("；") : "只调了先后"}`;
    }
    case "append": {
      const had = new Set(membersOf(r.before).map((m) => m.symbol));
      return `给你的题材“${name}”追加：${names(membersOf(r.after).filter((m) => !had.has(m.symbol)))}`;
    }
    case "retire": return `撤掉题材“${name}”：${r.why}`;
    case "role": {
      const had = new Map(membersOf(r.before).map((m) => [m.symbol, m.role]));
      const changed = membersOf(r.after).find((m) => had.has(m.symbol) && had.get(m.symbol) !== m.role);
      if (changed && r.teach) return `${r.by === "owner" ? "你" : "Claude 代你"}定了题材“${name}”里 ${changed.name} 的身份：${identityWord(had.get(changed.symbol))} → ${identityWord(changed.role)}`;
      return changed ? `采纳了题材“${name}”里 ${changed.name} 的身份：${had.get(changed.symbol)} → ${changed.role}` : `题材“${name}”改了身份`;
    }
    case "ignition": {
      const date = r.after?.ignition?.date;
      return date && date !== r.before?.ignition?.date ? `题材“${name}”的起爆日写成 ${monthDay(date)}` : `题材“${name}”的催化更新了`;
    }
    case "edit": return `题材“${name}”手工改过：${editText(r.before, r.after)}`;
    default: return `题材“${name}”改了`;
  }
}

function textOf(r, byId) {
  switch (r.kind) {
    case "line.create": return `新建一条线：${r.line?.name}`;
    case "line.rename": return `线改名：${r.before?.name} → ${r.name}`;
    case "line.catalyst": return `更新了“${r.lineName}”的催化`;
    case "line.ignition": return `“${r.lineName}”的起爆日写成 ${monthDay(r.date)}`;
    case "line.merge": return `把“${r.fromName}”并进“${r.intoName}”`;
    case "tag.bind": return `标签“${r.tag}”归到“${r.lineName}”`;
    case "tag.generic": return `标签“${r.tag}”标成泛标签，不成线`;
    case "theme.link": {
      const name = r.themeName ?? r.themeId;
      // Handed over or taken back by the owner or a session (the rules only follow the list).
      if (r.by === "owner" || r.by === "session") return r.owner === "owner" ? `题材“${name}”收回给你管` : `题材“${name}”交给 agent 管`;
      if (r.before && r.before.lineId !== r.lineId) return `题材“${name}”改挂到“${r.lineName}”这条线上`;
      return r.owner === "owner" ? `题材“${name}”你改过，以后归你管` : `题材“${name}”交给 agent 管`;
    }
    case "theme.unlink": return `题材“${r.themeName ?? r.themeId}”从名单删了，不再挂在“${r.lineName}”这条线上`;
    case "theme.change": return themeChangeText(r);
    case NO_ROOM: return `“${r.name}”没放进名单：${r.why}`;
    case "undo": {
      const target = byId.get(r.target);
      return `撤回：${target ? textOf(target, byId) : "一条记录"}`;
    }
    default: return r.kind;
  }
}

// --- The service --------------------------------------------------------------

/**
 * @param {object} deps
 *   store: the data store (readLines, appendLine); themes: the themes service;
 *   reasons: the reason book (reasonsFor, knownFor); dayBook: closed days
 *   (reasonsOf, days) or null; namer: { name(input) } or null (Task 10);
 *   askTimeoutMs: how long a look waits for an ask of the day's reasons;
 *   answers: the answer book (line-answers.mjs, byId) or null, for adopt();
 *   teachings: the owner's judged examples (line-teachings.mjs), or a function
 *   giving them (it may throw while the file cannot be read; asked at each
 *   use), or null: teach() adds one, and a hand edit that gives a stock
 *   another identity voids its example;
 *   evidenceOf: (run) => what the model was shown in an answer's run, or null
 *   when it is gone: kept with the example taught on that answer;
 *   answerer: { answer({ date, at }), judge({ lineId, day, at, kind }, { started }), planFirst?() }
 *   (line-answerer.mjs) or null: after each
 *   close, once its naming call has ended (named or not, and with nothing to
 *   name), the closed day is answered; settled() waits for it too. An answer
 *   that comes back "waiting" (the day not in the day book yet, or a plan
 *   round going first) is tried again every answerRetryMs, answerRetries times at most; no answer is
 *   started while the session is open (inSession(now())), a retry that falls
 *   in it is dropped, logged. A stock taught has its line judged again on the
 *   same queue, in the session too. setTimer/clearTimer: the retries' timers.
 *   newWordsOf: (date) => { record, earlier } | null (new-words-service.mjs
 *   closeInputOf): the day's new words after the close; the closing round
 *   hands those still waiting for the model after the regular candidates
 *   (new-word-candidates.mjs, three at most, within the round's eight), and a
 *   retry works them out again from the same run. A line the model made of a
 *   new word gets its theme the day it is on the main tier, like any line's,
 *   with the word's keywords and note read from that day's run (not on the
 *   word's evening: the owner, 2026-12-18).
 *   wide: whether a candidate is handed with its neighbours and the round
 *   with the day's other unbound tags (line-neighbors.mjs), and a candidate
 *   of two goes early when it and its neighbours are over the bar; off, the
 *   candidates are the ones over the bar on their own and the namer sees
 *   their members' tags only (LUNHUI_LINES_NEIGHBORS=off).
 */
export function createLineService({
  store,
  themes,
  reasons,
  dayBook = null,
  previousTradingDatesImpl = previousTradingDates,
  now = () => new Date(),
  newId = randomUUID,
  log = () => {},
  namer = null,
  askTimeoutMs = ASK_TIMEOUT_MS,
  answers = null,
  teachings = null,
  // The 记忆 tab's service (memory-service.mjs), or what gives it: where settle() records and voids rules.
  memory = null,
  evidenceOf = () => null,
  answerer = null,
  inSession = (at) => getWorkbenchPhase(at).phase === "mid",
  answerRetryMs = ANSWER_RETRY_MS,
  answerRetries = ANSWER_RETRIES,
  closeRetryMs = CLOSE_RETRY_MS,
  closeRetries = CLOSE_RETRIES,
  lastClosedDay = latestClosedDay,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer),
  newWordsOf = null,
  // (date) => whether that day's review was already saved, so its closeDay ran
  // before this start (closeSettled after a restart); not known: not saved.
  reviewSaved = () => false,
  // During the session: ({ date, pool, tags, themes, state }) => [{ word, count }],
  // Tonghuashun's new words of the pool, only shown (new-words-service.mjs intradayOf).
  hint = null,
  wide = true,
}) {
  let records = null;
  let folded = null;
  let chain = Promise.resolve();
  const naming = new Set();
  let lastNameable = null; // { date, at, keys: Set } of the look before: the candidates over the naming bar
  const handed = { date: null, intraday: new Set(), close: new Set() };
  // A group is handed when its key or any of its tags is (a tag handed alone
  // is not handed again in a family, nor a family's tag alone).
  const wasHanded = (set, g) => handKeysOf(g).some((key) => set.has(key));
  const markHanded = (set, g) => { for (const key of handKeysOf(g)) set.add(key); };
  const unmarkHanded = (set, g) => { for (const key of handKeysOf(g)) set.delete(key); };
  // The close's bar: three limit-ups, or one for a candidate reading like a line's tag.
  const closeBar = (g) => g.limitUpCount >= CLOSE_MIN_LIMIT_UPS || (Array.isArray(g.nearLine) && g.nearLine.length > 0 && g.limitUpCount >= 1);
  // The candidates a round hands over from a pool, and its others (line-neighbors.mjs).
  function roundOf(pool, tags, s, enough, skip = () => false) {
    const reasonsOf = (symbol) => tags.get(symbol) ?? [];
    const { basis, groups } = groupByLines(pool, reasonsOf, s);
    if (basis !== "reason") return { basis, candidates: [], others: [] };
    return { basis, ...pickRound({ groups, unbound: unboundTagsOf(pool, reasonsOf, s), enough, wide, skip }) };
  }
  // A new word goes as a candidate of its own: its tags are no one's neighbour or other the same round.
  function withoutWords(round, words) {
    const keys = new Set(words.flatMap((g) => [g.tag, ...(g.newWord?.merged ?? [])]).map(tagKey));
    if (!keys.size) return round;
    return {
      ...round,
      candidates: round.candidates.map((g) => (Array.isArray(g.neighbors) ? { ...g, neighbors: g.neighbors.filter((n) => !keys.has(tagKey(n.tag))) } : g)),
      others: round.others.filter((o) => !keys.has(tagKey(o.tag))),
    };
  }

  function load() {
    if (records) return records;
    const read = store.readLines(LEDGER_FILE);
    if (read.damaged) log(`线的账本有 ${read.damaged} 行读不懂，跳过了`);
    records = read.records;
    return records;
  }
  function state() {
    if (!folded) folded = foldLedger(load());
    return folded;
  }
  function append(record) {
    store.appendLine(LEDGER_FILE, record);
    load().push(record);
    folded = null;
  }
  const serial = (fn) => {
    const result = chain.then(fn);
    chain = result.catch(() => {});
    return result;
  };
  const meta = (at, by, extra = {}) => ({ id: newId(), at, by, run: extra.run ?? null, why: extra.why ?? "", evidence: extra.evidence ?? [], day: extra.day, origin: extra.origin, teach: extra.teach });
  const teachingBook = () => (typeof teachings === "function" ? teachings() : teachings);
  // A line id short enough that its theme id (line-<id>) stays within 32 characters.
  const shortId = () => String(newId()).replaceAll("-", "").slice(0, 12);

  function record(decision, m) {
    const planned = planDecision(state(), decision, m);
    if (planned.record) append(planned.record);
    else if (planned.refused) log(`线的账本没收：${planned.refused}`);
    return planned;
  }

  // A call kept until it ends, for settled(); it never rejects.
  function keep(promise) {
    const call = promise.finally(() => naming.delete(call));
    naming.add(call);
    return call;
  }

  // Resolves when the naming call ends, named or not (at once when there is
  // nothing to name), to how the round went (the namer's { status }; null
  // without a namer or candidates; "error" when the call itself threw).
  function startNaming(input) {
    if (!namer || input.candidates.length === 0) return Promise.resolve(null);
    return keep(Promise.resolve()
      .then(() => namer.name(input))
      .catch((error) => {
        log(`起名没成（${input.kind}）：${error?.message ?? error}`);
        return { status: "error" };
      }));
  }
  // A round the model did not come through, or was turned down only because
  // another was going: its candidates were not handed over after all.
  const notThrough = (named) => named?.status === "failed" || named?.status === "busy";

  const isOpen = () => {
    try { return inSession(now()); } catch { return false; /* not known: not open */ }
  };

  // The "who leads" answers of a closed day, once `before` (its naming call)
  // has ended, named or not. One round at a time, in the order asked (they
  // all wait on one queue, the re-judges of taught lines with them). Never
  // during the session. A round that waits for the day book, or for a plan round
  // to go first, is tried again every answerRetryMs (`waits`: how often it has
  // waited so far for this day, each of the two with tries of its own); one
  // where the model did not come through for a line is tried again in
  // closeRetryMs (closeAgain).
  const waitTimers = new Map(); // date -> { timer, plan } of its next try; `plan`: a plan round goes first, not the day book filling
  let answering = Promise.resolve();
  // date -> the close namings and answer rounds queued or going for it (closeSettled)
  const closePending = new Map();
  const pend = (date, by) => {
    const n = (closePending.get(date) ?? 0) + by;
    if (n > 0) closePending.set(date, n);
    else closePending.delete(date);
  };
  const roundPending = (date) => closePending.has(date) || failTimers.has(date) || retrying.has(date);
  // Whether a naming or answer round of `date` is queued or going, waits for
  // the day book or a plan round, or is to be tried again.
  const answersPending = (date) => roundPending(date) || waitTimers.has(date);
  // The same for the plan's close round, which must not wait for one that waits for it.
  const holdsPlan = (date) => roundPending(date) || waitTimers.get(date)?.plan === false;
  function startAnswering(before, { date, at }, waits = { book: 0, plan: 0 }) {
    if (!answerer) return;
    if (waitTimers.has(date)) {
      clearTimer(waitTimers.get(date).timer);
      waitTimers.delete(date);
    }
    pend(date, 1);
    const round = answering
      .then(() => before)
      .then(async () => {
        if (isOpen()) {
          log(`答案这轮没开（${date}）：盘中不为答案调模型`);
          return;
        }
        const results = await answerer.answer({ date, at });
        const list = Array.isArray(results) ? results : [];
        const waiting = list.find((result) => result?.status === "waiting");
        // The wait comes first: its retry asks a line that failed again too. Once its tries are used up, that line still has its own.
        if (waiting && retryAnswering(date, waits, waiting.reason ?? NOT_IN_DAY_BOOK)) return;
        // A line the model was asked about and did not come through (a host refusal has no run: asking again changes nothing). One gone cold is asked once a night.
        if (list.some((result) => result?.status === "failed" && result.run && !result.cold)) closeAgain(date, "答案");
      })
      .catch((error) => log(`答案这轮没成（${date}）：${error?.message ?? error}`))
      .finally(() => pend(date, -1));
    answering = round;
    keep(round);
  }
  // Whether it is to be tried again: false once the tries for that reason are used up.
  function retryAnswering(date, before, reason) {
    const what = reason === NOT_IN_DAY_BOOK ? "book" : "plan";
    const waits = { ...before, [what]: before[what] + 1 };
    if (waits[what] > answerRetries) {
      log(`答案 ${date} 再试了 ${answerRetries} 次还在等，这样等的不再试：${reason}`);
      return false;
    }
    log(`答案 ${date} 还要等，${Math.round(answerRetryMs / 60_000)} 分钟后再试（第 ${waits[what]} 次）：${reason}`);
    const timer = setTimer(() => {
      if (waitTimers.get(date)?.timer !== timer) return;
      waitTimers.delete(date);
      startAnswering(Promise.resolve(), { date, at: isoOf(now()) }, waits);
    }, answerRetryMs);
    waitTimers.set(date, { timer, plan: what === "plan" });
    return true;
  }

  // example id -> how far judging its line again got, since this start:
  // { state: "queued" | "running" (the model is its own) | "plan" (a plan round
  // goes first: asked again later) | "left" (for the evening's round), reason,
  // day: Beijing's when it was put }.
  const judgings = new Map();
  // An example still in use that no round has judged or failed on.
  const isWaiting = (book, example) => book.stateOf(example.id) === "waiting" && book.pending(example.lineId).some((x) => x.id === example.id);
  // The line of a stock just taught judged again, for the day of its answer on
  // show by its turn (the answerer's judge()): on the answers' queue, in the
  // session too. By its turn a round before it may have judged the example
  // along, or the owner taken it back: then nothing is asked. One that waits
  // for a plan round leaves the queue meanwhile (`waits`: how often it has
  // waited).
  function startJudging(id, waits = 0) {
    const put = (state, reason = null) => judgings.set(id, { state, reason, day: beijingDate(isoOf(now())) });
    if (!answerer) {
      put("left", MODEL_OFF);
      return;
    }
    put("queued");
    const run = answering
      .then(async () => {
        const book = teachingBook();
        const example = book.byId(id);
        if (!isWaiting(book, example)) {
          judgings.delete(id);
          return;
        }
        const lineId = lineOf(state(), example.lineId)?.id ?? example.lineId;
        const result = await answerer.judge({ lineId, day: example.day, at: isoOf(now()), kind: "teach" },
          { started: () => put("running") });
        if (result.status === "waiting" && waits < answerRetries) {
          put("plan", result.reason);
          setTimer(() => startJudging(id, waits + 1), answerRetryMs);
        } else if (result.status === "waiting" || result.status === "skipped") put("left", result.reason);
        else judgings.delete(id);
      })
      .catch((error) => {
        log(`教过的线没重判成（${id}）：${error?.message ?? error}`);
        put("left", JUDGE_ERRORED);
      });
    answering = run;
    keep(run);
  }
  // Null too once a round has judged the example, or failed on it: its own record says so.
  // One left because today's tries were used up says so on that day only.
  // One queued is asked each time whether a plan round is what it waits behind.
  function judgingOf(id) {
    if (!judgings.has(id)) return null;
    const { day, ...judging } = judgings.get(id);
    try {
      if (teachingBook().stateOf(id) !== "waiting") return null;
      if (judging.state === "left" && judging.reason?.startsWith("今天") && day !== beijingDate(isoOf(now()))) return null;
      return judging.state === "queued" && answerer?.planFirst?.() === true ? { state: "plan", reason: PLAN_FIRST } : judging;
    } catch {
      return null; // the examples cannot be read
    }
  }

  // The close of a day as it was handed over (its pool and tags, and its new
  // words' run), kept for a retry of its naming: { date, pool, tags, newWords, namingFailed }.
  let closing = null;
  // The dates closeDay ran for, or that catchUp took up at start (closeSettled).
  const closedDays = new Set();
  // The close's naming of `candidates`, then the day's answers. A naming the
  // model did not come through leaves its candidates unhanded and is tried
  // again in closeRetryMs.
  function closeRound({ date, at, candidates, others = [], state: s }) {
    const named = startNaming({ kind: "close", date, at, candidates, others, state: s });
    pend(date, 1);
    keep(named.finally(() => pend(date, -1)));
    keep(named.then((result) => {
      if (closing?.date !== date) return;
      if (!notThrough(result)) {
        if (result !== null) closing.namingFailed = false;
        return;
      }
      closing.namingFailed = true;
      if (handed.date === date) for (const g of candidates) unmarkHanded(handed.close, g);
      closeAgain(date, "起名");
    }));
    startAnswering(named, { date, at });
  }

  // A close round the model did not come through for (its naming, or an
  // answer of a line) is made again closeRetryMs later, closeRetries times a
  // day at most; one try pending a day at a time. The day's cap still holds.
  const failTimers = new Map(); // date -> the timer of the close round's next try
  const failTries = new Map(); // date -> the tries given so far
  const retrying = new Set(); // dates whose close retry has fired and not yet ended
  function closeAgain(date, what) {
    if (failTimers.has(date)) return;
    const used = failTries.get(date) ?? 0;
    if (used >= closeRetries) {
      log(`收盘这一轮 ${date} 的${what}再试了 ${closeRetries} 次还没成，今天不再试`);
      return;
    }
    failTries.set(date, used + 1);
    log(`收盘这一轮 ${date} 的${what}没成，${Math.round(closeRetryMs / 60_000)} 分钟后再试（第 ${used + 1} 次）`);
    const timer = setTimer(() => {
      if (failTimers.get(date) !== timer) return;
      failTimers.delete(date);
      retrying.add(date);
      keep(serial(() => retryClose(date))
        .catch((error) => log(`收盘这一轮 ${date} 再试时出错：${error?.message ?? error}`))
        .finally(() => retrying.delete(date)));
    }, closeRetryMs);
    failTimers.set(date, timer);
  }
  // The retry itself: the day's candidates still without a line handed again
  // (when the naming was what failed), then the answers asked again (lines
  // already answered that day are skipped by the answerer).
  function retryClose(date) {
    if (isOpen()) {
      log(`收盘这一轮 ${date} 的再试落在盘中，不做了`);
      return;
    }
    const at = isoOf(now());
    if (closing?.date === date && closing.namingFailed) {
      const s = state();
      const round = roundOf(closing.pool, closing.tags, s, closeBar);
      const words = wordsFor(closing.newWords, closing.pool, s, round.candidates);
      const { candidates: regular, others } = withoutWords(round, words);
      const ready = [...regular, ...words];
      if (handed.date === date) for (const g of ready) markHanded(handed.close, g);
      // Nothing left to name (named meanwhile): the naming is not waited for any more.
      if (!ready.length) closing.namingFailed = false;
      closeRound({ date, at, candidates: ready, others, state: s });
      return;
    }
    startAnswering(Promise.resolve(null), { date, at });
  }

  function focusDay(date) {
    if (handed.date !== date) { handed.date = date; handed.intraday.clear(); handed.close.clear(); }
  }

  // Each kind of trouble with the reason ask is logged once a day.
  const told = new Set();
  const tellOnce = (key, line) => {
    if (told.has(key)) return;
    told.add(key);
    log(line);
  };
  const knownReasons = (date, stocks) => {
    try {
      return typeof reasons?.knownFor === "function" ? reasons.knownFor(date, stocks) ?? new Map() : new Map();
    } catch {
      return new Map();
    }
  };

  // The reason book's answer, waited for askTimeoutMs at most; past that,
  // what it already holds (the ask goes on and the next look has its answer).
  async function askReasons(date, stocks) {
    if (!reasons) return new Map();
    const late = Symbol("late");
    let timer;
    const ask = Promise.resolve().then(() => reasons.reasonsFor(date, stocks));
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(late), askTimeoutMs); });
    try {
      const answer = await Promise.race([ask, deadline]);
      if (answer !== late) return answer ?? new Map();
      tellOnce(`slow:${date}`, `涨停原因这次问得慢（${date}），先按已知的分，问到了下次再用`);
      ask.catch((error) => tellOnce(`failed:${date}`, `涨停原因没取到（${date}）：${error?.message ?? error}`));
    } catch (error) {
      tellOnce(`failed:${date}`, `涨停原因没取到（${date}）：${error?.message ?? error}`);
    } finally {
      clearTimeout(timer);
    }
    return knownReasons(date, stocks);
  }

  // The day's tags by symbol: the closed-day book first, else the reason book;
  // tags the pool's stocks carry themselves count too.
  async function reasonMapOf(date, stocks) {
    const known = dayBook?.reasonsOf(date) ?? (await askReasons(date, stocks));
    const map = new Map(known ?? []);
    for (const s of stocks) {
      const own = Array.isArray(s.reasons) ? s.reasons.filter((t) => typeof t === "string" && t) : [];
      if (!own.length) continue;
      // Union in order, one per tag key: the book's tags first, then the stock's own.
      const seen = new Set();
      map.set(s.symbol, [...(map.get(s.symbol) ?? []), ...own].filter((t) => {
        const key = tagKey(t);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      }));
    }
    return map;
  }

  // Closed trading days before `date` in a row without a limit-up on the line,
  // up to QUIET_DAYS; a day not kept or kept without reasons stops the count.
  // A limit-up is the line's by a bound tag, or by one of `words` (an agent
  // theme's own) found in its whole reason. A line no tag is bound to (itself
  // or through a line merged into it), given no words, cannot be seen limiting
  // up, so it is never counted quiet.
  function quietOf(date, s) {
    const cache = new Map();
    const days = dayBook ? dayBook.days() : new Map();
    const tagged = new Set([...s.tags.values()].map((bound) => lineOf(s, bound.lineId)?.id).filter(Boolean));
    return (lineId, words = []) => {
      const key = `${lineId}\u0000${words.join("\u0001")}`;
      if (cache.has(key)) return cache.get(key);
      let quiet = 0;
      if (dayBook && (tagged.has(lineId) || words.length > 0)) {
        for (const day of previousTradingDatesImpl(date, QUIET_DAYS)) {
          if (!dayBook.reasonsOf(day) || !days.get(day)) break;
          const up = days.get(day).up;
          if ((lineCounts(up, s).get(lineId) ?? 0) > 0) break;
          if (words.length && Object.values(up ?? {}).some((entry) => hasWord(reasonText(entry?.r), words))) break;
          quiet += 1;
        }
      }
      cache.set(key, quiet);
      return quiet;
    };
  }

  // The last closed day on or before `date` each stock limited up, from the
  // day book: (symbol) => date | null (never seen in the days it keeps).
  function lastUpOf(date) {
    const last = new Map();
    for (const [day, record] of dayBook ? dayBook.days() : new Map()) {
      if (!(day <= date)) continue;
      for (const symbol of Object.keys(record?.up ?? {})) if (!(last.get(symbol) >= day)) last.set(symbol, day);
    }
    return (symbol) => last.get(symbol) ?? null;
  }

  // The themes the rules reordered by order alone (the same stocks before and
  // after) on trading day `day`: once a day is all they get.
  function reorderedOn(day) {
    const ids = new Set();
    const symbolsOf = (theme) => membersOf(theme).map((m) => m.symbol).sort().join(",");
    for (const r of load())
      if (r.kind === "theme.change" && r.action === "members" && r.by === "rule" && dayOf(r) === day && symbolsOf(r.before) === symbolsOf(r.after))
        ids.add(r.themeId);
    return ids;
  }

  const recordedNoRoom = (themeId, day) =>
    load().some((r) => r.kind === NO_ROOM && r.themeId === themeId && dayOf(r) === day);

  // "Not put on the list", once a trading day per theme (`origin`: a new word's).
  function noteNoRoom({ themeId, lineId, name }, reason, at, day, origin = null) {
    if (recordedNoRoom(themeId, day)) return;
    append({ v: 1, id: newId(), at, by: "rule", run: null, why: reason, evidence: [], day, kind: NO_ROOM, themeId, lineId, name, ...(origin ? { origin } : {}) });
  }

  // The lines the model made of a new word in a closing round, still in
  // effect: Map lineId -> { word, record, run, day } (`day` the word's day).
  // Each gets its theme the day it is on the main tier, like any line's, but
  // built with the word's keywords and note (new-word-theme.mjs) and recorded
  // with the word's origin. A line someone else made of a word, or a word
  // joined to a line, gets the line's regular theme.
  function newWordLines() {
    const s = state();
    const out = new Map();
    for (const r of load())
      if (r.kind === "line.create" && r.by === "model" && isNewWordOrigin(r) && !s.undone.has(r.id) && s.lines.get(r.line?.id)?.mergedInto === null)
        out.set(r.line.id, { word: r.origin.word, record: r.origin.record, run: r.run, day: dayOf(r) });
    return out;
  }
  // A new word's line's theme on `date`: the line's regular theme of the day,
  // with the word's keywords (the word and the round's other tags for the
  // line) and its note; `phase` 盘中 or 收盘后.
  function newWordThemeOf(line, group, info, { date, phase, poolSource }) {
    let entry = null;
    try {
      const result = typeof newWordsOf === "function" ? newWordsOf(info.day)?.record?.result ?? {} : {};
      entry = [...(Array.isArray(result.words) ? result.words : []), ...(Array.isArray(result.earlier) ? result.earlier : [])]
        .find((item) => typeof item?.word === "string" && tagKey(item.word) === tagKey(info.word)) ?? null;
    } catch (error) {
      tellOnce(`words:${info.day}`, `盘后新词的记录没读出来（${info.day}）：${error?.message ?? error}`);
    }
    const s = state();
    const tags = load().filter((x) => x.kind === "tag.bind" && x.match !== "word" && x.lineId === line.id && x.run === info.run && !s.undone.has(x.id)).map((x) => x.tag);
    return newWordTheme({ theme: themeForLine(line, group, { poolSource }), date, phase, wordDay: info.day, word: info.word, line, entry, tags });
  }
  // Apply the planned actions in order; returns per-line results of this look.
  // `day` is the trading day looked at: the records are filed under it.
  async function applyActions(actions, at, s, day) {
    const results = new Map(); // lineId -> { added?: theme, noRoom?: reason }
    const failed = new Set(); // themes whose earlier action did not go through
    const note = (lineId, value) => results.set(lineId, { ...results.get(lineId), ...value });
    const noRoom = (action, reason) => {
      note(action.lineId, { noRoom: reason });
      noteNoRoom({ themeId: action.themeId, lineId: action.lineId, name: action.before?.name ?? lineOf(state(), action.lineId)?.name ?? action.themeId }, reason, at, day, action.origin ?? null);
    };
    for (const action of actions) {
      if (failed.has(action.themeId)) continue;
      const m = meta(at, "rule", { why: action.why, day, origin: action.origin });
      switch (action.kind) {
        case "noRoom":
          noRoom(action, action.why);
          break;
        case "handEdited":
          record({ kind: "theme.link", themeId: action.themeId, themeName: action.before.name, lineId: action.lineId, owner: "owner" }, m);
          break;
        case "relink":
          record({ kind: "theme.link", themeId: action.themeId, themeName: action.before.name, lineId: action.lineId, owner: s.themes.get(action.themeId)?.owner ?? "owner" }, m);
          break;
        case "retire":
          try {
            themes.remove(action.themeId);
          } catch (error) {
            log(`撤题材 ${action.themeId} 没成：${error?.message ?? error}`);
            failed.add(action.themeId);
            break;
          }
          record({ kind: "theme.change", themeId: action.themeId, themeName: action.before.name, lineId: action.lineId, action: "retire", before: action.before, after: null }, m);
          break;
        case "create":
        case "members":
        case "rename":
        case "append": {
          // An owner's link to this theme (an undone agent theme) keeps the agent off it.
          if (action.kind === "create" && s.themes.get(action.themeId)?.owner === "owner") break;
          let saved;
          try {
            saved = await themes.upsert(action.after);
          } catch (error) {
            failed.add(action.themeId);
            // A new word's theme the list refuses for another reason than room: deleting a theme would not help (stage 3's review).
            const room = error instanceof RangeError && (!action.origin || noRoomReason(themes.list(), action.after) !== null);
            if (room) noRoom(action, error.message);
            else log(`题材 ${action.themeId} 没存上：${error?.message ?? error}`);
            break;
          }
          record({ kind: "theme.change", themeId: action.themeId, themeName: saved.name, lineId: action.lineId, action: action.kind, before: action.before, after: saved }, m);
          if (action.kind === "create") note(action.lineId, { added: saved });
          break;
        }
        default:
          log(`不认识的题材动作：${action.kind}`);
      }
    }
    return results;
  }

  // The themes on the list that share a line, folded into one (line-themes.mjs
  // planThemeFold): the one kept saved first, then the others taken off the
  // list, each on record; when the one kept is not saved, that line is left
  // for the next time. Never throws. True when something was recorded.
  // The trading day a fold or a delete is filed under: the session's, else the latest closed one (undefined off the calendar).
  function dayOfNow() {
    try {
      return getMarketSession(now()).expectedQuoteDate ?? lastClosedDay(now()) ?? undefined;
    } catch {
      return undefined;
    }
  }
  async function foldNow(at, day) {
    let plans = [];
    try {
      plans = planThemeFold({ state: state(), themes: themes.list() });
    } catch (error) {
      log(`同一条线上的题材没并：${error?.message ?? error}`);
      return false;
    }
    let wrote = false;
    for (const plan of plans) {
      const { keeper } = plan;
      const m = (why) => meta(at, "rule", { why, day });
      if (keeper.after) {
        let saved;
        try {
          saved = await themes.upsert(keeper.after);
        } catch (error) {
          log(`题材 ${keeper.themeId} 没并成（下次再试）：${error?.message ?? error}`);
          continue;
        }
        if (record({ kind: "theme.change", themeId: keeper.themeId, themeName: saved.name, lineId: plan.lineId, action: keeper.action, before: keeper.before, after: saved }, m(keeper.why)).record) wrote = true;
      }
      if (plan.noRoom) noteNoRoom({ themeId: keeper.themeId, lineId: plan.lineId, name: keeper.before.name }, plan.noRoom, at, day);
      for (const gone of plan.retire) {
        try {
          themes.remove(gone.themeId);
        } catch (error) {
          log(`并过的题材 ${gone.themeId} 没撤下：${error?.message ?? error}`);
          continue;
        }
        if (record({ kind: "theme.change", themeId: gone.themeId, themeName: gone.before.name, lineId: plan.lineId, action: "retire", before: gone.before, after: null }, m(gone.why)).record) wrote = true;
      }
    }
    return wrote;
  }

  // An agent theme gone from the list though the agent's last write kept it
  // there was deleted by hand: it is the owner's from now on (so it is not
  // made again). True when something was recorded.
  function handDeleted(listed, s, at, day) {
    const ids = new Set(listed.map((t) => t.id));
    let wrote = false;
    for (const [themeId, link] of s.themes) {
      const last = s.last.get(themeId);
      if (link.owner !== "agent" || ids.has(themeId) || last == null) continue;
      const line = lineOf(state(), link.lineId);
      if (!line) continue;
      const made = record({ kind: "theme.link", themeId, themeName: last.name, lineId: line.id, owner: "owner" }, meta(at, "rule", { why: "这个题材被你从名单里删了，agent 不再动它。", day }));
      if (made.record) wrote = true;
    }
    return wrote;
  }

  // The theme a line has on the list now, or null.
  function themeOfLine(lineId, s, listed) {
    for (const theme of listed) {
      const link = s.themes.get(theme.id);
      if (link && lineOf(s, link.lineId)?.id === lineId) return theme;
    }
    return null;
  }

  // Today's stage of each line (line-stages.mjs): the kept day records
  // before `date`, and the pool as the day itself (during the session and at
  // the close alike, so the stage counts the stocks the look shows). Never
  // throws: a failure is logged once a day and no line has a stage.
  function stagesOn(date, pool, tags, s, listed) {
    try {
      const records = new Map();
      for (const [day, record] of dayBook ? dayBook.days() : new Map()) if (day < date) records.set(day, record);
      records.set(date, dayOfPool(pool, (symbol) => tags.get(symbol) ?? []));
      return lineStages({ records, lines: lineBelongsOf(s, listed) }).get(date) ?? new Map();
    } catch (error) {
      tellOnce(`stages:${date}`, `线的档没算出来（${date}）：${error?.message ?? error}`);
      return new Map();
    }
  }

  // The look's lines: each group with its stage (null for a candidate, and
  // for a line with none) and whether it is over the naming bar. A line with
  // a stage shows the stocks the stage counted (its themes' words and the
  // stocks carried over from the day before too), on the stage's own count of
  // boards. A line whose stage is said (stageSaid) without a group of its own
  // (found by its themes' words or carried over alone) comes after the groups.
  function withStages(groups, stages, pool) {
    const bySymbol = new Map(pool.map((stock) => [stock.symbol, stock]));
    const membersOf = (stage) => stage.members.map((m) => ({ ...(bySymbol.get(m.symbol) ?? { symbol: m.symbol, name: m.name }), streak: m.boards }));
    const shown = (stage) => {
      const { members, lineId, name, date, ...rest } = stage;
      return { ...rest, label: stageLabel(stage), sentence: stageSentence(stage) };
    };
    const seen = new Set();
    const out = groups.map((group) => {
      const stage = group.lineId ? stages.get(group.lineId) : undefined;
      const nameable = meetsNamingBar(group);
      if (!stage) return { ...group, nameable, stage: null };
      seen.add(group.lineId);
      const members = membersOf(stage);
      return { ...group, members, limitUpCount: members.length, leader: members[0] ?? group.leader, nameable, stage: shown(stage) };
    });
    for (const stage of stages.values()) {
      if (seen.has(stage.lineId) || !stageSaid(stage)) continue;
      const members = membersOf(stage);
      const group = { key: `line:${stage.lineId}`, lineId: stage.lineId, name: stage.name, tag: null, candidate: false, limitUpCount: members.length, leader: members[0] ?? null, members };
      out.push({ ...group, nameable: members.length > 0 && meetsNamingBar(group), stage: shown(stage) });
    }
    return out;
  }

  function reviewLines(lines, s, listed, results) {
    const shared = new Map([...themesSharingLines({ state: s, themes: listed })].map(([lineId, list]) => [lineId, list.map((e) => e.theme.name)]));
    return lines.map((group) => {
      const base = { ...group, outcome: "none", themeId: null, themeName: null, reason: null };
      if (group.candidate) return { ...base, outcome: "candidate" };
      if (!group.lineId) return base;
      const result = results.get(group.lineId) ?? {};
      if (result.added) return { ...base, outcome: "added", themeId: result.added.id, themeName: result.added.name };
      const theme = themeOfLine(group.lineId, s, listed);
      // The owner's themes sharing the line (the agent's are folded): he may fold them into one.
      const together = shared.get(group.lineId);
      if (theme) return { ...base, outcome: "listed", themeId: theme.id, themeName: theme.name, reason: result.noRoom ?? null, ...(together ? { together } : {}) };
      if (result.noRoom) return { ...base, outcome: "noRoom", reason: result.noRoom };
      return base;
    });
  }

  async function lookNow({ date, pool, tags, at }) {
    const when = isoOf(at);
    let s = state();
    const { basis, groups, unlabelled } = groupByLines(pool, (symbol) => tags.get(symbol) ?? [], s);
    if (basis !== "reason") {
      lastNameable = null;
      return { basis, unlabelled, lines: groups.map((g) => ({ ...g, nameable: meetsNamingBar(g), stage: null, outcome: "none", themeId: null, themeName: null, reason: null })) };
    }
    let results = new Map();
    let listed = [];
    let stages = new Map();
    try {
      listed = themes.list();
      if (linkNewThemes(listed, when)) s = state();
      if (handDeleted(listed, s, when, date)) s = state();
      if (await foldNow(when, date)) { s = state(); listed = themes.list(); }
      stages = stagesOn(date, pool, tags, s, listed);
      const poolSource = { label: `同花顺涨停池（${date}）`, url: POOL_URL };
      const words = newWordLines();
      const phase = Date.parse(when) < closeOf(date) ? "盘中" : "收盘后";
      const planned = planThemeSync({
        state: s, groups, themes: listed, quiet: quietOf(date, s), poolSource,
        lastUp: lastUpOf(date),
        reordered: reorderedOn(date),
        byWords: (words) => pool.filter((stock) => hasWord(reasonText(tags.get(stock.symbol)), words)),
        stageOf: (lineId) => stages.get(lineId) ?? null,
        themeOf: (line, group) => (words.has(line.id) ? newWordThemeOf(line, group, words.get(line.id), { date, phase, poolSource }) : themeForLine(line, group, { poolSource })),
      });
      // A new word's line's theme, and no room for it, carry the word (the 复盘 tab's new words say what became of it).
      const actions = planned.map((action) => {
        const info = (action.kind === "create" || (action.kind === "noRoom" && action.before === null)) ? words.get(action.lineId) : null;
        return info ? { ...action, origin: { kind: "newWord", word: info.word, record: info.record } } : action;
      });
      results = await applyActions(actions, when, s, date);
      s = state();
      listed = themes.list();
    } catch (error) {
      log(`线的检查没动名单：${error?.message ?? error}`);
    }

    // Candidates over the naming bar at this look and the one before (another
    // moment) go to the namer, during the session only: from the close on (the
    // day's review the next morning too) the day's candidates are closeDay's to hand over.
    focusDay(date);
    const inSession = Date.parse(when) < closeOf(date);
    if (inSession && (!lastNameable || lastNameable.at !== when)) {
      // Over the naming bar now (on its own, or early with its neighbours) and at the look before.
      const nameable = roundOf(pool, tags, s, meetsNamingBar).candidates;
      const before = lastNameable && lastNameable.date === date ? lastNameable.keys : new Set();
      const round = roundOf(pool, tags, s, meetsNamingBar, (g) => !before.has(g.key) || wasHanded(handed.intraday, g));
      const ready = round.candidates;
      for (const g of ready) markHanded(handed.intraday, g);
      const named = startNaming({ kind: "intraday", date, at: when, candidates: ready, others: round.others, state: s });
      // Not through: the next look that finds them over the naming bar again hands them again (the model's day cap still holds).
      if (ready.length) keep(named.then((result) => {
        if (!notThrough(result) || handed.date !== date) return;
        for (const g of ready) unmarkHanded(handed.intraday, g);
        log(`盘中起名这轮没成（${date}），下次检查还够起名的门槛就再交：${ready.map((g) => g.name).join("、")}`);
      }));
      lastNameable = { date, at: when, keys: new Set(nameable.map((g) => g.key)) };
    }
    // The session's hint of new words: shown only, nothing kept.
    let newWords;
    if (inSession && typeof hint === "function") {
      try {
        const found = hint({ date, pool, tags, themes: listed, state: s });
        if (Array.isArray(found)) newWords = found;
      } catch (error) {
        tellOnce(`hint:${date}`, `盘中的新词提示没算出来（${date}）：${error?.message ?? error}`);
      }
    }
    return { basis, unlabelled, lines: reviewLines(withStages(groups, stages, pool), s, listed, results), ...(newWords ? { newWords } : {}) };
  }

  // The new words of a run still waiting for the model, as candidates: as
  // many as the round has room for after `regular` (none when it cannot be read).
  // A word that is a regular candidate's tag today (`regular`, the regular
  // candidates) goes as that one only: one tag, one answer.
  function wordsFor(input, pool, s, regular) {
    if (!input?.record) return [];
    try {
      const taken = new Set(regular.flatMap(tagsOfGroup).map(tagKey));
      return newWordCandidates({ record: input.record, earlier: input.earlier ?? [], themes: themes.list(), state: s, pool })
        .filter((g) => !taken.has(tagKey(g.tag)))
        .slice(0, Math.max(0, MAX_CANDIDATES - regular.length));
    } catch (error) {
      log(`盘后新词没交上（${input.record.date ?? ""}）：${error?.message ?? error}`);
      return [];
    }
  }

  async function closeNow({ date, pool, tags, at }) {
    // The namer is handed the lines as they stand: a theme added since the last look has its line first.
    try {
      linkNewThemes(themes.list(), isoOf(at));
    } catch (error) {
      log(`收盘时没给新加的题材补线：${error?.message ?? error}`);
    }
    let newWords = null;
    try {
      newWords = typeof newWordsOf === "function" ? newWordsOf(date) ?? null : null;
    } catch (error) {
      log(`盘后新词没交上（${date}）：${error?.message ?? error}`);
    }
    const s = state();
    focusDay(date);
    const all = roundOf(pool, tags, s, closeBar);
    const round = roundOf(pool, tags, s, closeBar, (g) => wasHanded(handed.close, g));
    const words = wordsFor(newWords, pool, s, all.candidates).filter((g) => !wasHanded(handed.close, g));
    const { candidates: regular, others } = withoutWords(round, words);
    // The answers stand on the day book, not on this pool: they come even when it has no reasons (and no new word).
    if (round.basis !== "reason" && !words.length) {
      startAnswering(Promise.resolve(), { date, at: isoOf(at) });
      return;
    }
    const ready = [...regular, ...words];
    for (const g of ready) markHanded(handed.close, g);
    if (closing?.date !== date) closing = { date, pool, tags, newWords, namingFailed: false };
    closeRound({ date, at: isoOf(at), candidates: ready, others, state: s });
  }

  // The input of a look or a close with its pool and the day's tags, found
  // before it takes its turn in the chain.
  // Each stock of the pool carries the tags found for it, so what is handed on
  // (the namer's evidence) has them even when the pool came without reasons.
  async function withTags({ date, stocks, at }) {
    const raw = Array.isArray(stocks) ? stocks : [];
    const tags = await reasonMapOf(date, raw);
    const pool = raw.map((stock) => ({ ...stock, reasons: tags.get(stock?.symbol) ?? [] }));
    return { date, at, pool, tags };
  }

  // Every theme on the list has a line. One the ledger does not know (every
  // theme at the start; later, one put on the list by the owner on the page or
  // by an agent session through the theme list) gets a line of its own: its
  // name, its description as the catalyst, and who keeps it read off its id
  // and note. Without one the namer does not see it among the lines and makes
  // a second line, and a second theme, for the same stocks; nothing is appended
  // to it and it gets no answer. True when something was recorded.
  function linkNewThemes(listed, at) {
    const known = state().themes;
    let wrote = false;
    for (const theme of listed) {
      if (known.has(theme.id)) continue;
      const agent = theme.id.startsWith("auto-") && AGENT_NOTE_RE.test(theme.description ?? "");
      const lineId = shortId();
      const made = record({ kind: "line.create", line: { id: lineId, name: theme.name, catalyst: theme.description ?? "", events: [], links: [], pending: agent } }, meta(at, "rule", { why: BOOT_WHY }));
      if (!made.record) continue;
      record({ kind: "theme.link", themeId: theme.id, themeName: theme.name, lineId, owner: agent ? "agent" : "owner" }, meta(at, "rule", { why: BOOT_WHY }));
      wrote = true;
    }
    return wrote;
  }

  function bootstrapNow() {
    linkNewThemes(themes.list(), isoOf(now()));
  }

  // At start: the latest closed trading day's answers are asked once, when
  // not in the session (a close round cut short by a restart, or one that
  // never came through). The answerer leaves out the lines answered that day.
  function catchUpNow() {
    if (isOpen()) return;
    let date = null;
    try { date = lastClosedDay(now()); } catch { /* off the calendar: nothing */ }
    if (!date) return;
    // After a restart a day whose review was saved before it is not handed again: the
    // answers asked here are what its close waits for. A day not yet reviewed waits for its closeDay.
    let saved = false;
    try { saved = reviewSaved(date) === true; } catch { /* not known: left for closeDay */ }
    if (saved) closedDays.add(date);
    if (!answerer) return;
    log(`启动时补问 ${date} 还没有答案的线`);
    startAnswering(Promise.resolve(null), { date, at: isoOf(now()) });
  }

  // Who keeps a listed theme, as the owner or a session decides it: the
  // decision names the theme and the keeper only; the line is the one the
  // theme is linked to (a theme put on the list since the last look gets its
  // line first), and a theme handed to the agent goes on the record whole.
  function keeperDecision(decision, at) {
    if (decision.lineId !== undefined) return { refused: KEEPER_ONLY };
    const listed = themes.list();
    const theme = listed.find((t) => t.id === decision.themeId);
    if (!theme) return { refused: NOT_LISTED };
    if (!state().themes.has(theme.id)) linkNewThemes(listed, at);
    const link = state().themes.get(theme.id);
    if (!link) return { refused: NOT_LISTED };
    return { decision: { kind: "theme.link", themeId: theme.id, themeName: theme.name, lineId: link.lineId, owner: decision.owner, theme } };
  }

  // Decisions from the model, the owner or an agent session: lines and tags;
  // the owner and a session also say who keeps a listed theme (theme.link).
  // What the theme list gets is the rules' to record. A decision's own reason
  // and evidence (`why`, `evidence`: the model gives them one decision at a
  // time) go on its record; the call's stand in for a decision that has none.
  // A new line without an id gets a short one.
  function decideNow(decisions, m) {
    if (!DECIDE_BY.has(m?.by)) throw new TypeError("decide meta.by must be model, owner or session");
    const at = isoOf(now());
    let applied = 0;
    const refused = [];
    const records = [];
    for (const decision of Array.isArray(decisions) ? decisions : []) {
      const kind = typeof decision?.kind === "string" ? decision.kind : "";
      let taken = decision;
      if (kind === "theme.link" && m.by !== "model") {
        const keeper = keeperDecision(decision, at);
        if (keeper.refused) { refused.push({ decision, reason: keeper.refused }); continue; }
        taken = keeper.decision;
      } else if (!kind.startsWith("line.") && !kind.startsWith("tag.")) {
        refused.push({ decision, reason: RULE_ONLY });
        continue;
      } else if (kind === "line.create" && decision.line !== null && typeof decision.line === "object" && decision.line.id === undefined) {
        taken = { ...decision, line: { ...decision.line, id: shortId() } };
      }
      // A bind by the word is the host's, for a new word only, or the owner's or a session's.
      if (decision.match !== undefined && m.by === "model" && decision.origin?.kind !== "newWord") {
        refused.push({ decision, reason: WORD_BY_HOST });
        continue;
      }
      const own = {
        ...(typeof decision.why === "string" && decision.why.trim() ? { why: decision.why.trim() } : {}),
        ...(Array.isArray(decision.evidence) ? { evidence: decision.evidence } : {}),
        ...(decision.origin ? { origin: decision.origin } : {}),
      };
      const planned = planDecision(state(), taken, meta(at, m.by, { ...m, ...own }));
      if (planned.record) { append(planned.record); applied += 1; records.push(planned.record); }
      else if (planned.refused) refused.push({ decision, reason: planned.refused });
    }
    return { applied, refused, records };
  }

  // The list's theme made `theme` again. upsert keeps what an input leaves
  // out: say outright that these were not there.
  const putBack = (theme, current) =>
    themes.upsert({ ignition: null, catalysts: [], reasonWords: [], ...(current?.sources ? { sources: [] } : {}), ...theme });

  // Save a theme and record the change with the whole theme on both sides. A
  // change the ledger did not take is put back: left on the list, a retry
  // would find nothing to change and it would never be on record.
  async function writeTheme(current, next, action, m) {
    const link = state().themes.get(current.id);
    const saved = await themes.upsert(next);
    try {
      const planned = record({ kind: "theme.change", themeId: current.id, themeName: saved.name, lineId: link?.lineId ?? null, action, before: current, after: saved }, m);
      return { saved, planned };
    } catch (error) {
      log(`题材 ${current.id} 的改动没记进账本：${error?.message ?? error}`);
      try {
        await putBack(current, saved);
      } catch (failed) {
        log(`题材 ${current.id} 没改回去：${failed?.message ?? failed}`);
        throw halfRecorded();
      }
      throw notRecorded();
    }
  }

  // Land an answer: the ignition and catalysts on the line, on its agent themes,
  // and as proposals for the owner's. Returns the ids written and the themes proposed to.
  async function applyAnswerNow({ lineId, day, run, resolved, themes: listedThemes }) {
    const at = isoOf(now());
    const m = () => meta(at, "model", { run, day, why: ANSWER_WHY });
    const applied = [];
    const proposals = [];
    const keep = (planned) => { if (planned?.record) applied.push(planned.record.id); };
    const ign = resolved?.ignition ?? {};
    const picked = ign.kind === "picked" && !ign.notFound && typeof ign.date === "string" && typeof ign.driver === "string" && ign.driver !== "";
    const driver = typeof ign.driver === "string" ? ign.driver : "";
    const catalysts = (Array.isArray(resolved?.catalysts) ? resolved.catalysts : [])
      .filter((c) => typeof c?.date === "string" && typeof c?.text === "string");
    const newsOf = (item) => (Array.isArray(item?.news) ? item.news : []);

    if (picked) keep(record({ kind: "line.ignition", lineId, date: ign.date }, m()));
    if (driver !== "" || catalysts.length > 0) {
      // No driver found is not "there is none": the line keeps the catalyst text it has.
      keep(record({
        kind: "line.catalyst", lineId, catalyst: driver !== "" ? driver : lineOf(state(), lineId)?.catalyst ?? "",
        events: catalysts.map((c) => ({ date: c.date, what: c.text, evidence: newsOf(c).map((n) => n.title).filter((t) => typeof t === "string") })),
        links: newsLinks([...newsOf(ign), ...catalysts.flatMap(newsOf)]),
      }, m()));
    }
    if (!picked && catalysts.length === 0) return { applied, proposals };

    const s = state();
    const listed = themes.list();
    // The line's ignition as it stands now: a theme never gets another date than it.
    const lineIgnition = lineOf(s, lineId)?.ignition ?? null;
    const dated = picked && (lineIgnition === null || lineIgnition === ign.date);
    for (const entry of Array.isArray(listedThemes) ? listedThemes : []) {
      const themeId = typeof entry === "string" ? entry : entry?.themeId;
      const current = listed.find((t) => t.id === themeId);
      if (!current) { log(`答案落不到题材 ${themeId}：名单里没有`); continue; }
      // Only a theme the ledger has as the agent's is written; anything else is the owner's.
      const agent = s.themes.get(themeId)?.owner === "agent" && entry?.owner !== "owner";
      if (!agent) { proposals.push(themeId); continue; }
      const next = { ...current };
      // An ignition the theme already has stays: moving it is the owner's.
      if (dated && !current.ignition) next.ignition = { date: ign.date, driver };
      if (catalysts.length > 0) next.catalysts = catalysts.map((c) => ({ date: c.date, text: c.text }));
      if (sameTheme(next, current)) continue;
      try {
        keep((await writeTheme(current, next, "ignition", m())).planned);
      } catch (error) {
        log(`题材 ${themeId} 的起爆日没存上：${error?.message ?? error}`);
      }
    }
    return { applied, proposals };
  }

  // The kept answer `answerId`, and the theme it names, for the owner to adopt from.
  function answerAndTheme(answerId, themeId) {
    const answer = answers?.byId?.(answerId) ?? null;
    if (!answer) throw new RangeError(NO_ANSWER);
    const theme = themes.list().find((t) => t.id === themeId);
    if (!theme) throw new RangeError(NO_THEME);
    if (!Array.isArray(answer.themeIds) || !answer.themeIds.includes(themeId)) throw new RangeError(NOT_ITS_THEME);
    return { answer, theme };
  }

  const withMemberIdentity = (theme, symbol, identity, suffix = null) => {
    const swap = (list) => list.map((x) => (x.symbol === symbol ? { ...x, role: withIdentity(x.role, identity, suffix) } : x));
    return { ...theme, cores: swap(theme.cores), followers: swap(theme.followers) };
  };

  // The last identity the owner (or a session) gave the stock on the theme
  // after `since`, not undone: { at, by, to }, the role whole; else null.
  function settledSince(themeId, symbol, since) {
    const { undone } = state();
    let last = null;
    for (const r of load()) {
      if (r.kind !== "theme.change" || r.themeId !== themeId || (r.by !== "owner" && r.by !== "session")) continue;
      if (undone.has(r.id) || !(Date.parse(r.at) > Date.parse(since))) continue;
      const turned = [...identityChanges(r.before, r.after), ...identitiesAdded(r.before, r.after)].find((x) => x.symbol === symbol);
      if (turned) last = { at: r.at, by: r.by, to: turned.to };
    }
    return last;
  }

  // The example in use of the stock on the answer's line (where teach() keeps
  // it), or null. Examples that cannot be read do not hold an adoption back.
  function exampleOf(answer, symbol) {
    try {
      return teachingBook()?.inUse(answer.lineId).find((x) => x.symbol === symbol) ?? null;
    } catch (error) {
      log(`采纳身份时例子没读出来：${error?.message ?? error}`);
      return null;
    }
  }

  // What the owner is asked before the adoption overwrites what was settled, or null.
  // Settled while the model was running counts: the answer did not see it.
  function overwrites({ answer, themeId, member, identity, against }) {
    if (against) {
      const why = against.why.replace(/[。．.]+$/u, "");
      return `你 ${monthDay(beijingDate(against.at))} 教过：${against.identity}，因为${why}。改成${identity}的话，这条例子一起撤。还要改吗？`;
    }
    const settled = settledSince(themeId, member.symbol, answer.asked ?? answer.at);
    if (!settled) return null;
    const word = identityOf(settled.to);
    // Taken off the list and put back since, say: there is nothing of the owner's left to overwrite.
    if (word !== identityOf(member.role) || word === identityOf(identity)) return null;
    const when = `${monthDay(beijingDate(settled.at))} ${BEIJING_CLOCK.format(new Date(settled.at))}`;
    return `这份答案是 ${monthDay(answer.day)} 的，${settled.by === "session" ? "会话里" : "你"} ${when} ${word === null ? "已经把身份去掉了" : `已经定成${word}`}。还要改吗？`;
  }

  async function adoptNow({ themeId, symbol, identity, suffix = null, answerId, confirm = false }) {
    const { answer, theme } = answerAndTheme(answerId, themeId);
    const proposed = (answer.answer?.stocks ?? []).find((x) => x.symbol === symbol);
    if (!proposed || proposed.identity !== identity || (proposed.suffix ?? null) !== (suffix ?? null)) throw new RangeError(NOT_IN_ANSWER);
    const member = membersOf(theme).find((x) => x.symbol === symbol);
    if (!member) throw new RangeError(NOT_ON_THEME);
    const next = withMemberIdentity(theme, symbol, identity, suffix);
    if (sameTheme(next, theme)) return theme;
    const example = exampleOf(answer, symbol);
    const against = example && example.identity !== identity ? example : null;
    if (confirm !== true) {
      const question = overwrites({ answer, themeId, member, identity, against });
      if (question) throw confirmNeeded(question);
    }
    const m = meta(isoOf(now()), "owner", { run: answer.run, day: answer.day, why: ADOPT_WHY });
    const { saved } = await writeTheme(theme, next, "role", m);
    if (against) {
      try {
        teachingBook().void({ targetId: against.id, why: ADOPT_WHY });
      } catch (error) {
        log(`采纳了身份，原来的例子没撤成：${error?.message ?? error}`);
      }
    }
    return saved;
  }

  // The book, for what cannot be done without it.
  function openTeachings() {
    let book = null;
    try {
      book = teachingBook();
    } catch (error) {
      log(`存原因的文件没读出来：${error?.message ?? error}`);
    }
    if (!book) throw teachingsUnread();
    return book;
  }

  // What the model was shown in `run`, copied beside the examples (the run's
  // folder goes after 45 days): the file's name, or null when there is none.
  function keepEvidence(opId, run) {
    try {
      const evidence = evidenceOf(run) ?? null;
      if (evidence === null) return null;
      const file = `teach-${opId}.json`;
      store.writeJson(file, evidence);
      return file;
    } catch (error) {
      log(`例子的证据没抄下来：${error?.message ?? error}`);
      return null;
    }
  }

  // The list and the ledger first, then the evidence, then the example, which
  // alone says the opId is done: the same opId again takes up what is missing.
  async function teachNow({ opId, answerId, themeId, symbol, identity, why, by = "owner" }) {
    const book = openTeachings();
    const kept = book.byId(opId);
    if (kept) {
      const { record: example } = book.add({ ...kept, answerId, themeId, symbol, identity, why, by }); // throws when it says something else
      if (book.isVoid(opId)) throw exampleVoided();
      return { theme: themes.list().find((t) => t.id === themeId) ?? null, example, duplicate: true };
    }
    const { answer, theme } = answerAndTheme(answerId, themeId);
    const member = membersOf(theme).find((x) => x.symbol === symbol);
    if (!member) throw new RangeError(NOT_ON_THEME);
    const changes = identityOf(member.role) !== identity;
    const ledgerBy = by === "claude" ? "session" : "owner";
    // An earlier try got as far as the ledger: only the example is missing,
    // unless this says something else, or the list no longer has what it wrote.
    const earlier = load().find((r) => r.kind === "theme.change" && r.teach === opId);
    if (earlier) {
      const same = earlier.themeId === themeId && earlier.why === why && earlier.by === ledgerBy && earlier.run === (answer.run ?? null) && earlier.day === answer.day &&
        identityChanges(earlier.before, earlier.after).some((x) => x.symbol === symbol && identityOf(x.to) === identity);
      if (!same) throw conflict();
      if (changes) throw changedAfterTeach();
    }
    let saved = theme;
    if (changes) {
      const m = meta(isoOf(now()), ledgerBy, { run: answer.run, day: answer.day, why, teach: opId });
      saved = (await writeTheme(theme, withMemberIdentity(theme, symbol, identity), "role", m)).saved;
    }
    const said = (answer.answer?.stocks ?? []).find((x) => x.symbol === symbol);
    const fields = {
      opId, by, lineId: answer.lineId, lineName: answer.lineName, themeId, symbol, name: member.name, day: answer.day, identity, why, answerId,
      before: said ? { identity: said.identity, suffix: said.suffix ?? null } : null, evidenceFile: keepEvidence(opId, answer.run),
    };
    try {
      return { theme: saved, example: book.add(fields).record, duplicate: false };
    } catch (error) {
      log(`定下身份的原因没存上：${error?.message ?? error}`);
      throw exampleNotStored(changes || Boolean(earlier));
    }
  }

  function voidTeachingNow(id) {
    const book = openTeachings();
    if (!book.byId(id)) throw new RangeError(NO_EXAMPLE);
    book.void({ targetId: id, why: "你撤掉的" });
    return { voided: true, ruleKept: ruleKeptOf(id) };
  }

  const memoryService = () => (typeof memory === "function" ? memory() : memory);
  // Whether the rule recorded from an example is still in force; null when that cannot be told, which does not hold the taking back.
  function ruleKeptOf(id) {
    if (!memoryService()) return null;
    try {
      const rule = ruleOfExample(memoryService(), id);
      return rule !== null && memoryService().rules().some((x) => x.id === rule.id);
    } catch (error) {
      log(`撤了例子，由它写成的规矩还在不在没查出来：${error?.message ?? error}`);
      return null;
    }
  }

  function settleNow({ id, choice, text, voids }) {
    const book = openTeachings();
    const example = book.byId(id);
    if (!example) throw new RangeError(NO_EXAMPLE);
    return settleExample({ example, lesson: book.lessonOf(id), choice, text, voids, memory: memoryService(), book });
  }

  async function adoptIgnitionNow({ themeId, answerId }) {
    const { answer, theme } = answerAndTheme(answerId, themeId);
    const ign = answer.answer?.ignition ?? {};
    if (typeof ign.date !== "string" || typeof ign.driver !== "string" || ign.driver === "") throw new RangeError(NO_IGNITION);
    const next = { ...theme, ignition: { date: ign.date, driver: ign.driver } };
    if (sameTheme(next, theme)) return theme;
    const m = meta(isoOf(now()), "owner", { run: answer.run, day: answer.day, why: ADOPT_WHY });
    return (await writeTheme(theme, next, "ignition", m)).saved;
  }

  // One theme saved by hand (`save` writes the list and gives the theme as
  // saved) and its record, as one step: nothing else writes the theme between
  // reading it before, the save and the record. The save stands without its record.
  async function editThemeNow(id, save, by) {
    const before = themes.list().find((t) => t.id === id) ?? null;
    const after = await save();
    try {
      ownerEditedNow(before, after, by);
    } catch (error) {
      log(`改题材后账本没记上：${error?.message ?? error}`);
    }
    return after;
  }

  // The theme list was edited by hand and is saved already: only the ledger is
  // written here. An agent's theme goes to the owner first: any later change
  // of it would take the edited list for the agent's own last write (and a
  // hand-over after the edit's record would keep the edit from being undone).
  function ownerEditedNow(before, after, by) {
    if (!before || sameTheme(before, after)) return;
    const s = state();
    const link = s.themes.get(after.id);
    const lineId = lineOf(s, link?.lineId)?.id ?? null;
    const last = s.last.get(after.id);
    const at = isoOf(now());
    const day = dayOfNow();
    if (link?.owner === "agent" && (handEdited(after, before) || (last && handEdited(after, last)))) {
      record({ kind: "theme.link", themeId: after.id, themeName: after.name, lineId, owner: "owner" }, meta(at, "rule", { why: HAND_EDITED_WHY, day }));
    }
    record({ kind: "theme.change", themeId: after.id, themeName: after.name, lineId, action: "edit", before, after }, meta(at, by, { why: EDIT_WHY[by], day }));
    if (lineId) voidChanged(lineId, before, after, VOID_WHY[by]);
  }

  // A theme of the line went from `before` to `after`: void the line's examples
  // of stocks now given another identity than the example's. A stock left
  // without one (only a note, or off the list) keeps its example.
  function voidChanged(lineId, before, after, why) {
    const changed = [...identityChanges(before, after), ...identitiesAdded(before, after)];
    if (changed.length === 0) return;
    try {
      const book = teachingBook();
      if (!book) return;
      const to = new Map(changed.map((x) => [x.symbol, identityOf(x.to)]));
      for (const example of book.inUse(lineId)) {
        const identity = to.get(example.symbol) ?? null;
        if (identity !== null && identity !== example.identity) book.void({ targetId: example.id, why });
      }
    } catch (error) {
      log(`改了身份，原来的例子没撤成：${error?.message ?? error}`);
    }
  }

  async function undoNow(recordId) {
    const all = load();
    // Filed under the day of the record it undoes, so the two are shown together.
    const target = all.find((r) => r.id === recordId);
    const m = meta(isoOf(now()), "owner", { why: "撤回", day: target ? dayOf(target) : undefined });
    const planned = planUndo(state(), all, recordId, m);
    if (planned.refused) throw new RangeError(planned.refused);
    if (target.kind === "theme.change") {
      if (!(target.before === null || target.before?.id === target.themeId)) throw new RangeError(UNREADABLE_RECORD);
      const current = themes.list().find((t) => t.id === target.themeId) ?? null;
      if (!sameTheme(current, target.after)) throw new RangeError(CHANGED_SINCE);
      if (target.before === null) themes.remove(target.themeId);
      else await putBack(target.before, current);
    }
    append(planned.record);
    if (target.teach) {
      // Undone either way: an example never stored, or one that cannot be voided now, does not hold it back.
      try {
        teachingBook()?.void({ targetId: target.teach, why: UNDO_VOID_WHY });
      } catch (error) {
        log(`撤回了定下的身份，例子没撤成：${error?.message ?? error}`);
      }
    }
    // An example taught when the list said it already has no tie to the change
    // undone: it goes when the list put back says otherwise.
    if (target.kind === "theme.change") {
      const s = state();
      const line = lineOf(s, s.themes.get(target.themeId)?.lineId);
      if (line) voidChanged(line.id, target.after, target.before, UNDO_VOID_WHY);
    }
  }

  function changes(date) {
    const all = load();
    const s = state();
    const byId = new Map(all.map((r) => [r.id, r]));
    const probe = { id: "probe", at: isoOf(now()), by: "owner" };
    return all
      .filter((r) => !(r.by === "rule" && r.why === BOOT_WHY) && dayOf(r) === date)
      .map((r) => {
        const undone = s.undone.has(r.id);
        // An ownership link the rules wrote would only be written again at the next look.
        const ruleLink = r.kind === "theme.link" && r.by === "rule";
        const canUndo = r.kind !== "undo" && r.kind !== NO_ROOM && !ruleLink && !undone && Boolean(planUndo(s, all, r.id, probe).record);
        // The agent's own reason for the change (the model's or a session's).
        // A model's record made before each decision kept its reason holds
        // only which round it was: no reason.
        const why = AGENT_BY.has(r.by) && typeof r.why === "string" && !ROUND_WORDS.has(r.why) ? r.why : "";
        // What a change came of: a new word after the close (its word only).
        const origin = r.origin?.kind === "newWord" && typeof r.origin.word === "string" ? { origin: { kind: "newWord", word: r.origin.word } } : {};
        return { id: r.id, at: r.at, by: r.by, run: r.run ?? null, text: textOf(r, byId), why, undone, canUndo, ...origin };
      });
  }

  // The words the model placed after the close (records with a new word's
  // origin still in effect): Map<tagKey(word), { created }>, `created` when a
  // new line was made of it.
  // Whether a new word's theme for `lineId` may still be made: the line
  // still there and not merged away (it is made the day the line is on the
  // main tier, whenever that is).
  function stillPlaceable(lineId) {
    const line = state().lines.get(lineId);
    return Boolean(line && line.mergedInto === null);
  }

  // A word whose theme found no room is `noRoom` while it may still be made
  // (stillPlaceable: there is no window), else `missed`.
  function wordOrigins() {
    const s = state();
    const out = new Map();
    const of = (word) => {
      const key = tagKey(word);
      if (!out.has(key)) out.set(key, { created: false });
      return out.get(key);
    };
    for (const r of load()) {
      if (!isNewWordOrigin(r) || s.undone.has(r.id)) continue;
      if (r.kind === "line.create" || r.kind === "tag.bind" || r.kind === "tag.generic") {
        const value = of(r.origin.word);
        if (r.kind === "line.create" && lineOf(s, r.line?.id)) value.created = true;
      } else if (r.kind === "theme.change" && r.action === "create") {
        const value = of(r.origin.word);
        value.theme = { id: r.themeId, name: r.after?.name ?? r.themeName ?? r.themeId };
        delete value.noRoom;
      } else if (r.kind === NO_ROOM) {
        const value = of(r.origin.word);
        if (!value.theme) { value.noRoom = r.why; value.at = { day: dayOf(r), lineId: r.lineId }; }
      }
    }
    for (const value of out.values()) {
      const at = value.at;
      delete value.at;
      if (value.noRoom === undefined || !at) continue;
      if (!stillPlaceable(at.lineId)) { value.missed = value.noRoom; delete value.noRoom; }
    }
    return out;
  }

  // The two agent themes on the list longest without a limit-up on or
  // before `date` (by the day book: a limit-up of the line, or one whose
  // reason holds a word of the theme), never seen first: what the owner may
  // delete to make room. [{ themeId, name, last: date|null }]
  function spareThemes(date) {
    const s = state();
    const days = [...(dayBook ? dayBook.days() : new Map())].filter(([day]) => day <= date).sort((a, b) => (a[0] < b[0] ? 1 : -1));
    const counted = new Map();
    const countsOn = (day, up) => {
      if (!counted.has(day)) counted.set(day, lineCounts(up, s));
      return counted.get(day);
    };
    const lastOf = (theme) => {
      const lineId = lineOf(s, s.themes.get(theme.id)?.lineId)?.id;
      const words = wordsOf(theme);
      for (const [day, kept] of days) {
        const up = kept?.up;
        if (!up) continue;
        if (lineId && (countsOn(day, up).get(lineId) ?? 0) > 0) return day;
        if (words.length && Object.values(up).some((entry) => hasWord(reasonText(entry?.r), words))) return day;
      }
      return null;
    };
    return themes.list().filter((theme) => s.themes.get(theme.id)?.owner === "agent")
      .map((theme) => ({ themeId: theme.id, name: theme.name, last: lastOf(theme) }))
      .sort((a, b) => ((a.last ?? "") < (b.last ?? "") ? -1 : (a.last ?? "") > (b.last ?? "") ? 1 : 0))
      .slice(0, 2);
  }

  // What became of a review's candidates since the review was made, by the
  // ledger as it stands: the model answers after the day's review is saved,
  // and the owner may undo what it decided. A candidate whose tag now belongs
  // to a line is that line (`lineId`, `lineName`): `listed` when a theme of
  // the line is on the list (`themeId`, `themeName`), `named` when none is; a
  // tag found too wide is `generic`. A tag left without a line by the owner's
  // undo is `fixed`: the ledger takes no decision of the agent's about it any
  // more, so it is not waiting for the model. A candidate nobody answered, and
  // any line that was no candidate, is handed back as it is (the same object).
  function recheck(kept) {
    const s = state();
    let listed = null;
    return (Array.isArray(kept) ? kept : []).map((line) => {
      if (line?.outcome !== "candidate" || typeof line.tag !== "string") return line;
      const key = tagKey(line.tag);
      if (!key) return line;
      if (s.generic.has(key)) return { ...line, outcome: "generic" };
      const bound = s.tags.get(key);
      const to = bound ? lineOf(s, bound.lineId) : null;
      if (!to) return s.fixed.has(key) ? { ...line, outcome: "fixed" } : line;
      listed ??= themes.list();
      const theme = themeOfLine(to.id, s, listed);
      return theme
        ? { ...line, lineId: to.id, lineName: to.name, outcome: "listed", themeId: theme.id, themeName: theme.name }
        : { ...line, lineId: to.id, lineName: to.name, outcome: "named" };
    });
  }

  return {
    state,
    bootstrap: () => serial(bootstrapNow),
    /** At start, after bootstrap: ask the latest closed trading day's answers still missing (not in the session). */
    catchUp: () => serial(catchUpNow),
    look: async (input) => {
      const ready = await withTags(input);
      return serial(() => lookNow(ready));
    },
    closeDay: async (input) => {
      const ready = await withTags(input);
      return serial(async () => {
        await closeNow(ready);
        closedDays.add(ready.date);
      });
    },
    /**
     * Whether the close of `date` is done for the plan's close round: closeDay
     * ran for it (or, after a restart, catchUp took it up), no naming or answer
     * round of it is queued or going, none waits for the day book, and no retry
     * of the close's naming or answers is pending (preflight S14). Answers that
     * wait for that very plan round do not count.
     */
    closeSettled: (date) => closedDays.has(date) && !holdsPlan(date),
    /** Whether a round that may still answer a line for `date` is to come or going, closed day or not (the board's cards). */
    answersPending,
    // A merge recorded folds the themes that come to share a line at once (not at the next look).
    decide: (decisions, m) => serial(async () => {
      const result = decideNow(decisions, m);
      if (result.records.some((r) => r.kind === "line.merge")) await foldNow(isoOf(now()), dayOfNow());
      return result;
    }),
    /** A theme deleted from the list (DELETE /api/themes/:id): its link ends on record, by the owner. */
    themeDeleted: (themeId, themeName) => serial(() => {
      const at = isoOf(now());
      record({ kind: "theme.unlink", themeId, ...(typeof themeName === "string" ? { themeName } : {}) }, meta(at, "owner", { why: "你从名单删了这个题材。", day: dayOfNow() }));
    }),
    /**
     * A theme saved by hand (PUT /api/themes/:id), by "owner" or "session": `save` is
     * called in turn and must not call this service. A new theme is not recorded.
     * @returns {Promise<object>} what `save` gave; its error passes through, nothing recorded
     */
    editTheme: (id, save, by) => serial(() => editThemeNow(id, save, by)),
    /** @returns {Promise<{ applied: string[], proposals: string[] }>} record ids written; theme ids only proposed to */
    applyAnswer: (input) => serial(() => applyAnswerNow(input)),
    /**
     * The owner adopts one stock's proposed identity on one theme. Without `confirm: true`
     * it asks before overwriting what the owner settled after the answer, or taught.
     * @throws {RangeError} for the page; else an Error with httpStatus and code (409 CONFIRM_NEEDED: the question)
     */
    adopt: (input) => serial(() => adoptNow(input)),
    /**
     * The owner settles a stock's identity on a theme, with why, from a kept
     * answer; `by` "claude" when Claude writes it down for the owner. The same opId
     * again gives back what was kept, or finishes a try that stopped half way.
     * An example newly kept has its line judged again, not waited for (judgingOf).
     * @returns {Promise<{ theme: object|null, example: object, duplicate: boolean }>}
     * @throws {RangeError} for the page; else an Error with httpStatus and code
     */
    teach: (input) => serial(async () => {
      const result = await teachNow(input);
      if (!result.duplicate) startJudging(result.example.id);
      return result;
    }),
    /**
     * How far judging an example's line again got, since this start; null when it is over or was never begun.
     * @returns {{ state: "queued"|"running"|"plan"|"left", reason: string|null }|null}
     */
    judgingOf,
    /**
     * What the owner says of the rule drafted from an example: "rule" or "edited"
     * (with `text`) records it, `voids` the old ones voided for it, "only" neither.
     * Cut off half way, sending it again finishes it; settled already, it gives what was settled.
     * @returns {Promise<{ settled: object, rule: { id, text }|null, duplicate: boolean }>}
     * @throws {RangeError} for the page; else an Error with httpStatus and code
     */
    settle: (input) => serial(() => settleNow(input)),
    /** An example taken back; the list and the rule written from it (`ruleKept`: in force; null when not known) stay. @throws {RangeError} when there is none */
    voidTeaching: (id) => serial(() => voidTeachingNow(id)),
    /** The owner takes an answer's ignition and driver onto a theme. @throws {RangeError} */
    adoptIgnition: (input) => serial(() => adoptIgnitionNow(input)),
    undo: (recordId) => serial(() => undoNow(recordId)),
    changes,
    wordOrigins,
    spareThemes,
    /** What one record changed, in the words of the changes list. */
    describe: (record) => textOf(record, new Map(load().map((r) => [r.id, r]))),
    recheck,
    /** Resolves when the namer and answerer calls started so far have finished. */
    async settled() {
      while (naming.size) await Promise.allSettled([...naming]);
    },
  };
}
