// Themes (题材): named groups of leader stocks (cores) and follower stocks with
// an optional sector index, shaped like the elements of CORE_GROUPS and kept
// in themes.json as { v: 1, themes }. Nothing saved means the seed; reading
// never writes. The first upsert or remove writes the whole current list.
import { CORE_GROUPS } from "./core-sector-config.mjs";
import { SYMBOL_RE } from "./trades-ledger.mjs";

const FILE = "themes.json";
const MISSING = Symbol("missing");
const MAX_THEMES = 8;
const MAX_CORES = 4;
const MAX_FOLLOWERS = 12;
const MAX_NAME = 12;
const INDEX_RE = /^BK\d{4}$/;
const LEADER_ROLE = "龙头";
const FOLLOWER_ROLE = "同题材观察";

export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Every key a theme may carry. Only sources may be absent from a saved one.
export const THEME_KEYS = Object.freeze([
  "id",
  "name",
  "description",
  "index",
  "cores",
  "followers",
  "universeNote",
  "sources",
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
    if (typeof member.symbol !== "string" || !SYMBOL_RE.test(member.symbol))
      return "股票代码要是 sh60、sh68、sz00、sz30 开头再加 4 位数字，例如 sz002242。";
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

// Why a theme breaks the rules, or null when it keeps them. An input may
// leave out member names and roles, the index name and source, description,
// universeNote and sources; a saved theme (`complete`) leaves out only sources.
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
  return indexProblem(theme.index, complete) ?? membersProblem(theme, complete) ?? sourcesProblem(theme.sources);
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
    new Set(saved.themes.map((theme) => theme.id)).size === saved.themes.length
  );
}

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
    // replaced theme keeps the description, universeNote and sources the
    // input leaves out.
    async upsert(input) {
      const reason = problem(input, false);
      if (reason) throw new RangeError(reason);
      const unnamed = [...input.cores, ...input.followers]
        .filter((member) => member.name === undefined)
        .map((member) => member.symbol);
      const found = unnamed.length ? await resolveNames(unnamed) : new Map();
      const nameOf = (symbol) => (isText(found.get(symbol)) ? found.get(symbol) : symbol);
      const member = (defaultRole) => ({ symbol, name, role }) => ({
        symbol,
        name: name ?? nameOf(symbol),
        role: role ?? defaultRole,
      });
      // Read only now that the names are in, so a save made meanwhile is kept.
      const themes = load();
      const at = themes.findIndex((theme) => theme.id === input.id);
      const old = at < 0 ? undefined : themes[at];
      if (!old && themes.length >= MAX_THEMES)
        throw new RangeError(`题材最多 ${MAX_THEMES} 个，先删掉一个再加。`);
      const theme = {
        id: input.id,
        name: input.name,
        description: input.description ?? old?.description ?? "",
        index: input.index && {
          symbol: input.index.symbol,
          name: input.index.name ?? input.index.symbol,
          source: "eastmoney",
        },
        cores: input.cores.map(member(LEADER_ROLE)),
        followers: input.followers.map(member(FOLLOWER_ROLE)),
        universeNote: input.universeNote ?? old?.universeNote ?? "",
      };
      const sources = input.sources ?? old?.sources;
      if (sources) theme.sources = sources.map(({ label, url }) => ({ label, url }));
      if (old) themes[at] = theme;
      else themes.push(theme);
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
