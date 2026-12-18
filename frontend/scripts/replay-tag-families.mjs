// Replays the tag families (line-groups.mjs: unbound tags whose first four
// Han characters agree go to the namer as one group) and the neighbours and
// others the namer sees (line-neighbors.mjs) over the kept day records. Each
// trading day is read with the lines ledger as it stood at 09:00 Beijing that
// day (the records before it), and its pool as the close round would hand
// it. Reads files only: no network, no model, writes nothing (the report goes
// to standard output).
//
//   node scripts/replay-tag-families.mjs --days <role-days.json> --ledger <lines.jsonl>
//     [--themes <themes.json>] [--from 2026-10-26] [--to 2026-12-18] [--before <an older frontend directory>] [--as-of day|now]
//
// `--before`: a copy of frontend/ from before this change (e.g. `git archive
// 211ee09 frontend`); its line-groups.mjs and line-stages.mjs are imported
// and the lines' counts and stages are checked to be the same as this one's.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { foldLedger } from "../line-ledger.mjs";
import { groupByLines, meetsNamingBar, lineCounts } from "../line-groups.mjs";
import { pickRound, unboundTagsOf, tagsOfGroup } from "../line-neighbors.mjs";
import { buildNamingEvidence, validateNaming, decisionsOf, MAX_CANDIDATES } from "../line-naming.mjs";
import { lineBelongsOf, lineStages } from "../line-stages.mjs";
import { runsOf } from "../line-score.mjs";
import { reasonTags } from "../ths-pool-provider.mjs";

const CLOSE_MIN = 3;
const closeBar = (g) => g.limitUpCount >= CLOSE_MIN || (Array.isArray(g.nearLine) && g.nearLine.length > 0 && g.limitUpCount >= 1);
const oldCloseBar = (g) => g.limitUpCount >= CLOSE_MIN;
/** The stand-in news a stub answer cites (a new line needs one). */
export const STUB_NEWS = Object.freeze({ time: "", source: "回放", title: "回放用的桩消息", summary: "", url: null });

/** The ledger as it stood at 09:00 Beijing on `date`: the records before it (`asOf` "now": the whole ledger as it is now). */
export function stateAsOf(ledger, date, asOf = "day") {
  if (asOf === "now") return foldLedger(ledger);
  const cut = `${date}T01:00:00.000Z`;
  return foldLedger(ledger.filter((r) => typeof r?.at === "string" && r.at < cut));
}

/** A kept day as the close round's pool: its stocks with their streaks and reasons. */
export function poolOf(records, date) {
  const run = runsOf(records);
  return Object.entries(records.get(date)?.up ?? {}).map(([symbol, entry]) => ({
    symbol, name: entry?.n ?? symbol, streak: run(date, symbol) ?? 1, firstSealTime: entry?.f ?? null, reasons: reasonTags(entry?.r),
  }));
}

const reasonsIn = (pool) => {
  const map = new Map(pool.map((stock) => [stock.symbol, stock.reasons]));
  return (symbol) => map.get(symbol) ?? [];
};
const evidenceOf = (date, candidates, state, others = []) =>
  buildNamingEvidence({ date, at: `${date}T07:30:00.000Z`, candidates, state, others, news: [{ ...STUB_NEWS, time: `${date} 15:00` }] });
// The namer's order (line-model.mjs): the stocks reached, the limit-ups, the leader's boards; it shows the first MAX_CANDIDATES.
const reachOf = (g) => (Number.isFinite(g.reach) ? g.reach : g.limitUpCount);
const namerOrder = (a, b) => (a.early === true) - (b.early === true) || reachOf(b) - reachOf(a) || b.limitUpCount - a.limitUpCount || (b.leader?.streak ?? 0) - (a.leader?.streak ?? 0);
const shownOf = (list) => [...list].sort(namerOrder).slice(0, MAX_CANDIDATES);
const size = (evidence) => [...JSON.stringify(evidence)].length;
const bytes = (evidence) => Buffer.byteLength(JSON.stringify(evidence));

/**
 * One day: the families the rule finds over a bar none of their tags is over
 * alone, the candidates near a line, the close round's evidence without and
 * with this change (characters), the candidates handed early, and whether
 * the lines' groups and counts are the same with families on and off.
 */
