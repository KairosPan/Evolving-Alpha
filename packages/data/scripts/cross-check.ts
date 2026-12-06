import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mulberry32 } from "#evaluation/prng.ts";
import { loadStore } from "#data/store.ts";
import { boardOf } from "#data/rules.ts";
import { compareBars, parseTencentDayKline } from "#data/validate.ts";
import type { BarMismatch } from "#data/validate.ts";
import type { Code } from "#data/types.ts";

const TIMEOUT_MS = 7000;
const MAX_BYTES = 512 * 1024;
const KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function intArg(name: string, fallback: number): number {
  const raw = arg(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "error",
    headers: { Referer: "https://gu.qq.com/", "User-Agent": "lunhui-d1-crosscheck/1.0" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = res.headers.get("content-length");
  if (declared && Number(declared) > MAX_BYTES) throw new Error("response too large");
  if (!res.body) throw new Error("empty body");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

const dir = arg("store");
if (!dir) {
  console.error("usage: cross-check.ts --store <dir> [--sample 50] [--days 60] [--seed 1]");
  process.exit(2);
}
const sample = intArg("sample", 50);
const days = intArg("days", 60);
const seed = intArg("seed", 1);

const store = loadStore(dir);
const last = store.lastDate;
const window = store.tradingDays().filter((d) => d <= last && store.availability(d) !== undefined).slice(-days);
const from = window[0] as string;
const pool: Code[] = store
  .codesOn(last)
  .filter((c) => boardOf(c) === "MAIN" && store.security(c)?.kind === "STOCK");

// Partial Fisher-Yates over the sorted pool: deterministic for a given seed.
const rand = mulberry32(seed);
const picked: Code[] = [];
const rest = [...pool];
for (let i = 0; i < Math.min(sample, rest.length); i++) {
  const j = i + Math.floor(rand() * (rest.length - i));
  [rest[i], rest[j]] = [rest[j] as Code, rest[i] as Code];
  picked.push(rest[i] as Code);
}

let compared = 0;
let matched = 0;
const failures: { code: Code; error: string }[] = [];
const mismatches: (BarMismatch & { code: Code })[] = [];
for (const code of picked) {
  try {
    const url = `${KLINE_URL}?param=${code},day,${from},${last},${days},`;
    const theirs = parseTencentDayKline(await fetchText(url), code);
    const res = compareBars(store.barsBetween(code, from, last), theirs);
    compared += res.compared;
    matched += res.matched;
    for (const m of res.mismatches) mismatches.push({ code, ...m });
  } catch (e) {
    failures.push({ code, error: (e as Error).message });
  }
  await new Promise((r) => setTimeout(r, 200));
}

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
const lines = [
  `# D1 cross-check against Tencent (${today})`,
  "",
  `- store: \`${dir}\`, dataset hash \`${store.datasetHash}\``,
  `- window: ${from} .. ${last} (${window.length} trading days), unadjusted day bars, exact cent comparison of open/high/low/close`,
  `- sample: ${picked.length} of ${pool.length} main-board stocks alive on ${last}, mulberry32 seed ${seed}`,
  `- bars compared: ${compared}, exact matches: ${matched}, mismatching entries: ${mismatches.length}`,
  `- stocks whose request failed: ${failures.length}`,
  "",
  "## Sampled codes",
  "",
  picked.join(" "),
  "",
  "## Failed requests",
  "",
  ...(failures.length ? failures.map((f) => `- ${f.code}: ${f.error}`) : ["none"]),
  "",
  "## Mismatches (first 200)",
  "",
  ...(mismatches.length
    ? ["| code | date | field | ours (cents) | theirs (cents) |", "|---|---|---|---|---|", ...mismatches.slice(0, 200).map((m) => `| ${m.code} | ${m.date} | ${m.field} | ${m.ours} | ${m.theirs} |`)]
    : ["none"]),
  "",
];
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const outDir = join(repoRoot, "docs", "data-certification");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `${today}-d1-crosscheck.md`);
writeFileSync(out, lines.join("\n"));
console.log(`compared ${compared}, matched ${matched}, mismatches ${mismatches.length}, failed stocks ${failures.length}`);
console.log(`report: ${out}`);
if (compared === 0) {
  console.error("UNVERIFIED: no bars were compared (every request failed or the sample was empty)");
  process.exitCode = 1;
}
