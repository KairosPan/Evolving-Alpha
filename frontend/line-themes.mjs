// What the theme list gets for a line: a pure plan of actions (create, follow
// the line's members, rename, append, retire, relink) from the ledger state,
// the day's groups and the current themes. Nothing is written here; the caller
// applies the actions and records them in the ledger.
//
// Action = { kind, themeId, lineId, before, after, why }
//   before: the theme as it is now (null for a create); after: the whole new
//   theme (null for retire, noRoom, handEdited and relink).
//   When one theme gets both `members` and `rename`, the rename's `before` is
//   the members action's `after`, so the actions apply in order.
//   relink: the theme stays as it is; `lineId` is the surviving line to move
//   the owner's theme onto (the caller records a theme.link to it).
import { lineOf } from "./line-ledger.mjs";
import { meetsNamingBar } from "./line-groups.mjs";
import { stageDragonWords } from "./line-stages.mjs";
import { isSectorStockSymbol } from "./core-sector-service.mjs";
import { noRoomReason } from "./themes-service.mjs";
import { leaderOrder } from "./strongest-service.mjs";

export const QUIET_DAYS = 5;
const MAX_CORES = 4;
const MAX_FOLLOWERS = 20;
// 领涨, not 龙头: 龙头 is the owner's to give (settled 2026-12-15).
const LEADER_ROLE = "领涨";
const FOLLOWER_ROLE = "同题材观察";
const UNIVERSE_NOTE = "名单是这条线当天涨停的股票，由 agent 按涨停原因归的；改动都记在复盘栏的“agent 改了什么”里。";
const FOLLOWERS_FULL = `跟着走的已满 ${MAX_FOLLOWERS} 只。`;
const placedFull = (left, placed) => `已满 ${MAX_CORES + MAX_FOLLOWERS} 只，${placed ? "你或会话放的不挤掉，" : ""}今天有 ${left} 只涨停没放进去。`;
const COMPARED = ["id", "name", "description", "index", "cores", "followers", "universeNote", "sources"];

export const themeIdOf = (lineId) => `line-${lineId}`;

// Why a line gets a theme made: it is on the main tier today (the main line or
// a branch line); null for any other stage, and for none.
function createWhy(stage) {
  if (!stage?.leader) return null;
  const facts = `${stageDragonWords(stage.leader)}，涨停 ${stage.limitUps} 家`;
  if (stage.tier === "主线") return `这条线今天是主线（${facts}），还没有题材。`;
  if (stage.tier === "支线") return `这条线今天到了主线档，是支线（${facts}），还没有题材。`;
  return null;
}

const isHttps = (url) => {
  try { return new URL(url).protocol === "https:"; } catch { return false; }
};

const DEFAULT_ROLES = new Set([LEADER_ROLE, FOLLOWER_ROLE]);
// A dated fact the rules write for a new word's follower ("12-16 首板，开盘啦口径带
// JEPA，没核实", new-word-theme.mjs): the rules' own, like the two above.
export const NEW_WORD_ROLE_RE = /^\d{2}-\d{2} .*没核实$/;
const isRuleRole = (role) => DEFAULT_ROLES.has(role) || NEW_WORD_ROLE_RE.test(role);
const MAX_MEMBERS = MAX_CORES + MAX_FOLLOWERS;
// Later than any trading day: today's limit-ups are the most recent of all.
const TODAY = "9999-12-31";

// The stocks on a theme with a note of their own (not one of the rules' two):
// the owner's or a session's picks, or an identity the owner adopted.
const placedOf = (theme) => new Set([...(theme?.cores ?? []), ...(theme?.followers ?? [])]
  .filter((m) => typeof m.role === "string" && m.role !== "" && !isRuleRole(m.role))
  .map((m) => m.symbol));

