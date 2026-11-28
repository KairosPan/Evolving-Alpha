// freeze-ruler --store <dir>
// Builds rulers/r1.json from the certified store, the full-profile calibration and the checked report, and fills the
// evidence part of docs/ruler/r1-signoff.md. Every precondition is checked before anything is written; a missing one is
// listed and the exit code is 1. It never writes a signature file: the sign-off block is the user's.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "#data/hash.ts";
import { ALLOCATION_CONFIG_INITIAL } from "#evaluation/allocation.ts";
import { RULER_R0_DRAFT } from "#evaluation/ruler.ts";
import { RulerFreezeError, buildR1Candidate, rulerV1Hash } from "#evaluation/ruler-v1.ts";
import type { RulerV1 } from "#evaluation/ruler-v1.ts";
import { accountScreenProblem } from "#evaluation/screens.ts";
import { STATS_R1_INITIAL, statsConfigProblem, withStatsDefaults } from "#evaluation/stats-config.ts";
import type { StatsConfig } from "#evaluation/stats-config.ts";
// The risk policy r1-e3 will bind (freeze-addendum writes e3AddendumInitial): r1's account screen must agree with it.
import { e3AddendumInitial, riskPolicyOf } from "#evolution/config.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface FreezePaths { store: string; stats: string; report: string; power: string; out: string; signoff: string }