export function replayDay({ records, ledger, date, asOf = "day" }) {
  const state = stateAsOf(ledger, date, asOf);
  const pool = poolOf(records, date);
  const reasonsOf = reasonsIn(pool);
  const { basis, groups } = groupByLines(pool, reasonsOf, state);
  const flat = groupByLines(pool, reasonsOf, state, { families: false });
  const aloneOf = new Map(flat.groups.filter((g) => g.candidate).map((g) => [g.tag, g]));
  const found = groups.filter((g) => g.key.startsWith("fam:")).map((g) => {
    const alone = g.tags.map((tag) => aloneOf.get(tag)).filter(Boolean);
    return {
      tags: g.tags, limitUps: g.limitUpCount, leader: g.leader?.name ?? null,
      close: g.limitUpCount >= CLOSE_MIN && !alone.some((x) => x.limitUpCount >= CLOSE_MIN),
      intraday: meetsNamingBar(g) && !alone.some((x) => meetsNamingBar(x)),
    };
  });
  const near = groups.filter((g) => g.candidate && Array.isArray(g.nearLine)).map((g) => ({ tags: tagsOfGroup(g), limitUps: g.limitUpCount, lines: g.nearLine.map((l) => l.name) }));
  const unbound = unboundTagsOf(pool, reasonsOf, state);
  const before = basis === "reason" ? flat.groups.filter((g) => g.candidate && oldCloseBar(g)) : [];
  const after = basis === "reason" ? pickRound({ groups, unbound, enough: closeBar, wide: true }) : { candidates: [], others: [] };
  const stageOne = basis === "reason" ? pickRound({ groups, unbound, enough: closeBar, wide: false }).candidates : [];
  const oldEvidence = before.length ? evidenceOf(date, before, state) : null;
  const newEvidence = after.candidates.length ? evidenceOf(date, after.candidates, state, after.others) : null;
  const oldSize = oldEvidence ? size(oldEvidence) : 0;
  const newSize = newEvidence ? size(newEvidence) : 0;
  // A candidate the model saw before this change (among the first eight) that it does not see now, neither as a candidate nor as a neighbour.
  const seenNow = new Set(shownOf(after.candidates).flatMap((g) => [...tagsOfGroup(g), ...(g.neighbors ?? []).map((n) => n.tag)]));
  const pushedOut = shownOf(before).map((g) => g.tag).filter((tag) => !seenNow.has(tag));
  const same = JSON.stringify(groups.filter((g) => !g.candidate)) === JSON.stringify(flat.groups.filter((g) => !g.candidate));
  return {
    date, total: pool.length, basis, found, near,
    handed: { before: before.map((g) => g.tag), stageOne: stageOne.map((g) => g.tag), after: after.candidates.map((g) => g.tag) },
    early: after.candidates.filter((g) => !closeBar(g)).map((g) => ({ tag: g.tag, own: g.limitUpCount, reach: g.reach, neighbors: g.neighbors.map((n) => n.tag) })),
    pushedOut,
    evidence: { before: oldSize, after: newSize, others: after.others.length, bytesBefore: oldEvidence ? bytes(oldEvidence) : 0, bytesAfter: newEvidence ? bytes(newEvidence) : 0 },
    same,
  };
}

/** The days from..to of the kept records that have reasons. */
export function daysOf(records, from, to) {
  return [...records.keys()].sort().filter((d) => (!from || d >= from) && (!to || d <= to) && records.get(d)?.reasons === true);
}

/**
 * The lines' counts (every day, with the ledger of that day and the ledger
 * as it is now) and stages (the ledger as it is now) by this code and by
 * `older` ({ groups, stages }: the modules of a copy from before): the dates
 * where any differs.
 */
export function compareWith(older, { records, ledger, themes = [], dates }) {
  const now = foldLedger(ledger);
  const differs = [];
  for (const date of dates) {
    for (const state of [stateAsOf(ledger, date), now]) {
      const a = JSON.stringify([...lineCounts(records.get(date).up, state)]);
      const b = JSON.stringify([...older.groups.lineCounts(records.get(date).up, state)]);
      if (a !== b) differs.push(`${date} lineCounts`);
    }
  }
  const stagesBy = (mod) => {
    const out = mod.lineStages({ records, lines: mod.lineBelongsOf(now, themes) });
    return JSON.stringify([...out].map(([d, m]) => [d, [...m]]));
  };
  if (stagesBy({ lineStages, lineBelongsOf }) !== stagesBy(older.stages)) differs.push("lineStages");
  return differs;
}

// A stub answer: `tagsOf(candidate)` for the candidate it binds as a new line, generic for the rest.
function stubAnswer(evidence, pick, tags) {
  return {
    candidates: evidence.candidates.map((c) => (c === pick
      ? { id: c.id, decision: "new", name: c.tag.slice(0, 12), catalyst: "回放", events: [], tags, why: "回放桩答案", evidence: [evidence.news[0].id] }
      : { id: c.id, decision: "generic", events: [], tags: [], why: "回放桩答案", evidence: [] })),
    merges: [], renames: [],
  };
}