// The members kept when there are more than a theme holds. The placed ones go
// last; before them the default member longest without a limit-up (never
// seen is longest), the one further down first on a tie. `lastUp(symbol)`:
// the last closed day it limited up, or null; `today`: the day's limit-ups.
// The rest keep their order.
function fit(members, current, lastUp, today) {
  const over = members.length - MAX_MEMBERS;
  if (over <= 0) return members;
  const placed = placedOf(current);
  const last = (symbol) => (today.has(symbol) ? TODAY : lastUp(symbol) ?? "");
  const going = members
    .map((m, i) => ({ symbol: m.symbol, i, placed: placed.has(m.symbol), last: last(m.symbol) }))
    .sort((a, b) => Number(a.placed) - Number(b.placed) || (a.last < b.last ? -1 : a.last > b.last ? 1 : 0) || b.i - a.i)
    .slice(0, over);
  const gone = new Set(going.map((x) => x.symbol));
  return members.filter((m) => !gone.has(m.symbol));
}

// Members in theme shape: first four leaders, then up to twenty followers.
// A stock that stays on the theme keeps a role that is not one of the rules'
// two (an identity the owner adopted); the rest take the role of their place.
function split(members, current = null) {
  const kept = new Map([...(current?.cores ?? []), ...(current?.followers ?? [])]
    .filter((m) => typeof m.role === "string" && !isRuleRole(m.role))
    .map((m) => [m.symbol, m.role]));
  const roleOf = (m, role) => kept.get(m.symbol) ?? role;
  return {
    cores: members.slice(0, MAX_CORES).map((m) => ({ symbol: m.symbol, name: m.name, role: roleOf(m, LEADER_ROLE) })),
    followers: members.slice(MAX_CORES, MAX_CORES + MAX_FOLLOWERS).map((m) => ({ symbol: m.symbol, name: m.name, role: roleOf(m, FOLLOWER_ROLE) })),
  };
}
const usable = (members) => members.filter((m) => isSectorStockSymbol(m.symbol));

/**
 * The theme a line gets: its limit-up stocks of the day in leader order, the
 * first four as leaders and the next twenty as followers. `poolSource` and the
 * line's remembered (https) links are the sources.
 */
export function themeForLine(line, group, { poolSource }) {
  return {
    id: themeIdOf(line.id),
    name: line.name,
    description: line.catalyst,
    index: null,
    ...split(usable(group.members)),
    universeNote: UNIVERSE_NOTE,
    sources: [poolSource, ...line.links.filter((l) => isHttps(l.url)).map((l) => ({ label: l.label, url: l.url }))],
  };
}

// Key-order-free structural form, so only values (and array order) matter.
function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canon(value[k])]));
  return value;
}
const pick = (theme) => canon(Object.fromEntries(COMPARED.map((k) => [k, theme[k] ?? null])));
const handEdited = (theme, last) => JSON.stringify(pick(theme)) !== JSON.stringify(pick(last));
const membersOf = (theme) => [...(theme.cores ?? []), ...(theme.followers ?? [])];

/** A theme's own words for the limit-up reasons (reasonWords), trimmed, each once. */
export const wordsOf = (theme) => [...new Set((Array.isArray(theme?.reasonWords) ? theme.reasonWords : [])
  .filter((w) => typeof w === "string").map((w) => w.trim()).filter(Boolean))];

// The line's group of the day with the limit-ups its agent theme's words found
// added (each stock once, in leader order); null when there is neither.
function withWords(group, found, line) {
  if (!found.length) return group ?? null;
  const members = [...(group?.members ?? [])];
  for (const stock of found) if (!members.some((m) => m.symbol === stock.symbol)) members.push(stock);
  members.sort(leaderOrder);
  return { key: `line:${line.id}`, lineId: line.id, name: line.name, tag: null, candidate: false, ...group, members, limitUpCount: members.length, leader: members[0] };
}

