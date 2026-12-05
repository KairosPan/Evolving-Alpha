工程报告：合成检定，不含任何真实打法结果

# r1 统计尺子校准报告

- 档位：full（重复次数：S1=10000; S1_literal=1000; S2=2000; S3=2000; S4=2000; S5=200; S5_days=5000; S6=1000; S10=5000; S11=2000）
- 场景种子：S1=1000000; S2=2000000; S3=3000000; S4=4000000; S5=5000000; S6=6000000; S7=7000000; S8=8000000; S9=9000000; S10=10000000; S11=11000000; S12=12000000；第 i 次重复用 种子 + i。
- 校准只用合成数据；未读取任何打法结果、验证段或封存段。流程固定：S5 监控 z → S5 观察期 alpha → S1/S2 的 G1 alpha 与 NO_REPLAY alpha → S6 的 halfLifeSignals / shrinkStrength → 全部重跑。
- **跟随 2026-11-28 尾部筛查修订第 8 节第 7–11 步**（`docs/superpowers/specs/2026-11-28-tail-screen-revision.md`）：`w`（`screens.playbookWeightCap`）按第 4.1 节预登记口径定为 7.5%（`docs/calibration/w-decision.md`），配比 `shareCap` 相应为 0.25；**所有 E2 场景带 r1 第 8.6 节筛查运行**，不再按通过处理——对版本对手（S1–S3、S8、S10、S11 的 G1/G2）用相对口径（尾部、回撤、受阻份额，按所选信号计），对现金（S9）用账户层绝对口径。筛查只会减少晋级，所以误晋级上限不会因此变差，变的是功效表。量级来源见下节。
- **观察期网格两次扩展（事后，不是预先登记的网格）**：
  - 第 1 轮（原流程，第 5 日起即可回滚）：alpha 0.10 / 0.08 / 0.06 / 0.04 / 0.03 / 0.02 → 0.0124 / 0.0111 / 0.0098 / 0.0081 / 0.0071 / 0.0060，全部不过。
  - 控制者裁决 1：观察期回滚从第 10 个对齐日起才可判定（`observation.minLookDays = 10`，查看日 10/15/20；不改 Newey–West 与其他闸门），网格改为 0.10 / 0.05 / 0.02 / 0.01 / 0.005 → 0.00913 / 0.00672 / 0.00449 / 0.00341 / 0.00258，全部不过。
  - 控制者裁决 2：网格再向下扩展 0.003 / 0.002 / 0.001 → 0.00212（不过）/ 0.00185（通过，选定 0.002）。本报告的校准步骤即按扩展后的完整网格重跑。
- **S4 的代价**：植入每笔 −2% 的负效应并强制晋级后，20 日观察期内被回滚的概率从第 1 轮初值下的 0.539（中位第 10 日）降到现在的 0.109（中位第 15 日）。观察期已经很难抓住晋级后的退化，晋级后的风险主要由滚动监控（z = 2.326）承担。
- **名义 alpha 与实际误回滚**：观察期名义 alpha = 0.002，但零效应下每个 20 日观察期的实际误回滚率是 0.035（S4 δ = 0）。原因是短样本（n = 10–20、滞后 4）的 Newey–West z 远比正态厚尾，O'Brien–Fleming 边界按正态给出，名义值严重低估了实际误触发；这里的 alpha 只是一个刻度旋钮，不能按字面解读。

## 发生器量级

- signalSd = 0.0710905308156，sameDayRho = 0.158045558215，tailDf = 7
- 来源：开发段参考池（强势组合按标准参考交易的次日净收益，只用 DEV 角色的信号日）。
- 估计自 /Users/pan/Desktop/self-evolve/market-store-tushare（数据集 99898f31d72419764900f7793ec5820e09ab3b4873e9b29a534dd010e08dbfc5），开发段信号日 419 个。

## 第 1 步：初值下的全部场景

