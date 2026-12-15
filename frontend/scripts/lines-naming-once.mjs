// One naming round by the real model, by hand, on kept files: start a ledger
// from a theme list, group a kept Tonghuashun pool, build the evidence the
// namer would, ask the model once, and print the evidence size, what the model
// answered and the decisions that would land (applied to the scratch ledger).
// Everything it writes goes into a temporary directory it makes; nothing else
// is written. Without --yes it only says that it would call the model.
//
//   node scripts/lines-naming-once.mjs --pool <原始返回.json> --themes <themes.json> --news <news.json> \
//     --date 2026-12-14 --before 2026-12-14T03:44:00Z [--kind intraday|close] --yes
// --dry builds the evidence, writes it into the temporary directory and stops
// before the model (it needs no --yes).
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAnalysisConfiguration } from "../analysis-config.mjs";
import { runHarnessLines } from "../harness/runner.mjs";
import { groupByLines, isMainGroup } from "../line-groups.mjs";
import { lineOf } from "../line-ledger.mjs";
import { buildNamingEvidence, decisionsOf } from "../line-naming.mjs";
import { createLineService } from "../line-service.mjs";
import { parseThsLimitUpPool } from "../ths-pool-provider.mjs";
import { createThemesService } from "../themes-service.mjs";
import { createStore } from "../workbench-store.mjs";

const USAGE = "用法：node scripts/lines-naming-once.mjs --pool <原始返回.json> --themes <themes.json> --news <news.json> --date YYYY-MM-DD --before <ISO 时间> [--kind intraday|close] (--yes | --dry)";
const CLOSE_MIN_LIMIT_UPS = 3;
const shortLineId = () => randomUUID().replaceAll("-", "").slice(0, 12);
const strength = (a, b) => b.limitUpCount - a.limitUpCount || (b.leader?.streak ?? 0) - (a.leader?.streak ?? 0);

function parseArgs(argv) {
  const args = { yes: false, dry: false, kind: "intraday" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--yes") args.yes = true;
    else if (flag === "--dry") args.dry = true;
    else if (["--pool", "--themes", "--news", "--date", "--before", "--kind"].includes(flag)) args[flag.slice(2)] = argv[++i];
    else throw new RangeError(`不认识的参数：${flag}`);
  }
  for (const need of ["pool", "themes", "news", "date", "before"]) if (!args[need]) throw new RangeError(`缺 --${need}`);
  if (!Number.isFinite(Date.parse(args.before))) throw new RangeError("--before 要是一个时间。");
  if (args.kind !== "intraday" && args.kind !== "close") throw new RangeError("--kind 只能是 intraday 或 close。");
  return args;
}

// A news item's time ("YYYY-MM-DD HH:MM" Beijing, or ISO) as epoch ms, or NaN.
function newsMs(time) {
  if (typeof time !== "string") return NaN;
  const wall = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?$/.exec(time.trim());
  return wall ? Date.parse(`${wall[1]}T${wall[2]}:00+08:00`) : Date.parse(time);
}

// What the server's namer reads (server.mjs namerNews): the KOLs' posts, and
// flashes that mention a theme's name, a line's name or tag, or a candidate's tag.
function namerNews(items, { themes, state, candidates, before }) {
  const words = new Set(themes.map((t) => t.name));
  for (const line of state.lines.values()) if (line.mergedInto === null) words.add(line.name);
  for (const bound of state.tags.values()) words.add(bound.tag);
  for (const g of candidates) words.add(g.tag);
  const list = [...words].filter((w) => typeof w === "string" && [...w.trim()].length >= 2).map((w) => w.trim());
  const mentions = (item) => list.some((w) => String(item.title ?? "").includes(w) || String(item.summary ?? "").includes(w));
  const cutoff = Date.parse(before);
  return items
    .filter((item) => newsMs(item?.time) < cutoff)
    .filter((item) => item?.kind === "kol" || (item?.kind === "flash" && mentions(item)))
    .map(({ kind, time, source, title, summary, url }) => ({ kind, time, source, title, summary, url }));
}

// What the server's namer reads of each line (server.mjs namerMembers): the
// names of the stocks on its themes, merges followed.
function lineMembers(themes, state) {
  const out = new Map();
  for (const theme of themes) {
    const line = lineOf(state, state.themes.get(theme.id)?.lineId);
    if (!line) continue;
    const names = out.get(line.id) ?? [];
    for (const member of [...(theme.cores ?? []), ...(theme.followers ?? [])])
      if (typeof member?.name === "string" && member.name.trim() && !names.includes(member.name.trim())) names.push(member.name.trim());
    out.set(line.id, names);
  }
  return out;
}