/**
 * Plan what the theme list should do for today's groups.
 * `lastUp(symbol)`: the last closed day the stock limited up, or null (who an
 * agent theme lets go first when it is full). `reordered`: the agent themes
 * already reordered by order alone on the day looked at (once a day is all).
 * An agent theme with words of its own (reasonWords: a theme a session made
 * and the owner handed over, its line maybe without a tag yet) also counts the
 * limit-ups whose reason holds one of them: `byWords(words)` gives those of
 * the day, `quiet(lineId, words)` counts its quiet days by them too. The
 * owner's themes go by the lines' tags only. A theme follows its line's
 * limit-ups on a day the line is over the naming bar (line-groups.mjs),
 * whatever its stage; a line gets a theme made only on a day it is on the
 * main tier (`stageOf(lineId)`: the line's stage of the day, line-stages.mjs,
 * the main line or a branch line), and the why says which. `young`: the
 * themes a new word after the close was made into whose line has not been
 * over the naming bar yet (stage 3 of the new words): below the bar they only
 * gather the line's limit-ups of the day at the end of their followers, like
 * an owner's theme. `held`: lines whose new word's theme is still to be made
 * by the lines service (with its note and origin): the rules make no regular
 * theme for them meanwhile.
 * @param {{ state: object, groups: object[], themes: object[], quiet: (lineId: string, words?: string[]) => number, poolSource: object,
 *   lastUp?: (symbol: string) => string|null, reordered?: Set<string>, byWords?: (words: string[]) => object[],
 *   stageOf?: (lineId: string) => object|null, young?: Set<string>, held?: Set<string> }} input
 * @returns {object[]} actions, in theme order, creates last
 */