/** A case: the close round of `date`, the candidate holding `tag`, a stub answer binding `bind`. */
export function stubCase({ records, ledger, date, tag, bind }) {
  const state = stateAsOf(ledger, date);
  const pool = poolOf(records, date);
  const reasonsOf = reasonsIn(pool);
  const { groups } = groupByLines(pool, reasonsOf, state);
  const { candidates, others } = pickRound({ groups, unbound: unboundTagsOf(pool, reasonsOf, state), enough: closeBar, wide: true });
  const evidence = evidenceOf(date, candidates, state, others);
  const pick = evidence.candidates.find((c) => c.tag === tag || (c.tags ?? []).includes(tag));
  if (!pick) return { date, found: false };
  let binds = null;
  let refused = null;
  try {
    const output = validateNaming(stubAnswer(evidence, pick, bind), evidence);
    binds = decisionsOf(output, evidence, { newId: () => "replay" }).filter((d) => d.kind === "tag.bind").map((d) => d.tag);
  } catch (error) {
    refused = `${error.category}: ${error.message}`;
  }
  return {
    date, found: true, tag: pick.tag, tags: pick.tags ?? [pick.tag], limitUps: pick.limitUpCount,
    neighbors: (pick.neighbors ?? []).map((n) => ({ tag: n.tag, names: n.members.map((m) => m.name) })),
    others: (evidence.others ?? []).filter((o) => bind.includes(o.tag)),
    binds, refused,
  };
}

const list = (xs) => (xs.length ? xs.join("、") : "—");

/** The report in plain words. */
export function formatReport({ rows, cases, differs, sources, asOf = "day" }) {
  const out = [
    "标签一族（前 4 个字相同的没归线标签合成一组）和相近、其余标签的回放（只读，不联网，不调模型）",
    `读的文件：${sources.join("，")}`,
    `${asOf === "now" ? "每天都用现在的账本（之后才归的标签也算已归）" : "每天用当天 09:00（北京）以前的账本记录"}；池子是逐日记录里那天收盘的同花顺涨停池（板数按逐日记录接上）。收盘这一轮：满 3 家，或开头 4 个字对得上已有线标签的 1 家。`,
    "",
  ];
  const foundRows = rows.flatMap((r) => r.found.filter((f) => f.close || f.intraday).map((f) => ({ date: r.date, ...f })));
  out.push(`规则合并多认出的组（合并后够门槛、组里没有一个标签自己够）：${foundRows.length} 个`);
  for (const f of foundRows) out.push(`  ${f.date} ${f.tags.join(" + ")}：${f.limitUps} 家，领涨 ${f.leader}（${[f.close ? "收盘够 3 家" : "", f.intraday ? "盘中够起名门槛" : ""].filter(Boolean).join("，")}）`);
  const allFamilies = rows.flatMap((r) => r.found.map((f) => ({ date: r.date, ...f })));
  out.push(`合成的组一共（不管够不够门槛）：${allFamilies.length} 个；不同的组：${list([...new Set(allFamilies.map((f) => f.tags.join("+")))])}`);
  const near = rows.flatMap((r) => r.near.map((n) => ({ date: r.date, ...n })));
  out.push(`对得上已有线的候选（收盘 1 家就交）：${near.length} 个`);
  for (const n of near) out.push(`  ${n.date} ${n.tags.join(" + ")}：${n.limitUps} 家，对着 ${n.lines.join("、")}`);
  out.push("");
  const sized = rows.filter((r) => r.evidence.before || r.evidence.after);
  const deltas = sized.map((r) => r.evidence.after - r.evidence.before);
  const avg = deltas.length ? Math.round(deltas.reduce((a, b) => a + b, 0) / deltas.length) : 0;
  const maxRow = sized.reduce((m, r) => (!m || r.evidence.after > m.evidence.after ? r : m), null);
  const maxDelta = sized.reduce((m, r) => (!m || r.evidence.after - r.evidence.before > m.evidence.after - m.evidence.before ? r : m), null);
  const maxBytes = sized.reduce((m, r) => Math.max(m, r.evidence.bytesAfter), 0);
  out.push(`收盘那一轮的证据（字数，不含消息和已有线的名单股票，按前 8 个候选）：有候选的 ${sized.length} 天，平均多 ${avg} 字；多得最多的一天 ${maxDelta ? `${maxDelta.date} 多 ${maxDelta.evidence.after - maxDelta.evidence.before} 字` : "—"}；最长的一轮 ${maxRow ? `${maxRow.date} ${maxRow.evidence.after} 字（改之前 ${maxRow.evidence.before} 字）` : "—"}；最大 ${maxBytes} 字节`);
  for (const r of sized) out.push(`  ${r.date} 改之前 ${r.evidence.before} 字 → 改之后 ${r.evidence.after} 字（${r.evidence.after - r.evidence.before >= 0 ? "+" : ""}${r.evidence.after - r.evidence.before}；其余标签 ${r.evidence.others} 个）`);
  out.push("");
  const early = rows.filter((r) => r.early.length);
  out.push(`提前交（自己不够、加上相近标签够，自己至少 2 家）：一共 ${early.reduce((n, r) => n + r.early.length, 0)} 个，${early.length} 天`);
  for (const r of early) out.push(`  ${r.date}：${r.early.map((e) => `${e.tag}（自己 ${e.own} 家，连相近 ${e.reach} 家：${list(e.neighbors)}）`).join("；")}`);
  out.push("");
  const pushed = rows.filter((r) => r.pushedOut.length);
  out.push(`改之前模型能看到（前 ${MAX_CANDIDATES} 个）、改之后被挤出前 ${MAX_CANDIDATES} 个也不在相近标签里的候选：${pushed.reduce((n, r) => n + r.pushedOut.length, 0)} 个，${pushed.length} 天`);
  for (const r of pushed) out.push(`  ${r.date}：${r.pushedOut.join("、")}`);
  out.push("");
  out.push("每天交给模型的候选（改之前 → 改之后；每轮只给模型看前 8 个）：");
  for (const r of rows) out.push(`  ${r.date}（涨停 ${r.total} 家）：${list(r.handed.before)} → ${list(r.handed.after)}`);
  out.push("");
  const notSame = rows.filter((r) => !r.same).map((r) => r.date);
  out.push(`线的分组（非候选）在合并开、关两边一样：${notSame.length ? `不一样的日子 ${notSame.join("、")}` : "每天都一样"}`);
  if (differs) out.push(`和改之前的代码比，lineCounts（当天的账本和现在的账本）、lineStages（现在的账本和名单）：${differs.length ? `不一样：${differs.join("、")}` : "一模一样"}`);
  out.push("");
  for (const c of cases) {
    out.push(`案例 ${c.date}：${c.found ? `${c.tags.join(" + ")} ${c.limitUps} 家；相近标签 ${list(c.neighbors.map((n) => `${n.tag}（${n.names.join("、")}）`))}；其余标签里 ${list(c.others.map((o) => `${o.tag}（${o.names.join("、")}）`))}；桩答案${c.binds ? `过了校验，写出 ${c.binds.length} 条 tag.bind：${c.binds.join("、")}` : `没过：${c.refused}`}` : "没有找到这个候选"}`);
  }
  return out.join("\n");
}

