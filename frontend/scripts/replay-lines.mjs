// Replays kept Tonghuashun limit-up pools through the rules half of the lines:
// group each day by its stocks' reasons against a ledger (empty unless one is
// given) and print what the review would show. Reads files only; no network.
//
//   node scripts/replay-lines.mjs <同花顺涨停池原始返回.json>... [--ledger <lines.jsonl>]
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseThsLimitUpPool } from "../ths-pool-provider.mjs";
import { groupByLines, meetsNamingBar } from "../line-groups.mjs";
import { foldLedger, tagKey } from "../line-ledger.mjs";

const TOP_TAGS = 12;

function groupDay(payload, state) {
  const { total, stocks } = parseThsLimitUpPool(payload);
  const counts = new Map();
  for (const stock of stocks) {
    const seen = new Set();
    for (const tag of stock.reasons) {
      const key = tagKey(tag);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key) ?? { tag, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
  }
  const topTags = [...counts.values()]
    .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
    .map(({ tag, count }) => [tag, count]);
  const bySymbol = new Map(stocks.map((s) => [s.symbol, s.reasons]));
  const { basis, groups } = groupByLines(stocks, (symbol) => bySymbol.get(symbol) ?? [], state);
  return { basis, total, topTags, groups };
}

/**
 * One kept day: the basis the pool was grouped on, how many stocks the source
 * said it had, its tags by how many stocks carry them, and its groups,
 * strongest first.
 */
export function replayDay(payload, state) {
  const { basis, total, topTags, groups } = groupDay(payload, state);
  return {
    basis, total, topTags,
    groups: groups.map((g) => ({ name: g.name, candidate: g.candidate, nameable: meetsNamingBar(g), limitUpCount: g.limitUpCount, leader: g.leader?.name ?? g.leader?.symbol ?? "" })),
  };
}

function readLedger(path) {
  const records = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* a damaged line is skipped, as the service does */ }
  }
  return records;
}

function printDay(path, state) {
  const payload = JSON.parse(readFileSync(path, "utf8"));
  const date = typeof payload?.data?.date === "string" ? payload.data.date : "?";
  const { basis, total, topTags, groups } = groupDay(payload, state);
  console.log(`== ${basename(path)}（${date}）`);
  console.log(`按${basis === "reason" ? "涨停原因" : "行业"}分，涨停 ${total} 家，${groups.length} 组`);
  console.log(`标签最多的：${topTags.slice(0, TOP_TAGS).map(([t, n]) => `${t} ${n}`).join("、") || "无"}`);
  for (const g of groups) {
    if (g.limitUpCount < 2 && !meetsNamingBar(g)) continue;
    const kind = g.candidate ? "候选" : basis === "reason" ? "线" : "行业";
    const bar = meetsNamingBar(g) ? "，够起名的门槛" : "";
    const members = g.members.map((m) => `${m.name ?? m.symbol}${m.streak > 1 ? `(${m.streak}板)` : ""}`).join("、");
    console.log(`  [${kind}] ${g.name}：${g.limitUpCount} 家${bar}；${members}`);
  }
  const singles = groups.filter((g) => g.limitUpCount < 2 && !meetsNamingBar(g)).length;
  if (singles) console.log(`  （另有 ${singles} 组只有 1 家，没列）`);
  console.log("");
}

function main(argv) {
  const files = [];
  let ledger = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--ledger") ledger = argv[++i];
    else files.push(argv[i]);
  }
  if (!files.length || ledger === undefined) {
    console.error("用法：node scripts/replay-lines.mjs <同花顺涨停池原始返回.json>... [--ledger <lines.jsonl>]");
    process.exitCode = 2;
    return;
  }
  const state = foldLedger(ledger ? readLedger(ledger) : []);
  for (const file of files) {
    try {
      printDay(file, state);
    } catch (error) {
      console.log(`== ${basename(file)}：读不了（${error?.message ?? error}）\n`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
