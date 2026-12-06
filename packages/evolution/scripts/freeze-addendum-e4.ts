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

- (a) **价目表必须填写。** \`llm.prices\` 现为空对象；须由用户按 DeepSeek 官方价目页填入 \`deepseek-flash\` 的
  \`inputPerMTok\`、\`outputPerMTok\`、\`cacheReadPerMTok\`（单位与币种以价目页为准，附录按人民币计）。价目为空时 \`costOf\` 返回 null，
  \`--live-proposer\` 拒绝运行（\`LLM_NO_PRICE\`）。填写后 \`r1-e4.json\` 的哈希改变，须在填写完成后再签字。
- (b) **依赖审计。** 联网运行 \`npm --prefix apps/research-worker audit\`；位于 provider 字节路径上的 high 级公告
  （HTTP 客户端、SSE 解析器、YAML 加载器、ajv）必须修复后再做首次真实运行。
- (c) **market-store 移出 git 仓库。** \`--live-proposer\` 拒绝位于 git 工作树内的 store（worker 的 session 日志含模型文本，
  不得被误提交）；真实运行前把 market-store 放到任何仓库之外。
- (d) **r1 的绝对尾部筛查已改为账户层口径（规格修订 2026-11-28），带筛查的重新校准尚未完成。** 见 \`docs/ruler/r1-e3-signoff.md\`
  的 Open decision：\`w\` 的终值、真实量级下带筛查重跑 E2 与 S6、E3 演练的预注册重跑都还没做；在那之前启用提案的通过率未经校准。
- (e) **E4 演练的简报断言只在 20 个种子中的 5 个成立**（2026-11-28 尾部筛查修订后重跑；修订前为 4/20。更好者晋级 5/20；
  更差者淘汰 20/20；verify 20/20；经 \`GLOBAL_OBSERVATION\` 顺延 14/20，修订前 11/20）。演练的 G1 功效远低于 E2 功效表
  （验证段 150 天对 550 天）。固定种子上简报断言仍成立，未做任何调参。新筛查下启用提案通过 G1 并晋级后占住作用域，修订前出现的
  \`REVIVAL_SCAN\` 提案在固定种子上不再出现（20 个种子中 9 → 6 个出现）；按裁决，它从固定种子的覆盖性检查中移除，复活扫描改由
  \`slow-loop.test.ts\` 经 stepDay 的确定性测试覆盖。
  详见 \`docs/calibration/drill-sweeps.md\` 的 2026-11-28 一节。
- (f) **首次真实运行时核对 DeepSeek 缓存命中 token 的口径。** 若 \`/anthropic\` 端点的 \`input_tokens\` 并未排除缓存命中，
  \`costOf\` 会把命中部分重复计价（高估成本，向安全方向失败）。需对照官方账单核对。

在 (a)–(c) 完成前不得执行首次真实提案者运行；(d)、(e) 是对结果可信度的前提，由用户裁定。`;

const DECISIONS = `## 决定说明（决定 1、8、9、10、11、12）

取自 E4 计划"本计划替设计做的决定"（\`docs/superpowers/plans/2026-11-27-e4-full-slow-loop.md\`）。带"签字"的是决定 1 与 11；其余是行为约定，列出供知情，可被用户推翻（推翻即改代码或改附录，并重新验证）。

- **决定 1（复杂度预算，签字）**：启用打法 ≤ 8，单个打法的比较叶子 ≤ 10，提示词 ≤ 8,000 字（E5 使用）。超出预算的 \`predicate_add\` 必须在同一 diff 中带 \`removeIndex\`；\`playbook_activate\` 超出时 \`VETO\`，由减法扫描腾位。
- **决定 8（给提案者的档案）**：只含算子、diff、假设、到达的闸门、结论与原因码；隐藏角色上算出的数字（G1 统计、登记后的前向统计）一律剥离。
- **决定 9（提案者触发）**：每周日运行；另有三种事件触发——可见数据上新出现的亏损聚类（同打法、同状态、同标签最近 ≥ 5 个、均值 ≤ −2%）、新的监控触发、生态位空行；两次运行至少相隔 3 个交易日。
- **决定 10（单轮上限）**：8 个模型 step、16 次工具调用、每次响应 8,192 token、300 秒、至多 5 个提案；provider 重试 0。
- **决定 11（LLM 日预算，签字）**：建议 ¥10/日，价目表在签字时按官方价目页填入；E4 只有提案者消耗它，超限即跳过本次运行。
- **决定 12（服务端模型标识）**：先核实 rc.2 能否取得；取不到时记为 \`null\` 并在附录中写明限制（\`docs/dsh-integration.md\` 第 6 节允许）。结论见下一节：取不到，\`responseModels\` 为 \`null\`。`;

const SPIKE = `## SPIKE 结论（\`apps/research-worker/proposer/SPIKE.md\`，dsh 0.2.0-rc.2，未使用密钥、未发起任何 provider 请求）

1. **\`ctx.on("*")\` 不触发**：Cordis 没有通配事件；会话事件走 \`ctx.on("session/event", …)\`。
2. **服务端模型标识取不到，\`responseModels\` 记 \`null\`（决定 12）**：\`request/context.model\` 与 \`assistant/message.message.source.model\` 都是请求的模型；DeepSeek 适配器丢弃了 provider 返回的 \`message.model\`。附录因此记录此限制。
3. **\`step_end\` 的 usage 字段**：\`inputTokens\`、\`outputTokens\`（含推理）、\`cacheReadTokens\`（可选）、\`cacheWriteTokens\`（可选）、\`totalTokens\`；\`reasoningTokens\` 在 rc.2 从不设置。任一 attempt 无 usage 时该 step 无 usage，worker 写 \`usageComplete: false\`，成本视为未知。\`inputTokens\` 是否排除缓存命中无法在无密钥时观察到，见待办 (f)。
4. **\`concludeTurn\` 与 \`frontend/harness\` 行为一致**：提交工具调用后该 turn 以 \`completed\` 结束，不再请求模型 step。
5. 其他：\`turn_end\` 的错误文本被丢弃，stderr 只保留固定代码；profile 树不含 \`dsh-base\`，session log、package inventory 上传、shell、fs、web、MCP 与插件管理均不加载。`;

/** The template's field values come from e4AddendumInitial itself (final review minor), never a second literal copy. */
const T4: E4Addendum = e4AddendumInitial("template");

export function renderAddendumE4Signoff(e: { addendum: E4Addendum; hash: string; e3Signed: boolean } | null): string {
  const status = e === null
    ? "TEMPLATE（尚未生成；运行 `npm run freeze-addendum-e4` 后填入哈希与字段）"
    : "附录已生成，等待用户填入价目表并签字";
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
| llm.prices | \`{}\`（签字时由用户按官方价目页填入） |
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
    console.log(`r1-e4 written. addendumHash ${hash}${e3Signed ? "" : "\n注意：父 r1-e3 尚未签字。"}\n签字文件未创建：请阅读 docs/ruler/r1-e4-signoff.md，填入 prices 后由用户签字。`);
  } catch (e) {
    if (!(e instanceof AddendumE4Refusal)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}
