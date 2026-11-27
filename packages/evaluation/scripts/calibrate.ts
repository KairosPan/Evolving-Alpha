// calibrate --profile quick|full [--store <dir>] [--out docs/calibration]
// quick: prints the power table and the calibration report, writes nothing. full: also writes the report, the power table
// and (only when every scenario passes) packages/evaluation/rulers/r1-stats.json. Exit code 1 when allPass is false.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "#data/hash.ts";
import { buildSplit } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { calibrate, renderCalibrationReport } from "../sim/calibrate.ts";
import type { Magnitudes } from "../sim/calibrate.ts";
import { BASE_MAGNITUDES } from "../sim/criteria.ts";
import type { Profile } from "../sim/criteria.ts";
import { estimateMagnitudes } from "../sim/estimate.ts";
import { renderPowerTable } from "../sim/power.ts";
import type { PowerRow } from "../sim/scenarios-stat.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const profile = arg("profile");
if (profile !== "quick" && profile !== "full") {
  console.error("usage: calibrate.ts --profile quick|full [--store <dir>] [--out docs/calibration]");
  process.exit(2);
}
const storeDir = arg("store");
const outDir = arg("out") ?? "docs/calibration";
const STATS_PATH = fileURLToPath(new URL("../rulers/r1-stats.json", import.meta.url));

/** Estimated magnitudes when a certified store is given; otherwise BASE_MAGNITUDES, with the reason. */
function magnitudes(): { m: Magnitudes; notes: string[] } {
  const fallback = (why: string) => ({ m: { ...BASE_MAGNITUDES, source: "default" as const }, notes: [`未使用估计量级的原因：${why}`] });
  if (storeDir === undefined) return fallback("未给出 --store。");
  let store;
  try {
    store = loadStore(storeDir);
  } catch (e) {
    return fallback(`--store ${storeDir} 无法载入（${(e as Error).message}）。`);
  }
  if (!store.certified) return fallback(`--store ${storeDir} 未认证（d1/certification.json 缺失或 certified 不为 true）。`);
  const est = estimateMagnitudes(store, buildSplit(store.tradingDays(), RULER_R0_DRAFT.split));
  return {
    m: { signalSd: est.signalSd, sameDayRho: est.sameDayRho, tailDf: est.tailDf, source: "dev-reference-pool" },
    notes: [`估计自 ${storeDir}（数据集 ${store.datasetHash}），开发段信号日 ${est.days} 个。`],
  };
}

const { m, notes } = magnitudes();
const t0 = performance.now();
const r = calibrate(profile as Profile, m);
const report = renderCalibrationReport(r, notes);
const s3 = r.results.find((x) => x.id === "S3") as unknown as { table: PowerRow[] };
const sourceLine = m.source === "default"
  ? "量级：默认值 BASE_MAGNITUDES（回退值，未从数据估计；数据认证后须重估并重新校准）。"
  : "量级：开发段参考池估计值。";
const power = `工程报告：合成检定，不含任何真实打法结果\n\n# r1 功效表（${r.profile} 档，校准值）\n\n${sourceLine}\n\n${renderPowerTable(s3.table)}`;

if (r.profile === "full") {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "r1-calibration.md"), report);
  writeFileSync(join(outDir, "r1-power-table.md"), power);
  if (r.allPass) {
    const file = { profile: r.profile, stats: r.calibrated.stats, allocation: r.calibrated.allocation, reportSha256: sha256Hex(report), magnitudes: m };
    mkdirSync(dirname(STATS_PATH), { recursive: true });
    writeFileSync(STATS_PATH, `${JSON.stringify(file, null, 2)}\n`);
  } else {
    console.error(`allPass is false: ${STATS_PATH} was not written.`);
  }
}
console.error(`calibration (${r.profile}) took ${((performance.now() - t0) / 1000).toFixed(0)} s`);
process.stdout.write(`${power}\n${report}`);
process.exitCode = r.allPass ? 0 : 1;
