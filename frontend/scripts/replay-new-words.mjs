// Replays the new-word rule (new-words.mjs, v1) on kept files: the 开盘啦口径
// answers kept one file a day (kpl-YYYY-MM-DD.json, { code, data }, as
// zzshare answered them) and the workbench's Tonghuashun day book
// (role-days.json). Prints, for each day with 20 trading days of history,
// what the rule reports. Reads files only; no network, no model.
//
//   node scripts/replay-new-words.mjs <开盘啦原文目录> <role-days.json> [--ths-only]
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { kplDayOf } from "../kpl-reasons.mjs";
import { newWordsFor } from "../new-words.mjs";
import { previousTradingDates } from "../market-calendar.mjs";

// The words reported on the two trading days before are handed on as "earlier".
const EARLIER_DAYS = 2;

/** Each of `dates` (in order) through the rule; Map date -> result. */
export function replayNewWords({ dates, kplOf, thsOf, thsOnly = false }) {
  const out = new Map();
  for (const date of [...dates].sort()) {
    const earlier = previousTradingDates(date, EARLIER_DAYS).flatMap((day) =>
      (out.get(day)?.words ?? []).map((entry) => ({ date: day, word: entry.word, merged: entry.merged })));
    out.set(date, newWordsFor({ date, kplOf, thsOf, earlier, useKpl: !thsOnly }));
  }
  return out;
}

function main([dir, roleDaysPath, ...flags]) {
  if (!dir || !roleDaysPath) {
    console.error("用法：node scripts/replay-new-words.mjs <开盘啦原文目录> <role-days.json> [--ths-only]");
    process.exit(2);
  }
  const thsOnly = flags.includes("--ths-only");
  const role = JSON.parse(readFileSync(roleDaysPath, "utf8")).days ?? {};
  const kplDates = readdirSync(dir).map((name) => /^kpl-(\d{4}-\d{2}-\d{2})\.json$/.exec(name)?.[1]).filter(Boolean).sort();
  const kplCache = new Map();
  const kplOf = (date) => {
    if (!kplCache.has(date))
      kplCache.set(date, kplDates.includes(date) ? kplDayOf(JSON.parse(readFileSync(join(dir, `kpl-${date}.json`), "utf8")).data, date) : null);
    return kplCache.get(date);
  };
  const thsOf = (date) => role[date] ?? null;
  const all = [...new Set([...(thsOnly ? [] : kplDates), ...Object.keys(role)])].sort();
  const results = replayNewWords({ dates: all, kplOf, thsOf, thsOnly });
  for (const [date, result] of results) {
    const { kpl, ths } = result.sources;
    const usable = (thsOnly || kpl.used) && ths.used;
    if (!usable) continue;
    const words = result.words.map((entry) => `${entry.word}${entry.merged.length ? `（并 ${entry.merged.join("、")}）` : ""}${entry.regular ? "[常规]" : ""} ${entry.holders.length} 家：` +
      entry.holders.map((h) => `${h.name}[${h.from.join("/")}]`).join("、")).join("；");
    const earlier = result.earlier.map((item) => `${item.word} 开盘啦 ${item.kpl}、同花顺 ${item.ths}`).join("；");
    console.log(`${date} 报出 ${result.words.length}：${words || "无"}${earlier ? ` ｜ 前几天报过：${earlier}` : ""}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
