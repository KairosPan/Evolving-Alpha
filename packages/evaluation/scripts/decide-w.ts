// decide-w --store <certified dir>
// Runs the pre-registered w decision (spec revision 2026-11-28 §4.1) and writes docs/calibration/w-decision.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSplit, splitHash } from "#data/split.ts";
import { loadStore } from "#data/store.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { estimateMagnitudes } from "../sim/estimate.ts";
import { ACCOUNT_TAIL_MIN, W_PROBE, W_SEED_BASE, decideW } from "../sim/decide-w.ts";

const i = process.argv.indexOf("--store");
const dir = i >= 0 ? process.argv[i + 1] : undefined;
if (dir === undefined) { console.error("usage: decide-w.ts --store <dir>"); process.exit(2); }
const store = loadStore(dir);
if (!store.certified) { console.error(`${dir} is not certified (d1/certification.json)`); process.exit(1); }
const est = estimateMagnitudes(store, buildSplit(store.tradingDays(), RULER_R0_DRAFT.split));
const d = decideW(est);
const f = (x: number) => (x * 100).toFixed(4) + "%";
const md = `工程报告：合成检定，不含任何真实打法结果

# r1 单打法账户权重上限 w 的判定（规格修订 2026-11-28 第 4 节，口径见第 4.1 节预登记）

- 数据：\`${dir}\`，数据集 \`${store.datasetHash}\`（已认证），切分 hash \`${splitHash(RULER_R0_DRAFT.split)}\`
- 开发段量级（\`estimateMagnitudes\`，开发段信号日 ${est.days} 个）：signalSd = ${est.signalSd}，sameDayRho = ${est.sameDayRho}，tailDf = ${est.tailDf}
- 合成世界：零期望打法，Poisson(3) 信号/日，K = 2，10% 不可成交，${d.days} 天；重复 ${d.reps} 次，种子 ${W_SEED_BASE} + i
- 统计量：cvar(日分 × ${W_PROBE}, 0.05)
  - 中位数：**${f(d.medianCvar)}**（判定线 ${f(ACCOUNT_TAIL_MIN)}）
  - 5% / 95% 分位：${f(d.q05)} / ${f(d.q95)}
- **判定：w = ${d.w * 100}%，shareCap = ${d.shareCap}**${d.w === 0.10 ? "（中位数不低于判定线，保持初值）" : "（中位数低于判定线，按第 4 节第 3 步下调）"}

此值按第 4 节第 4 步冻结，写进 r1 签字；此后只能走尺子修订（第 8.7 节）改动。
`;
const out = fileURLToPath(new URL("../../../docs/calibration/w-decision.md", import.meta.url));
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, md);
process.stdout.write(md);
