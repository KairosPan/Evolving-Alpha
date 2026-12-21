// Themes (题材): named groups of leader stocks (cores) and follower stocks with
// an optional sector index, shaped like the elements of CORE_GROUPS and kept
// in themes.json as { v: 1, themes }. Nothing saved means the seed; reading
// never writes. The first upsert or remove writes the whole current list.
// Codes and the total size follow the sector service's own limits, so every
// list kept here is one the sector board can show.
//
// A theme may carry reasonWords (2026-12-15): the words the limit-up pool's
// reasons name this theme by ("量子", "密码"). The market page finds the
// theme's limit-ups off its list by them (role-tracks.mjs, outsideOf); a
// theme without them is compared within its list.
//
// A theme may also carry its ignition (起爆日, 2026-12-15): { date, driver },
// the day the theme itself took off and what drove it that day (a day the
// whole market rose on something else is not it), and catalysts: what came
// after, [{ date, text }]. The market page counts every member's gain from
// the close before the ignition day. Both are written by whoever reviews the
// theme, never worked out from prices.
import { CORE_GROUPS } from "./core-sector-config.mjs";
import { isSectorStockSymbol, MAX_SECTOR_GROUPS, MAX_SECTOR_RESOURCES } from "./core-sector-service.mjs";

const FILE = "themes.json";
const MISSING = Symbol("missing");
const MAX_THEMES = MAX_SECTOR_GROUPS;
const MAX_CORES = 4;
const MAX_FOLLOWERS = 20;
const MAX_NAME = 12;
const MAX_WORDS = 6;
const MAX_WORD = 8;
const MAX_DRIVER = 160;
const MAX_CATALYSTS = 8;
const MAX_CATALYST = 120;
const INDEX_RE = /^BK\d{4}$/;
const LEADER_ROLE = "龙头";
const FOLLOWER_ROLE = "同题材观察";

export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Every key a theme may carry. Only sources and reasonWords may be absent from a saved one.
export const THEME_KEYS = Object.freeze([
  "id",
  "name",
  "description",
  "index",
  "cores",
  "followers",
  "universeNote",
  "sources",
  "reasonWords",
  "ignition",
  "catalysts",
]);
const INDEX_KEYS = ["symbol", "name", "source"];
const MEMBER_KEYS = ["symbol", "name", "role"];
const SOURCE_KEYS = ["label", "url"];

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const hasOnly = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

function isHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// A field an input may leave out must still be `ok` when it is there; a
// saved theme (`complete`) must carry it.
const fieldProblem = (value, complete, ok) => (complete || value !== undefined) && !ok(value);

function indexProblem(index, complete) {
  if (index === null) return null;
  if (!isPlainObject(index) || !hasOnly(index, INDEX_KEYS) || typeof index.symbol !== "string" || !INDEX_RE.test(index.symbol))
    return "板块指数代码要是 BK 加 4 位数字，例如 BK1090；没有板块指数就留空。";
  if (fieldProblem(index.name, complete, isText)) return "板块指数的名字要是文字。";
  if (fieldProblem(index.source, complete, (source) => source === "eastmoney"))
    return "板块指数只支持东方财富的板块代码。";
  return null;
}

function membersProblem({ cores, followers }, complete) {
  if (!Array.isArray(cores) || cores.length < 1 || cores.length > MAX_CORES)
    return `龙头要有 1 到 ${MAX_CORES} 只。`;
  if (!Array.isArray(followers) || followers.length > MAX_FOLLOWERS)
    return `跟着走的最多 ${MAX_FOLLOWERS} 只。`;
  const seen = new Set();
  // Spreading turns a hole into undefined, so a gap cannot slip through.
  for (const member of [...cores, ...followers]) {
    if (!isPlainObject(member) || !hasOnly(member, MEMBER_KEYS))
      return "每只股票只能带代码、名字和角色。";
    if (!isSectorStockSymbol(member.symbol))
      return "股票代码要是沪市 sh60、sh688 或深市 sz00、sz30 开头的 8 位代码，例如 sz002242。";
    if (seen.has(member.symbol)) return `${member.symbol} 在这个题材里出现了两次。`;
    seen.add(member.symbol);
    if (fieldProblem(member.name, complete, isText) || fieldProblem(member.role, complete, isText))
      return `${member.symbol} 的名字和角色要是文字。`;
  }
  return null;
}

function sourcesProblem(sources) {
  if (sources === undefined) return null;
  if (!Array.isArray(sources)) return "分组依据要是一组链接。";
  for (const source of sources)
    if (!isPlainObject(source) || !hasOnly(source, SOURCE_KEYS) || !isText(source.label) || !isHttpsUrl(source.url))
      return "分组依据的每一条要有标题和 https 链接。";
  return null;
}