function newsItems(file) {
  const saved = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(saved) ? saved : Array.isArray(saved?.items) ? saved.items : [];
}

function printLines(state) {
  for (const line of state.lines.values()) {
    const tags = [...state.tags.values()].filter((b) => lineOf(state, b.lineId)?.id === line.id).map((b) => b.tag);
    const where = line.mergedInto === null ? "" : `（并进了 ${lineOf(state, line.id)?.name}）`;
    console.log(`  ${line.id} ${line.name}${line.pending ? "（待认）" : ""}${where}${tags.length ? `；标签：${tags.join("、")}` : ""}`);
  }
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
    console.log("这会真实调用一次模型。确认要跑，加上 --yes。");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "lines-naming-once-"));
  console.log(`临时目录：${root}`);
  const store = createStore({ dir: join(root, "data") });
  store.writeJson("themes.json", JSON.parse(readFileSync(args.themes, "utf8")));
  const themes = createThemesService({ store });
  const lines = createLineService({ store, themes, reasons: null, now: () => new Date(args.before), log: (l) => console.log(`  [线] ${l}`) });
  await lines.bootstrap();

  const { stocks } = parseThsLimitUpPool(JSON.parse(readFileSync(args.pool, "utf8")));
  // One look, as the review would make at that moment (the theme list moves in the scratch copy only).
  await lines.look({ date: args.date, stocks, at: args.before });
  const state = lines.state();
  const bySymbol = new Map(stocks.map((s) => [s.symbol, s.reasons]));
  const { groups } = groupByLines(stocks, (symbol) => bySymbol.get(symbol) ?? [], state);
  const candidates = groups
    .filter((g) => g.candidate && (args.kind === "intraday" ? isMainGroup(g) : g.limitUpCount >= CLOSE_MIN_LIMIT_UPS))
    .sort(strength);
  if (!candidates.length) {
    console.log("这一刻没有要起名的候选线，不调模型。");
    return;
  }
  const news = namerNews(newsItems(args.news), { themes: themes.list(), state, candidates, before: args.before });
  const evidence = buildNamingEvidence({ date: args.date, at: new Date(args.before).toISOString(), candidates, state, members: lineMembers(themes.list(), state), news, rules: [] });
  console.log(`证据：${Buffer.byteLength(JSON.stringify(evidence))} 字节；候选线 ${evidence.candidates.length} 条（${evidence.candidates.map((c) => `${c.id} ${c.tag} ${c.limitUpCount} 家`).join("、")}）；已有的线 ${evidence.lines.length} 条；消息 ${evidence.news.length} 条（筛前 ${news.length} 条）；规矩 0 条`);

  if (args.dry) {
    writeFileSync(join(root, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
    console.log(`只建了证据，没调模型：${join(root, "evidence.json")}`);
    return;
  }
  const config = await loadAnalysisConfiguration();
  if (!config.configured) {
    console.log(`模型没法跑：${config.code}`);
    process.exitCode = 1;
    return;
  }
  const run = shortLineId();
  let result;
  try {
    result = await runHarnessLines({
      evidence, apiKey: config.apiKey, runDirectory: join(root, "runs", run),
      dshCliPath: config.cliPath, model: config.runtime?.model,
    });
  } catch (error) {
    console.log(`模型这一轮没成：${error?.code ?? error?.message ?? error}`);
    console.log(`这一轮的目录：${join(root, "runs", run)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`模型的输出（${result.harness?.steps ?? "?"} 步、${result.harness?.toolCalls ?? "?"} 次工具调用）：`);
  console.log(JSON.stringify(result.output, null, 2));
  const decisions = decisionsOf(result.output, evidence, { newId: shortLineId });
  console.log("会落成的决定：");
  for (const d of decisions) console.log(`  ${JSON.stringify(d)}`);
  const { applied, refused } = await lines.decide(decisions, { by: "model", run, why: args.kind === "intraday" ? "盘中起名" : "收盘后起名" });
  console.log(`账本收了 ${applied} 条，没收 ${refused.length} 条`);
  for (const r of refused) console.log(`  没收：${JSON.stringify(r.decision)} —— ${r.reason}`);
  console.log("落完之后的线：");
  printLines(lines.state());
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
