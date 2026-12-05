// The pre-registered E3 drill run (docs/superpowers/specs/2026-12-04-e3-drill-preregistration.md §3, §7):
//   node packages/evolution/sim/sweep-e3-prereg.ts --commit <sha of the commit that finalised the pre-registration>
// Seeds: base = 40000000 + parseInt(first 6 hex digits of that commit, 16), seeds base … base + 199. Runs the drill on
// WORLD_PREREG once per seed in worker threads, checks A1–A5 and the acceptance bands against the committed prediction
// (docs/calibration/e3-prediction.json), and writes docs/calibration/e3-drill-prereg-result.md. It refuses to run when
// that result file already exists: the run happens once (§7). Not part of `npm test`. All data is synthetic.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { WORLD_PREREG, drillConfig, runDrillE3Records } from "./drill-e3.ts";
import { preregOutcome } from "./drill-e3-prereg.ts";
import type { PreregOutcome } from "./drill-e3-prereg.ts";

export const PREREG_SEEDS = 200;
export const DETERMINISM_SEEDS = 10;
export const BAND = 0.10;
export const F1_MAX = 16;
export const CONDITIONAL_MIN = 30;
const DOC = "docs/superpowers/specs/2026-12-04-e3-drill-preregistration.md";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RESULT = `${ROOT}docs/calibration/e3-drill-prereg-result.md`;
const PREDICTION = `${ROOT}docs/calibration/e3-prediction.json`;

/** §3: the seed base from the finalising commit's hash. */
export function seedBase(commit: string): number {
  if (!/^[0-9a-f]{6,40}$/.test(commit)) throw new Error(`not a commit hash: ${commit}`);
  return 40_000_000 + parseInt(commit.slice(0, 6), 16);
}

export interface SeedRow { seed: number; o: PreregOutcome; deterministic: boolean | null }
export interface Prediction { P1: number; P2: number; P3: number | null; P4: number | null; F1: number; F2: number | null }
export interface Verdict { item: string; observed: string; rule: string; pass: boolean | null }

const frac = (n: number, d: number): number => (d === 0 ? Number.NaN : n / d);

/** §4–§5 acceptance over all seeds. A conditional item with a denominator under 30 is reported, not judged (pass null). */
export function judge(rows: readonly SeedRow[], pred: Prediction): Verdict[] {
  const n = rows.length, count = (f: (r: SeedRow) => boolean): number => rows.filter(f).length;
  const out: Verdict[] = [];
  for (const a of ["A1", "A2", "A3", "A4"] as const) {
    const k = count((r) => r.o[a]);
    out.push({ item: a, observed: `${k}/${n}`, rule: `${n}/${n}`, pass: k === n });
  }
  const det = rows.filter((r) => r.deterministic !== null);
  out.push({ item: "A5", observed: `${count((r) => r.deterministic === true)}/${det.length}`, rule: `${det.length}/${det.length}`, pass: det.every((r) => r.deterministic === true) });
  const atLeast = (item: string, k: number, d: number, p: number | null): void => {
    if (p === null || d < CONDITIONAL_MIN) { out.push({ item, observed: `${k}/${d}`, rule: `denominator ${d} < ${CONDITIONAL_MIN} or no prediction: reported only`, pass: null }); return; }
    out.push({ item, observed: `${k}/${d} = ${frac(k, d).toFixed(3)}`, rule: `≥ ${p.toFixed(3)} − ${BAND} = ${(p - BAND).toFixed(3)}`, pass: frac(k, d) >= p - BAND - 1e-12 });
  };
  const atMost = (item: string, k: number, d: number, p: number | null, hardMax?: number): void => {
    if (p === null || d === 0) { out.push({ item, observed: `${k}/${d}`, rule: "no prediction or denominator: reported only", pass: null }); return; }
    const okBand = frac(k, d) <= p + BAND + 1e-12, okHard = hardMax === undefined || k <= hardMax;
    out.push({ item, observed: `${k}/${d} = ${frac(k, d).toFixed(3)}`, rule: `≤ ${(p + BAND).toFixed(3)}${hardMax === undefined ? "" : ` and ≤ ${hardMax}/${d}`}`, pass: okBand && okHard });
  };
  atLeast("P1", count((r) => r.o.P1), n, pred.P1);
  atLeast("P2", count((r) => r.o.P2), n, pred.P2);
  const p2 = rows.filter((r) => r.o.P3 !== null);
  atLeast("P3", p2.filter((r) => r.o.P3 === true).length, p2.length, pred.P3);
  const p3 = rows.filter((r) => r.o.P4 !== null);
  atLeast("P4", p3.filter((r) => r.o.P4 === true).length, p3.length, pred.P4);
  atMost("F1", count((r) => r.o.F1), n, pred.F1, F1_MAX);
  const g = rows.filter((r) => r.o.F2 !== null);
  atMost("F2", g.filter((r) => r.o.F2 === true).length, g.length, pred.F2);
  return out;
}

const yn = (b: boolean | null): string => (b === null ? "—" : b ? "yes" : "no");
const day = (d: number | null): string => (d === null ? "—" : String(d));