/** How many limit-up reason words (reasonWords) a theme holds, and whether one word may be among them. */
export const MAX_REASON_WORDS = MAX_WORDS;
export const isReasonWord = (word) => typeof word === "string" && word === word.trim() && [...word].length >= 2 && [...word].length <= MAX_WORD && !/[\s+]/.test(word);

function wordsProblem(words) {
  if (words === undefined) return null;
  const ok = Array.isArray(words) && words.length <= MAX_WORDS && new Set(words).size === words.length &&
    words.every(isReasonWord);
  return ok ? null : `涨停原因的关键词最多 ${MAX_WORDS} 个，每个 2 到 ${MAX_WORD} 个字，不带空格和加号，不重复。`;
}

const isDate = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const isLine = (value, max) => typeof value === "string" && value === value.trim() && value !== "" && [...value].length <= max && !/[\r\n]/.test(value);

function ignitionProblem(ignition) {
  if (ignition === undefined || ignition === null) return null;
  const ok = isPlainObject(ignition) && hasOnly(ignition, ["date", "driver"]) && isDate(ignition.date) && isLine(ignition.driver, MAX_DRIVER);
  return ok ? null : `起爆日要有日期（例如 2026-11-30）和当天的驱动（一句话，最多 ${MAX_DRIVER} 个字）。`;
}

function catalystsProblem(catalysts) {
  if (catalysts === undefined) return null;
  const ok = Array.isArray(catalysts) && catalysts.length <= MAX_CATALYSTS &&
    catalysts.every((item) => isPlainObject(item) && hasOnly(item, ["date", "text"]) && isDate(item.date) && isLine(item.text, MAX_CATALYST));
  return ok ? null : `后面的催化最多 ${MAX_CATALYSTS} 条，每条要有日期和一句话（最多 ${MAX_CATALYST} 个字）。`;
}

// Why a theme breaks the rules, or null when it keeps them. An input may
// leave out member names and roles, the index name and source, description,
// universeNote, sources, reasonWords, ignition and catalysts; a saved theme
// (`complete`) leaves out only those last four.
function problem(theme, complete) {
  if (!isPlainObject(theme)) return "题材要是一个对象。";
  if (!hasOnly(theme, THEME_KEYS)) return `题材只能带这些内容：${THEME_KEYS.join("、")}。`;
  if (typeof theme.id !== "string" || !THEME_ID_RE.test(theme.id))
    return "题材编号只能用小写字母、数字和短横线，以字母或数字开头，最多 32 个字符。";
  if (!isText(theme.name) || [...theme.name].length > MAX_NAME)
    return `题材名字要有 1 到 ${MAX_NAME} 个字。`;
  if (fieldProblem(theme.description, complete, (text) => typeof text === "string") ||
      fieldProblem(theme.universeNote, complete, (text) => typeof text === "string"))
    return "题材说明要是文字。";
  return indexProblem(theme.index, complete) ?? membersProblem(theme, complete) ?? sourcesProblem(theme.sources) ?? wordsProblem(theme.reasonWords) ??
    ignitionProblem(theme.ignition) ?? catalystsProblem(theme.catalysts);
}

// Daily-bar series the sector board needs for a list: each stock and each
// sector index once, however many themes share it.
function resourceCount(themes) {
  const keys = new Set();
  for (const theme of themes) {
    if (theme.index) keys.add(`index:${theme.index.symbol}`);
    for (const member of [...theme.cores, ...theme.followers]) keys.add(`stock:${member.symbol}`);
  }
  return keys.size;
}

const tooManyThemes = () => `题材最多 ${MAX_THEMES} 个，先删掉一个再加。`;
const tooManySeries = (count) =>
  `所有题材合起来最多 ${MAX_SECTOR_RESOURCES} 只股票和板块指数（几个题材共用的只算一次），这样保存会有 ${count} 个。`;

/**
 * Why `themes` has no room for one more theme `added`, in the words upsert
 * refuses it with; null when it has. For a caller that wants to know before
 * it tries (the daily review).
 */
export function noRoomReason(themes, added) {
  if (themes.length >= MAX_THEMES) return tooManyThemes();
  const count = resourceCount([...themes, added]);
  return count > MAX_SECTOR_RESOURCES ? tooManySeries(count) : null;
}

// The saved file must be exactly what upsert and remove write; anything else
// is reported rather than read around.
function isSavedList(saved) {
  return (
    isPlainObject(saved) &&
    Object.keys(saved).sort().join() === "themes,v" &&
    saved.v === 1 &&
    Array.isArray(saved.themes) &&
    saved.themes.length <= MAX_THEMES &&
    saved.themes.every((theme) => problem(theme, true) === null) &&
    new Set(saved.themes.map((theme) => theme.id)).size === saved.themes.length &&
    resourceCount(saved.themes) <= MAX_SECTOR_RESOURCES
  );
}

