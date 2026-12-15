// freeze-addendum-e4 [--force]
// Writes rulers/r1-e4.json = e4AddendumInitial(addendumHash(r1-e3)) and fills docs/ruler/r1-e4-signoff.md. The parent is the
// frozen candidate rulers/r1-e3.json (written by freeze-addendum). If r1-e3 is not yet signed the addendum is still generated and
// the sign-off says so: the r1-e4 signature binds to the r1-e3 hash, so r1-e3 must be signed (unchanged) first. Every
// precondition is listed on refusal (exit 1); nothing is written then. It never writes a signature file, and every value
// written (budget, window, caps, empty prices) comes from e4AddendumInitial.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addendumHash, e4AddendumInitial } from "#evolution/config.ts";
import type { E4Addendum } from "#evolution/config.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface AddendumE4Paths { e3: string; e3Signature: string; out: string; signature: string; signoff: string }

export function defaultPaths(): AddendumE4Paths {
  const dir = join(ROOT, "packages/evaluation/rulers");
  return {
    e3: join(dir, "r1-e3.json"), e3Signature: join(dir, "r1-e3.signature.json"), out: join(dir, "r1-e4.json"),
    signature: join(dir, "r1-e4.signature.json"), signoff: join(ROOT, "docs/ruler/r1-e4-signoff.md"),
  };
}

export class AddendumE4Refusal extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`r1-e4 冻结条件不满足：\n- ${problems.join("\n- ")}`);
    this.problems = problems;
  }
}

const OPEN_ITEMS = `## 签字前 / 首次真实运行前的待办（Open items before signing / before first live run）

**以下事项均未决定或未完成；工程侧不替用户做决定，也不代为完成。**

- (a) **核对项目的 ChatGPT 订阅登录。** 在仓库根目录运行 \`npm run codex:status\`，如有需要再运行 \`npm run codex:login\`。
  订阅调用按项目新增 API 费用计 0 元，仍会消耗订阅额度。\`llm.prices\` 可保持为空，历史录制仍使用原签字价目表，保留原有 \`LLM_NO_PRICE\` 记录。
- (b) **依赖审计。** 联网运行 \`npm audit\` 和 \`npm --prefix apps/research-worker audit\`，修复影响真实调用的高危问题。
- (c) **market-store 移出 git 仓库。** \`--live-proposer\` 拒绝位于 git 工作树内的 store，以防误提交冻结证据或模型输出。
- (d) **r1 的绝对尾部筛查已改为账户层口径（规格修订 2026-11-28），带筛查的重新校准尚未完成。** 见 \`docs/ruler/r1-e3-signoff.md\`
  的 Open decision：\`w\` 的终值、真实量级下带筛查重跑 E2 与 S6、E3 演练的预注册重跑都还没做；在那之前启用提案的通过率未经校准。
- (e) **E4 演练的简报断言只在 20 个种子中的 5 个成立**（2026-11-28 尾部筛查修订后重跑；修订前为 4/20。更好者晋级 5/20；
  更差者淘汰 20/20；verify 20/20；经 \`GLOBAL_OBSERVATION\` 顺延 14/20，修订前 11/20）。演练的 G1 功效远低于 E2 功效表
  （验证段 150 天对 550 天）。固定种子上简报断言仍成立，未做任何调参。新筛查下启用提案通过 G1 并晋级后占住作用域，修订前出现的
  \`REVIVAL_SCAN\` 提案在固定种子上不再出现（20 个种子中 9 → 6 个出现）；按裁决，它从固定种子的覆盖性检查中移除，复活扫描改由
  \`slow-loop.test.ts\` 经 stepDay 的确定性测试覆盖。
  详见 \`docs/calibration/drill-sweeps.md\` 的 2026-11-28 一节。
- (f) **核对提案者预设。** 已有账本需要显式执行 \`repin\` 来更新模型和哈希，从下一交易日生效。旧录制用原有的 pin 重放。

在 (a)–(c) 完成前不得执行首次真实提案者运行；(d)、(e) 是对结果可信度的前提，由用户裁定。`;