export function renderResult(commit: string, rows: readonly SeedRow[], pred: Prediction, verdicts: readonly Verdict[], seconds: number): string {
  const all = verdicts.every((v) => v.pass !== false);
  return [
    "工程报告：合成演练，不含任何真实打法结果", "",
    "# E3 预登记演练结果", "",
    `- 预登记：\`${DOC}\`，终稿提交 \`${commit}\`；世界 \`${WORLD_PREREG.label}\`；种子 ${rows[0]?.seed} … ${rows.at(-1)?.seed}（${rows.length} 个）。`,
    `- 预测：\`docs/calibration/e3-prediction.json\`。只跑一次，用时 ${seconds.toFixed(0)} 秒。`,
    `- **结论：${all ? "全部验收项通过" : "未通过"}**（不通过即结论，不改世界重跑；第 7 节）。`, "",
    "## 验收", "",
    "| 项 | 观测 | 规则 | 通过 |", "|---|---|---|---|",
    ...verdicts.map((v) => `| ${v.item} | ${v.observed} | ${v.rule} | ${v.pass === null ? "仅报告" : v.pass ? "是" : "**否**"} |`), "",
    "## 逐种子", "",
    "| 种子 | A1 | A2 | A3 | A4 | A5 | P1 | P2 | P3 | P4 | F1 | F2 | good 启用日 | turn 启用日 | turn 关闭日 | turn 复活日 | 问题 |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---:|---:|---:|---:|---|",
    ...rows.map(({ seed, o, deterministic }) => `| ${seed} | ${yn(o.A1)} | ${yn(o.A2)} | ${yn(o.A3)} | ${yn(o.A4)} | ${yn(deterministic)} | ${yn(o.P1)} | ${yn(o.P2)} | ${yn(o.P3)} | ${yn(o.P4)} | ${yn(o.F1)} | ${yn(o.F2)} | ${day(o.detail.goodOn)} | ${day(o.detail.turnOn)} | ${day(o.detail.turnOff)} | ${day(o.detail.turnBack)} | ${o.detail.problems.join("; ") || "—"} |`),
    "", `预测值：${JSON.stringify(pred)}`, "",
  ].join("\n");
}

function runSeed(seed: number, checkDeterminism: boolean): SeedRow {
  const shareCap = drillConfig({ world: WORLD_PREREG }).allocation.shareCap;
  const a = runDrillE3Records(seed, { world: WORLD_PREREG });
  let deterministic: boolean | null = null;
  if (checkDeterminism) {
    const b = runDrillE3Records(seed, { world: WORLD_PREREG });
    deterministic = a.records.length === b.records.length && a.records.every((r, i) => r.hash === b.records[i]!.hash) && a.verifyOk === b.verifyOk;
  }
  return { seed, o: preregOutcome(a.records, a.verifyOk, WORLD_PREREG, shareCap), deterministic };
}

const data = workerData as { e3Prereg?: true; seeds: Array<[number, boolean]> } | null;
if (!isMainThread && data?.e3Prereg === true) {
  for (const [seed, det] of data.seeds) parentPort!.postMessage(runSeed(seed, det));
}

async function main(): Promise<void> {
  const i = process.argv.indexOf("--commit");
  const commit = i >= 0 ? process.argv[i + 1] : undefined;
  if (commit === undefined) { console.error("usage: sweep-e3-prereg.ts --commit <sha>"); process.exit(2); }
  if (existsSync(RESULT)) { console.error(`${RESULT} exists: the pre-registered run happens once (§7)`); process.exit(1); }
  const full = execFileSync("git", ["rev-parse", commit], { cwd: ROOT, encoding: "utf8" }).trim();
  const touched = execFileSync("git", ["show", "--name-only", "--format=", full], { cwd: ROOT, encoding: "utf8" }).split("\n");
  if (!touched.includes(DOC) || !touched.includes("docs/calibration/e3-prediction.json")) {
    console.error(`${full} does not finalise the pre-registration (it must change ${DOC} and docs/calibration/e3-prediction.json)`); process.exit(1);
  }
  const pred = JSON.parse(readFileSync(PREDICTION, "utf8")) as Prediction;
  const base = seedBase(full);
  const seeds: Array<[number, boolean]> = Array.from({ length: PREREG_SEEDS }, (_, k) => [base + k, k < DETERMINISM_SEEDS]);
  const n = Math.min(availableParallelism(), seeds.length);
  const t0 = performance.now();
  const rows: SeedRow[] = [];
  await Promise.all(Array.from({ length: n }, (_, w) => new Promise<void>((resolve, reject) => {
    const mine = seeds.filter((_, k) => k % n === w);
    const worker = new Worker(new URL(import.meta.url), { workerData: { e3Prereg: true, seeds: mine } });
    worker.on("message", (r: SeedRow) => { rows.push(r); process.stderr.write(`seed ${r.seed} done (${rows.length}/${seeds.length})\n`); });
    worker.once("error", reject);
    worker.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`))));
  })));
  rows.sort((a, b) => a.seed - b.seed);
  const verdicts = judge(rows, pred);
  writeFileSync(RESULT, renderResult(full, rows, pred, verdicts, (performance.now() - t0) / 1000));
  process.stdout.write(`${verdicts.map((v) => `${v.item} ${v.observed} ${v.pass === null ? "report" : v.pass ? "PASS" : "FAIL"}`).join("\n")}\n`);
}

if (isMainThread && process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