function readLedger(path) {
  const records = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* a damaged line is skipped, as the service does */ }
  }
  return records;
}

async function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
  if (!args.days || !args.ledger) {
    console.error("用法：node scripts/replay-tag-families.mjs --days <role-days.json> --ledger <lines.jsonl> [--themes <themes.json>] [--from 2026-10-26] [--to 2026-12-18] [--before <old frontend dir>]");
    process.exitCode = 2;
    return;
  }
  const book = JSON.parse(readFileSync(args.days, "utf8"));
  const records = new Map(Object.entries(book?.days ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  const ledger = readLedger(args.ledger);
  const themes = args.themes ? JSON.parse(readFileSync(args.themes, "utf8"))?.themes ?? [] : [];
  const dates = daysOf(records, args.from ?? "2026-10-26", args.to ?? "2026-12-18");
  const asOf = args["as-of"] === "now" ? "now" : "day";
  const rows = dates.map((date) => replayDay({ records, ledger, date, asOf }));
  const cases = [
    stubCase({ records, ledger, date: "2026-12-18", tag: "海南自贸港", bind: ["海南自贸港", "海南自贸区", "海南国资"] }),
    stubCase({ records, ledger, date: "2026-12-17", tag: "端侧AI", bind: ["端侧AI", "AI眼镜", "智能音箱", "消费电子"] }),
  ];
  let differs = null;
  if (args.before) {
    const dir = resolve(args.before);
    const older = {
      groups: await import(pathToFileURL(join(dir, "line-groups.mjs")).href),
      stages: await import(pathToFileURL(join(dir, "line-stages.mjs")).href),
    };
    differs = compareWith(older, { records, ledger, themes, dates });
  }
  console.log(formatReport({ rows, cases, differs, asOf, sources: [args.days, args.ledger, args.themes, args.before].filter(Boolean) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