const DECISIONS = `## 决定说明（决定 1、8、9、10、11、12）

取自 E4 计划"本计划替设计做的决定"（\`docs/superpowers/plans/2026-11-27-e4-full-slow-loop.md\`）。带"签字"的是决定 1 与 11；其余是行为约定，列出供知情，可被用户推翻（推翻即改代码或改附录，并重新验证）。

- **决定 1（复杂度预算，签字）**：启用打法 ≤ 8，单个打法的比较叶子 ≤ 10，提示词 ≤ 8,000 字（E5 使用）。超出预算的 \`predicate_add\` 必须在同一 diff 中带 \`removeIndex\`；\`playbook_activate\` 超出时 \`VETO\`，由减法扫描腾位。
- **决定 8（给提案者的档案）**：只含算子、diff、假设、到达的闸门、结论与原因码；隐藏角色上算出的数字（G1 统计、登记后的前向统计）一律剥离。
- **决定 9（提案者触发）**：每周日运行；另有三种事件触发——可见数据上新出现的亏损聚类（同打法、同状态、同标签最近 ≥ 5 个、均值 ≤ −2%）、新的监控触发、生态位空行；两次运行至少相隔 3 个交易日。
- **决定 10（单轮上限）**：8 个模型步骤，16 次工具调用，300 秒，至多 5 个提案。单次响应报告的输出超过 8,192 token 时拒绝整轮结果。
- **决定 11（LLM 日预算，签字）**：建议 ¥10/日。预算为 0 或当日有未完成的调用记录时跳过提案。订阅消耗的额度由账户管理。
- **决定 12（服务端模型标识）**：只记录可核实的返回值，无法核实时 \`responseModels\` 记 \`null\`。`;

const SPIKE = `## SPIKE 结论（\`apps/research-worker/proposer/SPIKE.md\`）

1. 项目单独安装 Codex CLI，通过专用目录登录 ChatGPT 订阅，固定使用 \`gpt-6.3-astra\` 和 \`ultra\` 推理强度。
2. 工具只读取冻结的证据和允许引用的段落。宿主先校验提案，再确认本轮完成，最后写入有效输出。
3. 账本记录预设、模型和可用的用量统计。\`costCny\` 表示本项目新增 API 费用，不包含订阅费。`;

/** The template's field values come from e4AddendumInitial itself (final review minor), never a second literal copy. */
const T4: E4Addendum = e4AddendumInitial("template");

export function renderAddendumE4Signoff(e: { addendum: E4Addendum; hash: string; e3Signed: boolean } | null): string {
  const status = e === null
    ? "TEMPLATE（尚未生成；运行 `npm run freeze-addendum-e4` 后填入哈希与字段）"
    : "附录已生成，等待用户确认预算并签字";
  const head = `# E4 附录 r1-e4 签字文件

Status: ${status}。
**签字栏与价目表只能由用户填写。工程侧不填、不代签、不创建签字文件。**

${OPEN_ITEMS}
`;
  const body = e === null
    ? `## 1. 冻结对象

\`packages/evaluation/rulers/r1-e4.json\`，字段（生成后以文件为准；值取自 \`e4AddendumInitial\`）：

| 字段 | 值 |
|---|---|
| id | \`r1-e4\` |
| parentAddendumHash | （生成后填入：\`addendumHash(r1-e3)\`） |
| complexity | maxActivePlaybooks ${T4.complexity.maxActivePlaybooks}、maxLeavesPerPlaybook ${T4.complexity.maxLeavesPerPlaybook}、maxPromptChars ${T4.complexity.maxPromptChars} |
| duplicateWindowDays | ${T4.duplicateWindowDays} |
| llm.dailyBudgetCny | ${T4.llm.dailyBudgetCny} |
| llm.prices | \`{}\`（Codex 订阅无需填写单价） |
| proposer.maxProposals | ${T4.proposer.maxProposals} |
| proposer.minDaysBetweenRuns | ${T4.proposer.minDaysBetweenRuns} |
| proposer.lossCluster | minCount ${T4.proposer.lossCluster.minCount}、maxMean ${T4.proposer.lossCluster.maxMean} |

- addendumHash：（生成后填入）
- 父 r1-e3 签字状态：（生成后填入）`
    : `## 1. 冻结对象

\`packages/evaluation/rulers/r1-e4.json\`

- **addendumHash（价目表为空时）：\`${e.hash}\`**。用户填入 \`prices\` 后哈希改变，签字须覆盖填写后的文件。
- **parentAddendumHash：\`${e.addendum.parentAddendumHash}\`**
- 父 r1-e3 签字状态：${e.e3Signed
    ? "r1-e3.signature.json 存在（是否与当前 r1-e3.json 哈希一致由 `loadEvolutionConfig` 在运行时核对）。"
    : "**r1-e3 尚未签字**（`r1-e3.signature.json` 不存在）。本附录绑定的是未签字的 r1-e3 候选哈希；若 r1-e3 在签字前有任何改动，必须重新运行 `npm run freeze-addendum-e4 -- --force` 并重新签字。"}
- 复杂度预算：启用打法 ≤ ${e.addendum.complexity.maxActivePlaybooks}，每打法叶子 ≤ ${e.addendum.complexity.maxLeavesPerPlaybook}，提示词 ≤ ${e.addendum.complexity.maxPromptChars} 字
- 重复窗口：${e.addendum.duplicateWindowDays} 个决策日
- LLM 日预算：¥${e.addendum.llm.dailyBudgetCny}；价目表条目数：${Object.keys(e.addendum.llm.prices).length}
- 提案者：至多 ${e.addendum.proposer.maxProposals} 个提案，两次运行间隔 ≥ ${e.addendum.proposer.minDaysBetweenRuns} 个交易日，亏损聚类 ≥ ${e.addendum.proposer.lossCluster.minCount} 个且均值 ≤ ${e.addendum.proposer.lossCluster.maxMean}
- 全部字段：

\`\`\`json
${JSON.stringify(e.addendum, null, 2)}
\`\`\``;
  const sign = `## 签字栏

| 项 | 内容 |
|---|---|
| 签字人 | |
| 日期 | |
| 价目表来源与取价日期 | |
| 日预算（确认或修改） | |
| 结论（签字 / 退回） | |

价目表与预算确认后，由用户创建 \`packages/evaluation/rulers/r1-e4.signature.json\`：

\`\`\`json
{ "addendum": "r1-e4", "addendumHash": "<addendumHash>", "parentAddendumHash": "<r1-e3 哈希>", "signedBy": "<姓名>", "signedOn": "YYYY-MM-DD" }
\`\`\`

\`loadEvolutionConfig\` 要求：该文件存在、\`signedBy\` 非空、\`addendumHash\` 与 \`r1-e4.json\` 当前内容的哈希一致、\`parentAddendumHash\` 与已签字 r1-e3 的哈希一致。附录、r1-e3 或 r1 签字后有任何改动，签字作废。

**签字之前不得执行首次真实提案者运行。**`;
  return `${head}\n${body}\n\n${DECISIONS}\n\n${SPIKE}\n\n${sign}\n`;
}

