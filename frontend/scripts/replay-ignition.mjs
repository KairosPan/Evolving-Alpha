// Replays a line's candidate ignition days off the kept per-day records: counts
// how many limit-ups the line had each day and which days are candidates. Reads
// the role-days file only; no network, writes nothing.
//
//   node scripts/replay-ignition.mjs --days <role-days.json> --words 量子,抗量子密码 [--from 2026-11-20]
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { belongsTo, countsOf, roundStart } from "../line-days.mjs";
import { ignitionCandidates } from "../line-ignition.mjs";

/** Counts the line day by day off the records, then the candidate days of its round. */
export function replay({ records, dates, words, tagKeys }) {
  const belongs = belongsTo({ tagKeys, words });
  const counts = countsOf({ dates, records, belongs });
  return { counts, candidates: ignitionCandidates(counts), roundStart: roundStart(counts) };
}

function parseArgs(argv) {
  const args = { days: null, words: [], from: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--days") args.days = argv[++i] ?? null;
    else if (argv[i] === "--words") args.words = (argv[++i] ?? "").split(",").map((w) => w.trim()).filter(Boolean);
    else if (argv[i] === "--from") args.from = argv[++i] ?? null;
  }
  return args;
}

function readDays(path) {
  const file = JSON.parse(readFileSync(path, "utf8"));
  if (!file || typeof file !== "object" || !file.days || typeof file.days !== "object") throw new Error("不是逐日记录文件");
  return file.days;
}

const fmt = (n) => (n === null || n === undefined ? "没记" : `${n}`);

function main(argv) {
  const args = parseArgs(argv);
  if (!args.days || args.words.length === 0) {
    console.error("用法：node scripts/replay-ignition.mjs --days <role-days.json> --words 量子,抗量子密码 [--from 2026-11-20]");
    process.exitCode = 2;
    return;
  }
  let days;
  try {
    days = readDays(args.days);
  } catch (error) {
    console.error(`读不了 ${args.days}（${error?.message ?? error}）`);
    process.exitCode = 1;
    return;
  }
  const dates = Object.keys(days).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && (!args.from || d >= args.from)).sort();
  const records = new Map(dates.map((d) => [d, days[d]]));
  const { counts, candidates, roundStart: start } = replay({ records, dates, words: args.words });
  console.log(`线：${args.words.join("、")}；记录 ${dates.length} 天`);
  for (const c of counts) {
    if (!c.read) {
      console.log(`${c.date}  没读到`);
      continue;
    }
    console.log(`${c.date}  这条线涨停 ${c.lineUp} 家，首板 ${fmt(c.firstBoards)} 家，全场涨停 ${fmt(c.marketUp)} 家`);
  }
  console.log(start ? `这一轮从 ${start} 起` : "这一轮还没开始");
  if (candidates.length === 0) console.log("候选日：没有");
  else console.log(`候选日：${candidates.map((c) => `${c.date}（${c.why === "first" ? "第一次满 3 家" : "一下翻倍"}）`).join("、")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
