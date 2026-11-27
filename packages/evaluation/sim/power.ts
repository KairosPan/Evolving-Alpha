// The power table of design §17: "how large an effect, recognised in how many days" (S3, calibrated configuration).
import type { PowerRow } from "./scenarios-stat.ts";

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const fixed = (x: number, d = 3): string => x.toFixed(d);

const MODE_LABEL: Record<PowerRow["mode"], string> = { NO_REPLAY: "无回放（NO_REPLAY）", WITH_REPLAY: "有回放（WITH_REPLAY）" };

export function renderPowerTable(rows: readonly PowerRow[]): string {
  const lines = [
    "| 模式 | 每笔效应 | 每日差异信号 | 晋级概率 | 中位用时 | 拒绝（含 G1 否决） | 期满不足 |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...rows.map((r) => `| ${MODE_LABEL[r.mode]} | ${pct(r.deltaPerSignal)} | ${r.diffSignalsPerDay} | ${fixed(r.pPromote)} | ${r.medianDays === null ? "—" : `${r.medianDays} 天`} | ${fixed(r.pReject)} | ${fixed(r.pInsufficient)} |`),
  ];
  return [
    "## 功效表：多大的效应、多少天能认出来",
    "",
    "合成世界：一个打法、一个市场状态、每日 K = 2 个槽位、每日信号 Poisson(3)、10% 不可成交；现役真实期望 0，挑战者在被换掉的槽位上每笔多出\"每笔效应\"。",
    "\"每日差异信号\"是两边所选信号的对称差（每天平均几笔不同）。晋级概率是在最长期限内（无回放 120 个决策日；有回放为 G1 通过后 60 个前向决策日）被晋级的比例；中位用时只统计晋级的重复，单位是决策日。",
    "",
    ...lines,
    "",
    "读表说明：",
    "- 有回放模式在每日 2 个差异信号时，晋级概率在大效应处停在约 0.90，不随效应继续上升；拒绝列也停在约 0.10。这是 G2 有回放的设计使然，不是功效不足：前向段在每次可晋级的查看时都核对实际信号频率与成交率是否落在 G1 给出的 95% 预测区间内（区间按 10 个决策日算），不在就以 BEHAVIOR_MISMATCH 拒绝。差异信号多时第一次可晋级的查看（第 10 日）就会晋级，而第 10 日的观测窗口恰好等于区间所对应的长度，两项核对各约有 5% 的落空概率，合计约 1 − 0.95² ≈ 0.10 的真改进被拒（合成检定中这类拒绝绝大多数发生在第 10 日）。差异信号少时晋级发生在第 20、35 日，观测窗口长于 10 日、落空更少，上限因此更高（约 0.94–0.97）。",
    "- 有回放模式的拒绝列包含 G1 否决（验证段不显著、封存段方向不符、保守成本下为负），小效应下它是主要去向。",
    "- 无回放模式没有行为核对，大效应下晋级概率可以接近 1；代价是需要更长的观察（最短 20 个决策日）。",
    "",
  ].join("\n");
}