export function planThemeSync({ state, groups, themes, quiet, poolSource, lastUp = () => null, reordered = new Set(), byWords = () => [], stageOf = () => null, young = new Set(), held = new Set() }) {
  const actions = [];
  const byLine = new Map(groups.filter((g) => g.lineId).map((g) => [g.lineId, g]));
  const haveTheme = new Set();
  const push = (kind, theme, lineId, after, why) => actions.push({ kind, themeId: theme.id, lineId, before: theme, after, why });
  // Today's limit-ups of the line not on the theme yet, at the end of its followers.
  const appendTo = (theme, line, group, others) => {
    const have = new Set(membersOf(theme).map((m) => m.symbol));
    const fresh = usable(group.members).filter((m) => !have.has(m.symbol));
    if (fresh.length === 0) return;
    const room = MAX_FOLLOWERS - theme.followers.length;
    if (room <= 0) { push("noRoom", theme, line.id, null, FOLLOWERS_FULL); return; }
    const added = fresh.slice(0, room).map((m) => ({ symbol: m.symbol, name: m.name, role: FOLLOWER_ROLE }));
    const next = { ...theme, followers: [...theme.followers, ...added] };
    const reason = noRoomReason(others, next);
    if (reason !== null) push("noRoom", theme, line.id, null, reason);
    else push("append", theme, line.id, next, "今天这条线涨停的股票，追加到跟着走的后面。");
  };

  for (const theme of themes) {
    const link = state.themes.get(theme.id);
    if (!link) continue;
    const line = lineOf(state, link.lineId);
    if (!line) continue;
    haveTheme.add(line.id);
    const agent = link.owner === "agent";
    if (agent && state.last.get(theme.id) && handEdited(theme, state.last.get(theme.id))) {
      push("handEdited", theme, line.id, null, "这个题材被你手工改过，agent 不再动它。");
      continue;
    }
    if (state.lines.get(link.lineId)?.mergedInto != null) {
      if (agent) push("retire", theme, line.id, null, `这条线并进了“${line.name}”。`);
      else push("relink", theme, line.id, null, `这条线并进了“${line.name}”，题材改挂到它上面。`);
      continue;
    }
    const words = agent ? wordsOf(theme) : [];
    const group = withWords(byLine.get(line.id), words.length ? byWords(words) : [], line);
    const others = themes.filter((t) => t.id !== theme.id);
    if (agent && quiet(line.id, words) >= QUIET_DAYS && !(group && group.limitUpCount > 0)) {
      push("retire", theme, line.id, null, `这条线连续 ${QUIET_DAYS} 个交易日没有涨停。`);
      continue;
    }
    if (!group) continue;
    if (!meetsNamingBar(group)) {
      if (agent && young.has(theme.id)) appendTo(theme, line, group, others);
      continue;
    }
    if (agent) {
      const today = usable(group.members).map((m) => ({ symbol: m.symbol, name: m.name }));
      const seen = new Set(today.map((m) => m.symbol));
      const kept = membersOf(theme).filter((m) => !seen.has(m.symbol)).map((m) => ({ symbol: m.symbol, name: m.name }));
      let current = theme;
      const next = { ...theme, ...split(fit([...today, ...kept], theme, lastUp, seen), theme) };
      const had = new Set(membersOf(theme).map((m) => m.symbol));
      const has = membersOf(next).map((m) => m.symbol);
      const moved = has.length !== had.size || has.some((symbol) => !had.has(symbol));
      // The same stocks: only when the first leader is not among today's
      // highest boards (as high as the highest is enough: an earlier seal
      // alone puts nobody first), once a day.
      const top = today[0];
      const boards = new Map(usable(group.members).map((m) => [m.symbol, Number.isFinite(m.streak) ? m.streak : 0]));
      const highest = Math.max(0, ...boards.values());
      const reorder = !moved && top && (boards.get(theme.cores?.[0]?.symbol) ?? 0) < highest && !reordered.has(theme.id);
      if (moved || reorder) {
        const reason = noRoomReason(others, next);
        if (reason !== null) push("noRoom", theme, line.id, null, reason);
        else {
          push("members", theme, line.id, next, moved ? "按今天这条线涨停的股票，领涨的排前面。" : `今天这条线身位最高的${top.name}不在第一位，只调先后（一天一次）。`);
          current = next;
        }
      }
      // Today's limit-ups that stayed out (so that no placed stock was let go, or more than the theme holds).
      const left = today.filter((m) => !has.includes(m.symbol)).length;
      if (left > 0) push("noRoom", theme, line.id, null, placedFull(left, placedOf(theme).size > 0));
      if (line.name !== current.name) {
        actions.push({ kind: "rename", themeId: theme.id, lineId: line.id, before: current, after: { ...current, name: line.name }, why: `线改名叫“${line.name}”。` });
      }
    } else appendTo(theme, line, group, others);
  }

  // Lines with an owner's theme the owner took off the list: nothing is made for them again.
  const listed = new Set(themes.map((t) => t.id));
  const ownerDeleted = new Set();
  for (const [themeId, link] of state.themes) {
    if (link.owner !== "owner" || listed.has(themeId)) continue;
    const line = lineOf(state, link.lineId);
    if (line) ownerDeleted.add(line.id);
  }

  const created = [];
  for (const group of groups) {
    if (!group.lineId || group.candidate) continue;
    const line = state.lines.get(group.lineId);
    if (!line || line.mergedInto !== null) continue;
    const why = createWhy(stageOf(line.id));
    if (why === null) continue;
    if (held.has(line.id) || haveTheme.has(line.id) || ownerDeleted.has(line.id) || themes.some((t) => t.id === themeIdOf(line.id))) continue;
    const after = themeForLine(line, group, { poolSource });
    if (after.cores.length === 0) continue;
    const reason = noRoomReason([...themes, ...created], after);
    if (reason !== null) {
      actions.push({ kind: "noRoom", themeId: after.id, lineId: line.id, before: null, after: null, why: reason });
      continue;
    }
    created.push(after);
    actions.push({ kind: "create", themeId: after.id, lineId: line.id, before: null, after, why });
  }
  return actions;
}