export function defaultPaths(store: string): FreezePaths {
  return {
    store, stats: join(ROOT, "packages/evaluation/rulers/r1-stats.json"), report: join(ROOT, "docs/calibration/r1-calibration.md"),
    power: join(ROOT, "docs/calibration/r1-power-table.md"), out: join(ROOT, "packages/evaluation/rulers/r1.json"),
    signoff: join(ROOT, "docs/ruler/r1-signoff.md"),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function leaves(v: unknown, path: string, out: Map<string, string>): void {
  if (isObject(v)) for (const k of Object.keys(v).sort()) leaves(v[k], path ? `${path}.${k}` : k, out);
  else out.set(path, JSON.stringify(v));
}

/** Parameters whose calibrated value differs from the appendix-C initial value (including parameters that are new). */
export function diffAgainstInitial(stats: StatsConfig, allocation: unknown): Array<{ param: string; initial: string; calibrated: string }> {
  const a = new Map<string, string>(), b = new Map<string, string>();
  leaves({ stats: STATS_R1_INITIAL, allocation: ALLOCATION_CONFIG_INITIAL }, "", a);
  leaves({ stats, allocation }, "", b);
  const rows: Array<{ param: string; initial: string; calibrated: string }> = [];
  for (const k of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    if (a.get(k) !== b.get(k)) rows.push({ param: k, initial: a.get(k) ?? "（无）", calibrated: b.get(k) ?? "（无）" });
  }
  return rows;
}

/** The table that follows the heading `## ...<needle>...` in a markdown text (lines starting with `|`). */
export function tableAfter(md: string, needle: string): string[] {
  const lines = md.split("\n");
  const h = lines.findIndex((l) => l.startsWith("## ") && l.includes(needle));
  if (h < 0) return [];
  const out: string[] = [];
  for (let i = h + 1; i < lines.length; i++) {
    const l = lines[i] as string;
    if (l.startsWith("|")) out.push(l);
    else if (out.length > 0) break;
  }
  return out;
}

export interface SignoffEvidence {
  r1: RulerV1; hash: string; allocation: unknown; reportSha256: string; powerSha256: string;
  magnitudesSource: string; scenarioTable: string[]; powerTable: string[];
}

const SIGN_BLOCK = `## 5. 签字栏

**本栏只能由用户填写。工程侧不填、不代签、不创建签字文件。**

| 项 | 内容 |
|---|---|
| 签字人 | |
| 日期 | |
| 结论（签字 / 退回） | |

签字后，由用户创建 \`packages/evaluation/rulers/r1.signature.json\`：

\`\`\`json
{ "ruler": "r1", "rulerHash": "<第 1 节的 rulerV1Hash>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }
\`\`\`

\`loadSignedRuler\` 要求：该文件存在、\`signedBy\` 非空、\`rulerHash\` 与 \`r1.json\` 当前内容的哈希完全一致。\`r1.json\` 在签字后若有任何改动，签字作废，需重新生成并重新签字。
`;

const LIMITS = `## 4. 已知局限

- 判定用 Newey–West 近似（固定滞后 4），不是精确的小样本分布；观察期回滚的查看从第 10 个对齐日起（第 3 节），是对此局限的已记录处理。
- 成交按日线近似（一字板不可成交、T+1、费用表 \`cn-a-2015-08\`），不含盘中成交细节。
- 背离监控未武装：\`stats.divergence = null\`，在 E5 有实盘样本之前不会触发。
- 校准只用合成数据。若第 1 节所列"量级来源"是默认值，则校准值只对默认量级成立，须在 D 层认证后用开发段参考池重估并重新校准。
- **E2 校准时第 8.6 节的筛查（screens）一律按通过处理**：所有统计与结构场景都传入 \`screens: PASS\`（\`evaluation/sim/scenarios-stat.ts\`、\`scenarios-struct.ts\`）。功效表与"全部场景通过"描述的是没有筛查的机器，**不包含第 8.6 节筛查的影响**。这一点要到尾部筛查修订稿（\`docs/superpowers/specs/2026-11-28-tail-screen-revision.md\`）第 8 节第 9 步、用真实量级带筛查重跑 E2 全部场景之后才改变。
- **绝对尾部筛查是账户层口径（规格修订 2026-11-28，第 8.6 节）**：启用（对手为现金）时，打法日分先乘以单打法账户权重上限 \`playbookWeightCap\`（\`w\`，初值 10%），其 5% 条件均值不得低于 \`accountTailMin\`（−0.9%，日损闸门 × 0.9），复利最大回撤不得超过 \`accountMaxDrawdown\`（4.5%，回撤闸门 × 0.9）。加载 r1 时按 r1-e3 的 \`riskPolicyVersion\` 核对这两个限值与 \`w ≤ 总敞口上限\`，并要求配比的 \`shareCap ≤ w ÷ 总敞口上限\`（初值 0.33）；慢环配比提案越线时 G0 以 \`TOUCHES_L0\` 否决；尺子修订（\`revise-ruler\`）遇到在用配比的 \`shareCap\` 超过新尺子的上限时拒绝，须先经 \`allocation_config_patch\` 降低；仍有在途配比提案可能经晋级（G1/G2）或回滚（观察期）带回越线配置时也拒绝，须等它结束或撤回。旧口径（满仓日分对 −3% / 15%）在每信号标准差 6% 时否决了每一次启用，已弃用。新口径下启用的通过率尚未进入校准；\`w\` 的终值按规格第 8.6 节的预注册规则（修订稿第 4 节）在真实量级下定（10% 或 7.5%），E3 演练仍为 todo，待预注册重跑（修订稿第 8 节第 12 步）。
- **观察期 alpha 被校准降到 0.002**（初值 0.10；监控 z = 2.326）：零效应下误回滚可控，但植入每笔 −2% 负效应并强制晋级后，20 日观察期内被回滚的概率只有约 0.154（校准报告 S4）。回滚这张安全网的功效很低，晋级后的风险主要由滚动监控承担。本条只是说明，未改动任何校准值。`;

export function renderSignoff(e: SignoffEvidence | null): string {
  const head = `# 尺子 r1 签字文件

Status: ${e === null ? "TEMPLATE（尚未生成冻结材料；运行 \`npm run freeze-ruler -- --store <dir>\` 后填入证据部分）" : "冻结材料已生成，等待用户签字"}。
**签字栏（第 5 节）只能由用户填写。**
`;
  if (e === null) {
    return `${head}
## 1. 冻结对象

\`packages/evaluation/rulers/r1.json\`：\`r0-draft\` 的全部字段 + \`parentId\`、\`splitHash\`、\`stats\`（全部统计参数）、\`calibrationReportSha256\`。

- rulerV1Hash：（冻结后填入）
- 校准报告 sha256：（冻结后填入）
- 量级来源：（冻结后填入）

## 2. 证据

校准报告 \`docs/calibration/r1-calibration.md\`、功效表 \`docs/calibration/r1-power-table.md\`、场景通过表（冻结后填入）。

## 3. 与附录 C 的差异及理由

（冻结后填入初值与校准值的对照；每项的依据与每次尝试的指标见校准报告"校准步骤"。）

allocation.* 是 L1c 层（有版本、慢环可改，设计附录 C 表 2），此处仅供审阅，**不在签字覆盖范围内**；只有 r1.json 内的 \`stats\`（L0）及其余字段被冻结并由签字背书。

${LIMITS}

${SIGN_BLOCK}`;
  }
  const diff = diffAgainstInitial(e.r1.stats, e.allocation);
  const diffRows = diff.map((d) => `| \`${d.param}\` | ${d.initial} | ${d.calibrated} |`).join("\n");
  return `${head}
## 1. 冻结对象

\`packages/evaluation/rulers/r1.json\`

- **rulerV1Hash：\`${e.hash}\`**
- id：${e.r1.id}（父：${e.r1.parentId}）；splitHash：\`${e.r1.splitHash}\`
- 校准报告 sha256：\`${e.r1.calibrationReportSha256}\`
- 功效表 sha256：\`${e.powerSha256}\`
- 量级来源：${e.magnitudesSource}
- 全部字段：

\`\`\`json
${JSON.stringify(e.r1, null, 2)}
\`\`\`

## 2. 证据

校准报告：\`docs/calibration/r1-calibration.md\`（\`allPass: true\`，full 档）；功效表：\`docs/calibration/r1-power-table.md\`。

### 2.1 场景通过表（校准值下重跑）

${e.scenarioTable.join("\n")}

### 2.2 功效表

${e.powerTable.join("\n")}

## 3. 与附录 C 的差异及理由

下表列出与附录 C 初值不同的每一个参数。allocation.* 是 L1c 层（有版本、慢环可改，设计附录 C 表 2），此处仅供审阅，**不在签字覆盖范围内**；只有 r1.json 内的 \`stats\`（L0）及其余字段被冻结并由签字背书。依据与每次尝试的指标见校准报告"校准步骤"；校准流程固定，值是网格中第一个通过全部判据者。

| 参数 | 初值 | 校准值 |
|---|---|---|
${diffRows}

另有两项控制者裁决（校准报告开头已记）：观察期回滚从第 10 个对齐日起才可判定（\`observation.minLookDays = 10\`，查看日 10/15/20）；观察期 alpha 网格扩展到 0.001。代价：观察期第 10 天之前出现的坏晋级无法靠观察期回滚撤回（监控与下限仍然起作用）。

${LIMITS}

${SIGN_BLOCK}`;
}

export class FreezeRefusal extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`r1 冻结条件不满足：\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

function readJsonFile(path: string, problems: string[], what: string): unknown {
  if (!existsSync(path)) { problems.push(`${what} 缺失：${path}`); return null; }
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { problems.push(`${what} 不是合法 JSON：${path}（${(e as Error).message}）`); return null; }
}

function readText(path: string, problems: string[], what: string): string | null {
  if (!existsSync(path)) { problems.push(`${what} 缺失：${path}`); return null; }
  return readFileSync(path, "utf8");
}

/** Checks every precondition, then writes r1.json and the filled sign-off. Writes nothing when any check fails. */
export function freezeRuler(p: FreezePaths, opts: { force?: boolean } = {}): { hash: string; r1: RulerV1 } {
  const problems: string[] = [];
  const sigPath = join(dirname(p.out), "r1.signature.json");
  if (existsSync(sigPath) && opts.force !== true) {
    problems.push(`${sigPath} 已存在：覆盖 r1.json 会使已有签字作废。确需重新冻结请加 --force（并重新签字）`);
  }
  const cert = readJsonFile(join(p.store, "d1/certification.json"), problems, "D 层认证 d1/certification.json");
  let certification: { certified: boolean; split_hash: string } | null = null;
  if (cert !== null) {
    if (!isObject(cert) || typeof cert.split_hash !== "string") problems.push("d1/certification.json 缺少 split_hash");
    else certification = { certified: cert.certified === true, split_hash: cert.split_hash };
    if (isObject(cert) && cert.certified !== true) problems.push("D 层数据认证签字先于 r1：d1/certification.json 的 certified 不为 true");
  }
  const statsFile = readJsonFile(p.stats, problems, "校准产物 r1-stats.json");
  const report = readText(p.report, problems, "校准报告");
  const power = readText(p.power, problems, "功效表");
  let stats: StatsConfig | null = null, allocation: unknown = null, magnitudesSource = "";
  if (isObject(statsFile)) {
    if (statsFile.profile !== "full") problems.push(`r1-stats.json 的 profile 必须是 full（现为 ${String(statsFile.profile)}）`);
    if (!isObject(statsFile.stats) || !isObject(statsFile.allocation)) problems.push("r1-stats.json 缺少 stats 或 allocation");
    else {
      // Final review I6: the post-calibration fields (g1.minValDays, g1.predictionZ, report) are written into r1 explicitly,
      // so the signature covers them; a value that would hang is refused.
      stats = withStatsDefaults(statsFile.stats as unknown as StatsConfig);
      allocation = statsFile.allocation;
      const problem = statsConfigProblem(stats);
      if (problem !== null) problems.push(`r1-stats.json 的统计参数${problem}`);
    }
    const src = isObject(statsFile.magnitudes) ? statsFile.magnitudes.source : undefined;
    magnitudesSource = String(src);
    if (src === "default") problems.push("校准用的是默认量级（回退值），不是从开发段参考池估计的：认证后须用 --store 重新运行 calibrate --profile full");
    if (report !== null && statsFile.reportSha256 !== sha256Hex(report)) problems.push("校准报告的 sha256 与 r1-stats.json 的 reportSha256 不符（报告被改动或不是同一次运行）");
    // Spec revision 2026-11-28: the account screen agrees with the risk policy r1-e3 will name, and the calibrated
    // allocation's shareCap stays within playbookWeightCap ÷ grossExposureCap.
    if (stats !== null && statsConfigProblem(stats) === null && isObject(allocation)) {
      const shareCap = allocation.shareCap;
      if (typeof shareCap !== "number" || !Number.isFinite(shareCap)) problems.push("r1-stats.json 的 allocation.shareCap 缺失或不是有限数");
      const riskPolicyVersion = e3AddendumInitial("pending").riskPolicyVersion;
      const mismatch = accountScreenProblem(stats.screens, riskPolicyOf(riskPolicyVersion), typeof shareCap === "number" ? shareCap : null);
      if (mismatch !== null) problems.push(`r1 的账户层筛查与风控版本 ${riskPolicyVersion} 不一致：${mismatch}`);
    }
  }
  if (report !== null && !/^allPass: true$/m.test(report)) problems.push("校准报告不是 allPass: true");
  if (problems.length > 0 || stats === null || report === null || power === null) throw new FreezeRefusal(problems);

  let r1: RulerV1;
  try {
    r1 = buildR1Candidate({ base: RULER_R0_DRAFT, stats, certification, calibrationReport: report });
  } catch (e) {
    if (e instanceof RulerFreezeError) throw new FreezeRefusal([e.message]);
    throw e;
  }
  const hash = rulerV1Hash(r1);
  const signoff = renderSignoff({
    r1, hash, allocation, reportSha256: sha256Hex(report), powerSha256: sha256Hex(power), magnitudesSource,
    scenarioTable: tableAfter(report, "校准值下重跑"), powerTable: tableAfter(power, "功效表"),
  });
  for (const f of [p.out, p.signoff]) mkdirSync(dirname(f), { recursive: true });
  writeFileSync(p.out, `${JSON.stringify(r1, null, 2)}\n`);
  writeFileSync(p.signoff, signoff);
  return { hash, r1 };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--store");
  const store = i >= 0 ? process.argv[i + 1] : undefined;
  if (store === undefined) { console.error("usage: freeze-ruler.ts --store <dir> [--force]"); process.exit(2); }
  try {
    const { hash } = freezeRuler(defaultPaths(resolve(store)), { force: process.argv.includes("--force") });
    console.log(`r1 written. rulerV1Hash ${hash}\n签字文件未创建：请阅读 docs/ruler/r1-signoff.md，由用户签字。`);
  } catch (e) {
    if (!(e instanceof FreezeRefusal)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}