/** Checks every precondition, then writes r1-e4.json and the filled sign-off. Writes nothing when any check fails. */
export function freezeAddendumE4(p: AddendumE4Paths, opts: { force?: boolean } = {}): { hash: string; addendum: E4Addendum; e3Signed: boolean } {
  const problems: string[] = [];
  if (existsSync(p.signature) && opts.force !== true) {
    problems.push(`${p.signature} 已存在：覆盖 r1-e4.json 会使已有签字作废。确需重新冻结请加 --force（并重新签字）`);
  }
  let parentHash: string | null = null;
  if (!existsSync(p.e3)) {
    problems.push(`r1-e3.json 缺失：${p.e3}。r1-e4 绑定 r1-e3 的哈希；先运行 freeze-addendum（它又需要 r1.json，即先运行 freeze-ruler）`);
  } else {
    try {
      const e3 = JSON.parse(readFileSync(p.e3, "utf8")) as { id?: unknown };
      if (e3 === null || typeof e3 !== "object" || e3.id !== "r1-e3") throw new Error("id 不是 r1-e3");
      parentHash = addendumHash(e3 as Parameters<typeof addendumHash>[0]);
    } catch (e) {
      problems.push(`r1-e3.json 无法读取或不是合法的 r1-e3：${p.e3}（${(e as Error).message}）`);
    }
  }
  if (problems.length > 0 || parentHash === null) throw new AddendumE4Refusal(problems);

  const addendum = e4AddendumInitial(parentHash), hash = addendumHash(addendum), e3Signed = existsSync(p.e3Signature);
  for (const f of [p.out, p.signoff]) mkdirSync(dirname(f), { recursive: true });
  writeFileSync(p.out, `${JSON.stringify(addendum, null, 2)}\n`);
  writeFileSync(p.signoff, renderAddendumE4Signoff({ addendum, hash, e3Signed }));
  return { hash, addendum, e3Signed };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { hash, e3Signed } = freezeAddendumE4(defaultPaths(), { force: process.argv.includes("--force") });
    console.log(`r1-e4 written. addendumHash ${hash}${e3Signed ? "" : "\n注意：父 r1-e3 尚未签字。"}\n签字文件未创建：请阅读 docs/ruler/r1-e4-signoff.md，确认预算后由用户签字。`);
  } catch (e) {
    if (!(e instanceof AddendumE4Refusal)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}