| 场景 | 种子 | 重复次数 | 通过 | 指标 |
|---|---:|---:|:---:|---|
| S1 | 1000000 | 10000 | 是 | noReplayRate=0.0268; withReplayRate=0.0136; g1PassRate=0.0244; limit=0.054359; literalPromotions=0; literalReps=1000 |
| S2 | 2000000 | 2000 | 是 | P1=0.0125; P2=0.0075; P3=0.005; P4=0.004; P5=0.0035; P6=0.0025; P7=0.003; P8=0.0015; expectedFalsePerQuarter=0.474; limit=0.5; proposals=16000 |
| S3 | 3000000 | 2000 | 是 | worstMonotoneDrop=-0.018; slack=0.02; rows=24 |
| S4 | 4000000 | 2000 | 是 | rollback@0=0.1735; medianDays@0=10; rollback@-0.005=0.2245; medianDays@-0.005=10; rollback@-0.01=0.2795; medianDays@-0.01=10; rollback@-0.02=0.427; medianDays@-0.02=10 |
| S5 | 5000000 | 200 | **否** | limit=0.002; proxyRate=0.004711; proxyTriggers=4308; proxyArmedDays=914537; adaptiveRate=0.004572; adaptiveTriggers=4191; adaptiveArmedDays=916711; cashRate=0.004867; cashTriggers=4439; cashArmedDays=912052; observationRate=0.009172; observationTriggers=8610; observationArmedDays=938715 |
| S6 | 6000000 | 1000 | **否** | successRate=0.627; closeWithinRate=0.742; reopenWithinRate=0.877; openAtFlipRate=0.997; closedAtSecondFlipRate=0.959; medianCloseLag=32; medianReopenLag=24; within=40; minSuccess=0.9 |
| S7 | 7000000 | 1 | 是 | rolledBack=B; rollbackEffectiveDay=115; seriesEqualAfterRollback=yes; differedWhileLive=yes |
| S8 | 8000000 | 1 | 是 | inputsAndDecisionsEqual=yes; staleDiffers=yes; wrongRelabelDetected=yes; days=100; verdict=PROMOTE; reason=BOUNDARY_CROSSED; look=20 |
| S9 | 9000000 | 1 | 是 | oneWordSignals=930; oneWordFilled=0; oneWordUnfillable=930; allDayScoresZero=yes; gateDays=120; everPromoted=no; controlPromoted=yes; finalVerdict=INSUFFICIENT; peekAborted=yes; peekLedgerLeft=no |
| S10 | 10000000 | 5000 | 是 | promote@0=0.0266; promote@0.01=0.0036; promote@-0.02=0.5328; limitNull=0.056164; limitPositive=0.05 |
| S11 | 11000000 | 2000 | 是 | promotions=0; pausedShare=1; rejects=0; insufficient=0; minPausedShare=0.95 |
| S12 | 12000000 | 1 | 是 | signals=2; sumR=0.03; days=2; sentinelTag=absent |

## 校准步骤

| 参数 | 依据场景 | 依次尝试 | 选定 |
|---|---|---|---|
| stats.monitor.z | S5 | 1.645 → 1.96 → 2.326 | 2.326 |
| stats.observation.alpha | S5 | 0.1 → 0.05 → 0.02 → 0.01 → 0.005 → 0.003 → 0.002 | 0.002 |
| allocation.halfLifeSignals+allocation.shrinkStrength | S6 | halfLifeSignals=40,shrinkStrength=10 → halfLifeSignals=30,shrinkStrength=10 → halfLifeSignals=20,shrinkStrength=10 | halfLifeSignals=20,shrinkStrength=10 |

每次尝试的判定指标：

- stats.monitor.z = 1.645：proxyRate=0.004709, adaptiveRate=0.004571, cashRate=0.004867（不过）
- stats.monitor.z = 1.96：proxyRate=0.002926, adaptiveRate=0.00289, cashRate=0.00306（不过）
- stats.monitor.z = 2.326：proxyRate=0.001697, adaptiveRate=0.001614, cashRate=0.001666（通过）
- stats.observation.alpha = 0.1：observationRate=0.009172, observationTriggers=8610, observationArmedDays=938715（不过）
- stats.observation.alpha = 0.05：observationRate=0.006763, observationTriggers=6475, observationArmedDays=957460（不过）
- stats.observation.alpha = 0.02：observationRate=0.004611, observationTriggers=4485, observationArmedDays=972725（不过）
- stats.observation.alpha = 0.01：observationRate=0.003497, observationTriggers=3426, observationArmedDays=979620（不过）
- stats.observation.alpha = 0.005：observationRate=0.002661, observationTriggers=2620, observationArmedDays=984760（不过）
- stats.observation.alpha = 0.003：observationRate=0.002209, observationTriggers=2182, observationArmedDays=987565（不过）
- stats.observation.alpha = 0.002：observationRate=0.00192, observationTriggers=1899, observationArmedDays=989185（通过）
- allocation.halfLifeSignals+allocation.shrinkStrength = halfLifeSignals=40,shrinkStrength=10：successRate=0.627, closeWithinRate=0.742, reopenWithinRate=0.877（不过）
- allocation.halfLifeSignals+allocation.shrinkStrength = halfLifeSignals=30,shrinkStrength=10：successRate=0.784, closeWithinRate=0.867, reopenWithinRate=0.92（不过）
- allocation.halfLifeSignals+allocation.shrinkStrength = halfLifeSignals=20,shrinkStrength=10：successRate=0.932, closeWithinRate=0.963, reopenWithinRate=0.977（通过）