// A theme's members by code, each marked with whether it is a leader.
function membersOf(theme) {
  const members = new Map();
  for (const member of theme?.cores ?? []) members.set(member.symbol, { ...member, leader: true });
  for (const member of theme?.followers ?? []) members.set(member.symbol, { ...member, leader: false });
  return members;
}

// The name, unless it is blank or only the stock's own code: the code is
// what stands in when no name was found, so it is not a name.
const realName = (name, symbol) => (isText(name) && name !== symbol ? name : undefined);
const savedName = (members, symbol) => realName(members.get(symbol)?.name, symbol);

export function createThemesService({ store, seed = CORE_GROUPS, resolveNames = async () => new Map() }) {
  // The saved list, or a copy of the seed while nothing is saved. Each call
  // hands out a fresh copy.
  function load() {
    const saved = store.readJson(FILE, MISSING);
    if (saved === MISSING) return structuredClone(seed);
    if (!isSavedList(saved)) throw new Error(`${FILE} 的内容不是有效的题材名单，没有改动它。`);
    return saved.themes;
  }
  const save = (themes) => store.writeJson(FILE, { v: 1, themes });

  return {
    list: load,

    // Adds a theme, or replaces the one with the same id in its place. A
    // replaced theme keeps what the input leaves out: its description,
    // universeNote, sources, reasonWords (an empty list takes the words
    // away), ignition and catalysts; the saved name and role of each code it
    // still has (a code moved between leaders and followers takes the new
    // list's default role); the index name while the index code is unchanged.
    async upsert(input) {
      const reason = problem(input, false);
      if (reason) throw new RangeError(reason);
      const earlier = membersOf(load().find((theme) => theme.id === input.id));
      // A name that is only the code (saved while quotes were down, or sent
      // so) counts as no name, so it is looked up again.
      const unnamed = [...input.cores, ...input.followers]
        .filter(({ symbol, name }) => (realName(name, symbol) ?? savedName(earlier, symbol)) === undefined)
        .map((member) => member.symbol);
      const found = unnamed.length ? await resolveNames(unnamed) : new Map();
      // Read again now that the names are in, so a save made meanwhile is kept.
      const themes = load();
      const at = themes.findIndex((theme) => theme.id === input.id);
      const old = at < 0 ? undefined : themes[at];
      if (!old && themes.length >= MAX_THEMES) throw new RangeError(tooManyThemes());
      const saved = membersOf(old);
      const member = (leader) => ({ symbol, name, role }) => {
        const kept = saved.get(symbol) ?? earlier.get(symbol);
        return {
          symbol,
          name:
            realName(name, symbol) ??
            savedName(saved, symbol) ??
            savedName(earlier, symbol) ??
            realName(found.get(symbol), symbol) ??
            symbol,
          role: role ?? (kept?.leader === leader ? kept.role : leader ? LEADER_ROLE : FOLLOWER_ROLE),
        };
      };
      const keptIndex =
        input.index && old?.index?.symbol === input.index.symbol ? old.index : undefined;
      const theme = {
        id: input.id,
        name: input.name,
        description: input.description ?? old?.description ?? "",
        index: input.index && {
          symbol: input.index.symbol,
          name: input.index.name ?? keptIndex?.name ?? input.index.symbol,
          source: "eastmoney", // the only source a theme can have, saved or sent
        },
        cores: input.cores.map(member(true)),
        followers: input.followers.map(member(false)),
        universeNote: input.universeNote ?? old?.universeNote ?? "",
      };
      const sources = input.sources ?? old?.sources;
      if (sources) theme.sources = sources.map(({ label, url }) => ({ label, url }));
      const words = input.reasonWords ?? old?.reasonWords;
      if (words?.length) theme.reasonWords = [...words];
      // null takes the ignition away; an empty list, the catalysts.
      const ignition = input.ignition === undefined ? old?.ignition : input.ignition;
      if (ignition) theme.ignition = { date: ignition.date, driver: ignition.driver };
      const catalysts = input.catalysts ?? old?.catalysts;
      if (catalysts?.length) theme.catalysts = catalysts.map(({ date, text }) => ({ date, text })).sort((a, b) => a.date.localeCompare(b.date));
      if (old) themes[at] = theme;
      else themes.push(theme);
      const count = resourceCount(themes);
      if (count > MAX_SECTOR_RESOURCES) throw new RangeError(tooManySeries(count));
      save(themes);
      return theme;
    },

    remove(id) {
      const themes = load();
      const at = themes.findIndex((theme) => theme.id === id);
      if (at < 0) throw new RangeError("没有这个题材，刷新页面后再试。");
      themes.splice(at, 1);
      save(themes);
    },
  };
}