## 初值与校准值的对照

| 参数 | 初值 | 校准值 |
|---|---|---|
| allocation.halfLifeSignals | 40 | 20 |
| stats.monitor.z | 1.64485362695 | 2.326 |
| stats.observation.alpha | 0.1 | 0.002 |

## 第 6 步：校准值下重跑全部十二个场景

| 场景 | 种子 | 重复次数 | 通过 | 指标 |
|---|---:|---:|:---:|---|
| S1 | 1000000 | 10000 | 是 | noReplayRate=0.0268; withReplayRate=0.0136; g1PassRate=0.0244; limit=0.054359; literalPromotions=0; literalReps=1000 |
| S2 | 2000000 | 2000 | 是 | P1=0.0125; P2=0.0075; P3=0.005; P4=0.004; P5=0.0035; P6=0.0025; P7=0.003; P8=0.0015; expectedFalsePerQuarter=0.474; limit=0.5; proposals=16000 |
| S3 | 3000000 | 2000 | 是 | worstMonotoneDrop=-0.018; slack=0.02; rows=24 |
| S4 | 4000000 | 2000 | 是 | rollback@0=0.035; medianDays@0=15; rollback@-0.005=0.0465; medianDays@-0.005=15; rollback@-0.01=0.0655; medianDays@-0.01=15; rollback@-0.02=0.109; medianDays@-0.02=15 |
| S5 | 5000000 | 200 | 是 | limit=0.002; proxyRate=0.001697; proxyTriggers=1638; proxyArmedDays=965177; adaptiveRate=0.001614; adaptiveTriggers=1560; adaptiveArmedDays=966614; cashRate=0.001666; cashTriggers=1609; cashArmedDays=965709; observationRate=0.00192; observationTriggers=1899; observationArmedDays=989185 |
| S6 | 6000000 | 1000 | 是 | successRate=0.932; closeWithinRate=0.963; reopenWithinRate=0.977; openAtFlipRate=0.994; closedAtSecondFlipRate=0.995; medianCloseLag=21; medianReopenLag=19; within=40; minSuccess=0.9 |
| S7 | 7000000 | 1 | 是 | rolledBack=B; rollbackEffectiveDay=115; seriesEqualAfterRollback=yes; differedWhileLive=yes |
| S8 | 8000000 | 1 | 是 | inputsAndDecisionsEqual=yes; staleDiffers=yes; wrongRelabelDetected=yes; days=100; verdict=PROMOTE; reason=BOUNDARY_CROSSED; look=20 |
| S9 | 9000000 | 1 | 是 | oneWordSignals=930; oneWordFilled=0; oneWordUnfillable=930; allDayScoresZero=yes; gateDays=120; everPromoted=no; controlPromoted=yes; finalVerdict=INSUFFICIENT; peekAborted=yes; peekLedgerLeft=no |
| S10 | 10000000 | 5000 | 是 | promote@0=0.0266; promote@0.01=0.0036; promote@-0.02=0.5328; limitNull=0.056164; limitPositive=0.05 |
| S11 | 11000000 | 2000 | 是 | promotions=0; pausedShare=1; rejects=0; insufficient=0; minPausedShare=0.95 |
| S12 | 12000000 | 1 | 是 | signals=2; sumR=0.03; days=2; sentinelTag=absent |

allPass: true
