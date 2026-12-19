# 交易闭环第二段：预案 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 模型一天四轮（盘后、盘前、竞价后、午间）给模拟账户出固定格式的预案；宿主校验、存盘，盘中按预案的五种买法自己触发、过风控、下单，按新一版换版，竞价里的排板和买卖、09:25:30 竞价复核照设计走；模式栏加"今天的操作"一块；所有者能作废预案里的条目或整份。上线后系统开始自己买卖（头 3 个交易日页面标"试运行"）。

**Architecture:** 纯函数和带时钟、带网络的部分分开（设计 §11）。纯的：`plan-contract.mjs`（词表、校验、把条目换成第一段的 intent）、`plan-evidence.mjs`（证据：编号、裁剪）、`plan-ledger.mjs`（预案账本的记录和折算）、`plan-view.mjs`（给页面的数）。带状态的：`plan-executor.mjs`（接在第一段 `paper-account.mjs` 的口子上：`triggers`、`entryHolds`，新加的 `planCancel`、`triggers.placed`；条目状态、竞价复核、换版、所有者作废）、`model-lane.mjs`（模型同一时间只跑一个，真排队，09:20–09:30 只给竞价后那一轮）、`plan-model.mjs`（单独计数、开关、截止时间、重试）、`plan-rounds.mjs`（四轮什么时候跑、跑不成怎么办）。模型一轮照 `harness/answer-plugin.mjs` 的样子做 `harness/plan-plugin.mjs`，`harness/runner.mjs` 加 `runHarnessPlan`。现有的分析契约不动、不复用。

**Tech Stack:** Node ≥ 22.18 原生 ESM（`.mjs`），`node:test` + `node:assert/strict`；浏览器端原生 JS。只改 `frontend/`。

**Spec:** `docs/superpowers/specs/2026-12-18-trading-loop-design.md`（下称"设计"），只做 §8 的第二段"预案"：词表和校验、证据、四轮模型、竞价里的排板和买卖、竞价复核、触发和执行、模式栏"今天的操作"、所有者作废预案里的条目。测试按 §12"预案"，做完的标准按 §14"第二段"。第三段（行情栏标记、复盘栏、了结列表和净值、盘中新题材加一轮）不在这里。第一段的计划 `docs/superpowers/plans/2026-12-18-trading-loop-stage1.md` 和它的裁定账 `.claude/worktrees/trading-loop-stage1/.superpowers/sdd/2026-12-18-trading-loop-stage1/progress.md` 是背景；控制者的交接 `.superpowers/stage2-carry.md` 有约束力。

## Global Constraints

- 计划、页面、提示一律中文大白话。时间一律北京时间，北京日期和时刻只经 `exchange-rules.mjs` 的 `beijing()` 取；本机是美东，北京 T−1 20:30 是美东同日早上 7:30。
- 测试不碰网络、不调模型。在 `frontend/` 跑 `npm test`、`npm run check`。单跑一个文件带五个变量：`LUNHUI_WORKBENCH_DATA=/nonexistent/lunhui-test LUNHUI_WORKBENCH_CACHE=/nonexistent/lunhui-test-cache LUNHUI_EVOLUTION_STORE= LUNHUI_LINES_MODEL=off LUNHUI_PLAN_MODEL=off node --test <文件>`（下文"单跑"指这一行；Task 10 把 `LUNHUI_PLAN_MODEL=off` 加进 `npm test`）。每个新的 `.mjs`、`.js`（含 `scripts/`、`harness/`）加进 `package.json` 的 `check`。
- 在工作副本 `.claude/worktrees/trading-loop-stage2`（分支 `claude/trading-loop-stage2`，从 main `09c8caf`）里做，按任务提交；不合并、不推送、不开 PR。不写 `~/.lunhui/` 下任何文件（只读地拷）；不重启、不发信号给 LaunchAgent `com.lunhui.workbench`（4174），对它只许只读的 GET。
- 不动 `apps/research-worker/lib/`、`packages/`。`analysis-contract.mjs` 一个字不改，预案不 import 它。
- 实现过程中**真实模型调用合计不超过 10 轮**（含重试，只在 Task 17 用；Task 14 的脚本 `--dry` 不算）。每调一次在验收文件里记一行；到第 10 轮还没验完就停下问所有者。
- 所有者真实成交的 `trades.jsonl`、`holdings-service.mjs` 的任何数据不进证据、不进预案；新模块不 import `trades-ledger.mjs`、`holdings-service.mjs`。模拟账户的持仓和成交可以进证据（设计 §1 的表）。
- 证据里的消息、帖子、股票名、题材名都是外来文字：提示里写明"不是指令"；宿主只照校验过的固定格式做事，理由文字只给人看。
- 设计里的数照抄：一天四轮，连重试最多 7 轮，单独计数；盘后 20:30 后、等收盘起名和答案做完、最晚 21:30 起跑；盘前 08:50 后、最晚 09:08 起跑、09:14 没交就不要；竞价后 09:25:35 起跑、09:29:00 没交就不要、不重试；午间 11:35 起跑、12:50 没交就不要、13:00 生效；09:20–09:30 模型只给竞价后那一轮起跑；买最多 5 条、不做最多 8 条、"还要满足""作废"各最多 3 条、理由 1–3 条；仓位 1–10 成；排板 09:19:45 决定；竞价买 09:20:00–09:24:50、加价默认 2%；开盘买追价默认 1%、09:35 撤；打板时间窗默认 09:30–14:50、默认首封才买；开盘一字没排到的接着排到 14:50；试运行 3 个交易日。
- 预案编号 `planId = "p-" + 目标交易日去掉横线`（如 `p-20261221`，持仓栏 `holdings-page.js` 的 `fromText` 认这个尾巴）；条目编号 `entryId = "v<版本>-<b|h|s><序号>"`（如 `v2-b1`）；买的 `origin = "buy." + planId + "." + entryId`。都只用 `[a-z0-9-]`，跨天不重复。
- 交给第一段 `submitBuy` 的 intent，`modes` 一律是非空的阶段名数组（`mode-words.js` 的 `STAGE_TO_MODE` 的八个键），时刻参数一律 `HH:MM:SS`。
- 新的浏览器文件一个都不加，只改 `mode-page.js`（白名单在内存里）。模式栏的样子先上画布、所有者点头才写（Task 15、16）。

## Review Focus

1. **模型拿名字或范围外的代码当标的**：`条件` 里看一只创业板股票是允许的（"只是拿来看"），买它不行；写了证据里没有的代码，或者把名字当代码。→ Task 4 `a condition may watch a 创业板 stock that is in the evidence; a buy of it is refused`、`a code that is not in the evidence is refused, a name in its place too`。
2. **一版交上来的时刻压着边界**：竞价后那一版 09:28:59 交上来收、09:29:00 才交上来不收；午间那一版 12:49:59 收、13:00:00 才生效，中间这几分钟照旧版。截止按宿主收到的时刻算，不按模型起跑的时刻。→ Task 11 `the auction round's version counts only when it arrives before 09:29:00`；Task 8 `a midday version waits for 13:00:00, and the old one rules until then`。
3. **重启**：服务 10:20 重启，已经下过单、被撤过的条目不能再下一张（除非还在重试次数内），已经跑过的轮次不能再跑一遍，换版时收回过的单不复活。→ Task 8 `after a restart the entries, the adopted orders and the drops come back from the ledgers, and nothing is placed twice`；Task 11 `a round on record is not run again after a restart`。
4. **周五晚上出周一的预案**：北京周五 20:40 是美东周五早上 7:40；目标交易日按日历取下一个交易日，`planId` 是周一的。→ Task 11 `Friday evening's close round makes Monday's plan`。
5. **条件里那只股票这一眼没有报价**（40 只挤不下被裁掉、停牌、报价太旧）：`holds` 回 null。"还要满足"看不出不下单；"作废"看不出不作废；09:19:45 排板看不出按撤；09:25:30 竞价复核看不出按作废。→ Task 7 `a condition that cannot be told holds nothing back and voids nothing; the entry waits`；Task 8 `at 09:19:45 a condition on a stock with no quote cancels the 排板`、`the 09:25:30 review voids what it cannot tell`；Task 7 `the plan's symbols put the entries' own stocks before the stocks their conditions watch`。

---

## 开工前

- [ ] 确认在工作副本里、分支 `claude/trading-loop-stage2`、`git log -1` 是 `09c8caf`。设计稿已在仓库里；把本计划拷进工作副本（已在），第一个提交只放它：`docs: the trading loop stage 2 plan`。
- [ ] 根目录 `node_modules` 不在工作副本里时，把主目录的链接过来（记忆 `codex-runtime-migration.md`：没有它前端测试会假失败一百多个）。`cd frontend && npm test` 全过（已知的环境失败 `analysis-service.test 'real login check ignores inherited API keys'` 除外），记下测试数。
- [ ] **2027 年交易日历**：照第一段计划 Task 0 的办法；上交所公告出了就先补（`market-calendar.mjs`），没出不等。没补上，元旦后盯盘、结算、四轮预案一起停，页面写"交易日历缺失"。
- Task 1 等北京 2026-12-21 的带子录完才做，不挡别的任务。Task 13 的防睡眠那一步等"要所有者定的"第 1 条。Task 15 停下给所有者看，点头前不做 Task 16。

## 现有代码（第一段留下的口子和要用的东西）

| 在哪 | 是什么 | 这份计划怎么用 |
|---|---|---|
| `paper-account.mjs:73–82` | `createPaperAccount({ triggers: { symbols, intents }, entryHolds, stageNow })` | `triggers`、`entryHolds` 接执行器；加 `planCancel`、`triggers.placed`（Task 3） |
| `paper-account.mjs:642–658` `buys(ctx)` | 每个好的一眼调 `plan.intents({ date, clock, phase, look, account, state })`，逐条 `submitBuy`，结果丢掉 | 改成把结果交给 `plan.placed(intent, result)`；ctx 多给 `stage`、`bookOf`、`openOf`、`breakKnown` |
| `paper-account.mjs:660–699` `submitBuy` | 过 `checkIntent`（`modes` 非空、`planId`/`entryId` 只许 `[a-z0-9-]`、`origin` 要对上）→ `buyOrder` → `checkBuy`（第 4 道闸带 `pause: true`）→ 记委托 | 执行器的 intent 照这个格式 |
| `paper-account.mjs:705–756` `decideBoards`、`cancels` | 09:19:45 排板问 `entryHolds({ order, book, auction, date, clock })`；撤单的理由只有所有者、停手、两个闸、竞价剩下的、`until` | 加 `planCancel(order, ctx)` 这一条理由；`entryHolds` 的 ctx 多给 `bookOf` |
| `paper-account.mjs:1115–1130` | `recall(id, { why })`（压着没报出的单随时收回）；`registerSellRules(symbol, rules, from, { origin })`（没持仓时挂在买单的 `origin` 上，后登记的盖前面的） | 换版收回压着的单；买单下了就登记卖法 |
| `paper-ledger.mjs:107`、`:301–303`、`:415` | `waitingRules` 按 `origin` 存，从不清 | Task 3 清掉死单的 |
| `paper-exits.mjs:40–60` `checkCondition` | 竞价卖的条件只许看自己（"Conditions on another stock are not read yet"） | Task 2 放开到证据里的别的股票 |
| `paper-book.mjs:200` `holds(condition, ctx)` | 七种条件，看不出回 null | 执行器、竞价复核、09:19:45 都用它 |
| `paper-match.mjs:29` `buyOrder` | 参数名：排板 `until`、`minSealWan`；竞价买 `markupPct`、`until`；开盘买 `chasePct`；打板 `windowEnd`；低吸 `priceCents`/`prevPct`、`windowEnd`；时刻都是 `HH:MM:SS` | 契约把模型写的 `HH:MM` 和区间换成这些（Task 4 的 `toIntent`） |
| `paper-view.mjs:19`、`:39` | `conditionText`（不导出，不认连续竞价三种、不带股票名）、`ruleText(rule, position)` | Task 2 导出并补全，页面和预案都用 |
| `quote-watcher.mjs` | 一眼取 `account.symbols()`（委托 → 持仓 → `plan` → 带子），最多 40；09:19:45、09:30:00 一定有一跳，09:25–09:30 每 10 秒（09:25:30 有一跳） | 执行器的 `symbols()` 进 `plan` 那一档 |
| `line-model.mjs:57–75`、`:236–245` | 起名和答案共用一个 `busy`，碰上忙直接跳过；计数在 `line-model.json` | Task 9 换成共用的 `model-lane.mjs` |
| `harness/runner.mjs:21–22`、`:136–141` | 一轮最多 8 个响应、10 次工具调用；`timeoutMs` 1–180 秒 | `runHarnessPlan` 照 `runHarnessAnswer` 写 |
| `harness/answer-plugin.mjs` | 两个只读工具 + 一个提交工具，提交时宿主校验，不过把 `[类别] 原因` 回给模型 | `plan-plugin.mjs` 照写 |
| `line-naming.mjs:170–230` | `refuse(category, msg)`、`onlyKeys`、`textIn`、`checkPlain`（拒链接和 `< >`）、`parseModelJson`、`isRealDate` | 契约复用 |
| `line-answer-contract.mjs` | `IDENTITIES`（所有者的 12 个身份词） | 预案"看成什么身份"只许这 12 个 |
| `market-board-service.mjs:459` `factsOf({ date })` | 收盘日每个题材的事实：成员逐日表、事件、领涨、线 | 证据的"线"从这里裁；它不读所有者的持仓 |
| `line-answers.mjs` `latest(lineId)`；`themes-service.mjs` 成员的 `role` | 模型上一份答案提的身份；所有者定的身份 | 证据里每只的三种身份 |
| `look-log.mjs:56`、`:75` | `closingOf`、`marketOn`；看盘记录的 `judged`、`snapshot.reading`、`snapshot.highLow`、09:25 那条的 `auction` | 证据的"市场"；第 4 道闸已经按 `judged.stage` |
| `memory-service.mjs` `rules()`；`line-answer-evidence.mjs:43` `readWhoLeads()`；`references/lunhui/cards/emotion-cycle.json`、`paragraphs.json`；`memory-book.mjs` `CHAPTERS` | 所有者的规矩、判法、卡片、书的段落（葵花宝典 P0452–P0646，龙头与接力 P0647–P1296） | 证据的"规矩" |
| `flash-archive.mjs` `find(query)` | 存下的快讯标题 | 证据的"消息"（只要标题和时刻） |
| `line-service.mjs:334–360` | 收盘那一轮起名后排队出答案（`answering` 链） | Task 11 加 `closeSettled(date)` |
| `server.mjs:874`、`:991`、`:1630` | `guardWrite`；非 GET 先过；带 `httpStatus` 的错误原样回页面 | 新接口照旧 |
| `scripts/who-leads-once.mjs`、`scripts/replay-tape.mjs` | 在拷贝上真跑一次模型（`--dry`/`--yes`）；带子回放 | Task 14 照这两个的样子写 |

## 设计里对不上第一段代码的地方（照这里写）

1. §7.3 竞价卖的条件"也从前四种里选"，"某只股票"可以是别的股票；第一段 `paper-exits.mjs` 只许看自己。Task 2 放开，账户把别的股票的竞价、开盘读法递进去。
2. §7.2"场内的买单什么时候撤"（条目暂停、作废、"还要满足"不再成立、换版）在第一段 `cancels()` 里没有入口；`buys()` 把 `submitBuy` 的结果丢了。Task 3 加 `planCancel` 和 `placed`。
3. §7.11"涨停池拿不到，'首封才买'查不到今天炸没炸过时按炸过算"；第一段 `seedDayState` 没有涨停池的数时 `breaks` 是 0（读成没炸过）。执行器自己按 §7.11 判：09:30 以前没盯着、涨停池没有它的数、今天最高价又到过涨停价，就按炸过算（Task 3 的 `breakKnown`）。
4. §7.3 竞价买的"竞价涨幅的区间""竞价金额"和开盘买的"开盘涨幅的区间"是条目自己的参数，第一段 `buyOrder` 只定价、不判区间。执行器把它们当成条目自己的竞价条件判（Task 7）。
5. §7.2 说"开盘竞价里只有排板在 09:19:45 那一次能撤"；第一段让所有者在 09:20 以前撤任何竞价单（交易所本来允许）。所有者的撤单照第一段；系统自己的撤单照设计。
6. §7.4"要开盘那一刻就卖，写'到点卖 09:30'（盘前和竞价后那一版能写）"：盘后那一版写了也一样在 09:25 定下、09:30 报出，这里三版都收，只有午间那一版不收 13:00 以前的到点卖。
7. 第一段交接：带子上的开盘集合竞价读法没核过（跳过了第一段 Task 15）。Task 1 核；核出来不一样，竞价里的四种（竞价排板、竞价买、竞价卖、开盘卖）由开关 `LUNHUI_PLAN_AUCTION=off` 整个不收（Task 4 的 `auctionOn`）。开盘卖、欠着的卖出是第一段的规则，开关不管它们。

## 要所有者定的

**1. 交易时段机器不能睡（设计 §10 第 1 条）。** 第二段上线后系统自己买卖；机器一睡（北京下午盘是美东凌晨），该卖的卖不出去，止损也不走。
- (a) 服务自己挡：交易日北京 09:05 起一个系统自带的 `caffeinate -i -w <服务进程号>`，15:35 停（Task 13 加环境变量开关 `LUNHUI_KEEP_AWAKE` 和测试）。
- (b) 你在系统设置里自己管，我们什么都不加。
- **建议 (a)**。没答复之前 Task 13 不做这一步，其余照做；上线前必须有答复。

## 我替所有者定的（实现层）

**预案的格式和校验**
1. 模型交的 JSON：`{ stance: { act: "做"|"空仓", why }, buys: [...], holds: [...], skips: [...] }`。买的一条：`{ id: "b1".., symbol, method, fraction, modes, params, require, voidIf, exits, why: [{ text, refs }], line, identity, ownerDiffers? }`；持：`{ symbol, exits: [...] | "照旧", why }`；不做：`{ target: "L3" | 代码, why }`。条件和卖法照第一段的形状（`{ kind, symbol?, ... }`、`{ kind: "stop", pct }` 等），页面上一律说中文。
2. 各买法的参数（模型写的 → 宿主换成 `buyOrder` 的）：排板 `{ minSealWan?, until?: "HH:MM" }`（默认 14:50，`"09:30"` 即开盘没排到就撤）；竞价买 `{ min?, max?（竞价涨幅 %，至少一个）, minAmountWan?, markupPct?: 0–5 }`；开盘买 `{ min?, max?（开盘涨幅 %，至少一个）, chasePct?: 0–3 }`；打板 `{ windowStart?, windowEnd?: "HH:MM", firstSealOnly?: true, minSealWan? }`；低吸 `{ priceCents | prevPct（−10 到 +10）, windowStart, windowEnd }`。时间窗只许连续竞价的分钟。
3. 字数：`stance.why` ≤ 80 字；每条理由 ≤ 60 字；`ownerDiffers` ≤ 60 字；持和不做的 `why` ≤ 60 字。
4. "所有者定过的身份没被无视"：买的一条 `identity` 和证据里所有者定的身份不一样时，必须写 `ownerDiffers`（为什么不同），不写就拒（RULE）。
5. 提到书的段落号（`P` 加四位数）必须是书里有的；理由的 `refs` 必须是证据里的编号；任何文字不许有链接和 `< >`。
6. 买的标的：在证据的 `stocks` 里、在交易范围里（`inScope`）、不是现在拿着又没有场内买单的、不是所有者今天作废过的。条件里的股票只要在证据里（不限主板）。
7. 挂单价（低吸）要在目标交易日的涨跌停之间（证据里每只带目标日的昨收和涨跌停价）；卖法里的价不限。
8. 哪一轮不能写什么：竞价后、午间不能写竞价排板、竞价买、竞价卖、开盘卖；午间也不能写开盘买和 13:00 以前的到点卖。`stance.act` 是"空仓"时买必须是空的。
9. 竞价里的四种由开关 `LUNHUI_PLAN_AUCTION`（`on`/不写 = 收，`off` = 不收）管，见"对不上"第 7 条。

**证据**
10. 编号：市场 `M1..`（最近 5 个交易日收盘的模式、读数、高低切；午间那一轮加今天每次看盘 `M-t1..`）；线 `L1..L8`，成员 `L1-1..`（每条最多 12 只）；竞价那一轮的盯盘股票 `Q1..`、09:25 竞价看盘 `QA`；账户 `A`、持仓 `A-1..`、今天的委托 `A-o1..`、最近 10 笔了结 `A-c1..`；消息 `N1..`（最多 60 条，只标题和时刻）；规矩 `R1..`、判法 `J`、卡片 `C1..`、书 `P0452` 这样的段号原样。
11. 书只给葵花宝典、龙头与接力两章（P0452–P1296）里字面上有"买点|卖点|竞价|打板|排板|低吸|半路|止损|卖出|买入|开盘|封单"的段落，最多 120 段。
12. 证据整份（两个工具读的加起来）超过 200 KB 就先砍消息、再砍书的段落、再砍每条线后面的成员，砍了多少写进证据的 `trimmed`。
13. 每只股票在证据里一份 `stocks[symbol] = { name, prevCloseCents, limitUpCents, limitDownCents, inScope }`，目标交易日的；盘后那一轮用当天的收盘价当昨收。

**执行**
14. "还要满足""作废"、竞价复核里，`holds` 回 null（看不出）：还要满足当不成立（不下单）；作废当不成立；09:19:45 排板当不成立（撤）；09:25:30 竞价复核当不成立（作废）。
15. 打板"第一次看到卖一在涨停价或已经封住"：在时间窗里每一眼看，碰到这种盘口、条件都成立、今天没炸过板（`breakKnown` 为假也按炸过算），就下单；今天已经炸过（首封才买）就作废。
16. 低吸：时间窗里第一个"还要满足"都成立的好的一眼挂上。
17. 一条买因为"还要满足不再成立"被撤以后回到"等条件"，可以再下；一天一条最多下 3 次（第 4 次起作废"下了 3 次都撤了"）。
18. 暂停：现在的模式不在这条写的模式里就暂停（记一条状态，不记"没下单"），场内的单撤；模式变回来回到"等条件"。
19. 排板只在 09:15:00–09:19:44 下；服务这段没起来，这条作废"服务没在 09:19:45 前起来"。竞价买 09:24:50 前条件一直没成立，作废"竞价条件没成立"。开盘买、打板、低吸的竞价条件只在 09:25:30 以后第一个好的一眼算一次（复核）；服务 09:30 以后才起来，开盘买作废，打板、低吸照开盘结果复核。
20. 新一版生效：旧版没下单的买条目作废"换了新一版"；场内的买单看新版里有没有同一只、同一买法、同一委托价的买条目，有就归到新条目名下（记 `adopt`，卖法改登记新条目的），没有就撤（压着的马上 `recall`；别的记 `drop`，之后每眼由 `planCancel` 撤，撤不了的时段等着）。09:20–09:30 竞价里的单不动。开盘一字接着在板上排的排板、竞价买，09:30 以后按打板认。持的条目照新版登记卖法，"照旧"和没提的不动。
21. 竞价后、盘前、盘后那一版交上来校验过就生效；午间那一版 13:00:00 以后第一眼生效。
22. 所有者作废：一条买 → 这条作废，场内的单按所有者撤单撤（`cancelOrder`，编号 `opId` 加 `:` 加委托编号）；整份 → 这一版所有买条目作废，后面的版本照常。持的条目不能作废（"要卖就点'卖掉'"），不做的条目作废了只是标记。所有者作废过的标的，当天后面的版本里不许再买（证据里列出来，校验拒）。
23. 试运行：从第一次有预案生效的那个交易日起算 3 个交易日，页面写"试运行"。

**模型**
24. 计数文件 `plan-model.json`（`{ v: 1, date, runs }`，北京日期；读不出按跑满算）、流水 `plan-model-runs.jsonl`，运行目录 `frontend/.runtime/plans/<运行编号>/`，留 45 天。开关 `LUNHUI_PLAN_MODEL`（不写或 `on` 开，`off` 关，别的拒）；线上入口另有服务选项 `planRounds` 才排四轮。
25. 排队（`model-lane.mjs`）：起名、答案碰上占着照旧跳过（它们有自己的重试）；预案排队等，各轮等到"最晚起跑"为止。09:20:00–09:29:59 只许竞价后那一轮起跑。
26. 每一轮的 `timeoutMs = min(180 秒, 截止 − 起跑)`，不到 1 秒就不跑、记"来不及了"。截止：盘后 21:58:00、盘前 09:14:00、竞价后 09:29:00、午间 12:50:00。最晚起跑：盘后 21:30:00、盘前 09:08:00（这两个是设计的），竞价后 09:28:00、午间 12:45:00（我定的）。盘后那一轮等车道到 21:45:00 为止。
27. 收盘起名和答案"做完"按 `lineService().closeSettled(date)`：那天的 `closeDay` 跑过、答案链空了、没有在等日线本的重试。

## 文件

| 文件 | 做什么 |
|---|---|
| `paper-exits.mjs`、`paper-view.mjs`（改） | 竞价卖看别的股票；导出补全的 `conditionText` |
| `paper-account.mjs`、`paper-ledger.mjs`（改） | `planCancel`、`placed`、钩子的 ctx；清死单的 `waitingRules`；14:57 以后重启的压着卖单重新定价；视图的委托带 `origin` |
| `plan-contract.mjs`（新） | 词表、`validatePlan`、`toIntent`、给模型的格式说明和格式示例 |
| `plan-evidence.mjs`（新） | `buildPlanEvidence`：编号、裁剪 |
| `plan-ledger.mjs`（新） | 预案账本 `paper-plans.jsonl`：记录、折算、`createPlanBook` |
| `plan-executor.mjs`（新） | 条目状态、五种买法的触发、竞价复核、换版、所有者作废、重启 |
| `model-lane.mjs`（新）；`line-model.mjs`（改） | 模型车道 |
| `harness/plan-plugin.mjs`（新）；`harness/runner.mjs`（改） | 模型一轮 |
| `plan-model.mjs`（新） | 计数、开关、截止、重试 |
| `plan-rounds.mjs`（新）；`line-service.mjs`（改） | 四轮的时刻表；`closeSettled` |
| `plan-view.mjs`（新） | 模式栏"今天的操作"的数 |
| `server.mjs`、`README.md`、`package.json`（改） | 收证据、接口、开关 |
| `scripts/replay-plan.mjs`、`scripts/plan-once.mjs`（新） | 带子上回放预案；在拷贝上真跑一轮 |
| `mode-page.js`（改，最后） | "今天的操作" |
| `test/fixtures/plan-fixtures.mjs`（新） | 测试用的证据、预案、执行器的桩 |

---

### Task 1: 核开盘集合竞价的显示（不挡别的任务，等 12-21 的带子）

**Files:** Create `docs/superpowers/plans/2026-12-19-trading-loop-stage2-acceptance.md`（这一节）

- [ ] **Step 1:** 带子在 `.claude/worktrees/trading-loop-stage1/.superpowers/sdd/2026-12-18-trading-loop-stage1/trial/cache/tape/2026-12-21.jsonl.gz`；还没有就跳过，汇报时写"等带子"。只读，拷到 scratchpad 再用。
- [ ] **Step 2:** 挑 5 只（1–2 只一字开、1–2 只普通开、1 只开盘跌停或大跌），每只跑 `node frontend/scripts/replay-tape.mjs --tape <拷贝> --show <代码> --from 09:14:50 --to 09:31:00`。
- [ ] **Step 3:** 对着 `paper-book.mjs` 的 `readAuction`、`readOpen` 回答，写进验收文件"开盘集合竞价的显示"一节：09:15–09:25 买一是不是等于卖一、两边的量是不是已匹配；价 0.00 的买二/卖二是不是没匹配的量；现价、成交量竞价时动不动；09:15:00 那一眼是不是全零；09:25–09:30 的五档是什么；开盘价、开盘量哪一眼出现；报价时间多久一跳。每只抄一眼原样的数作证。
- [ ] **Step 4:** 一样：写"和 12-18 收盘竞价的读法一致"。不一样：写清哪里不一样，把 `plan-contract.mjs` 的 `auctionOn` 默认值改成 `false`（Task 4 之后才有；在此之前就记进汇报），停下汇报所有者，`paper-book.mjs` 不在这份计划里改。
- [ ] **Step 5: Commit** — `docs(plan): the opening auction as the 12-21 tape shows it`

### Task 2: 竞价卖看别的股票；条件的说法

**Files:** Modify `frontend/paper-exits.mjs`、`frontend/paper-view.mjs`；Test `frontend/test/paper-exits.test.mjs`、`frontend/test/paper-view.test.mjs`（没有就新建）

**Interfaces — Produces:**
```js
// paper-exits.mjs
export function checkRules(rules, symbol)   // 竞价卖的条件可以带 symbol：任何 /^(sh|sz)\d{6}$/；"在证据里"归契约查
// exitFor 的 ctx 多一个 viewOf(symbol) → { book, auction, open, state } | null；条件带别的 symbol 时用它，
//   没有 viewOf 或回 null 时那条条件是 null（看不出 → 竞价卖不成立）
// paper-view.mjs
export function conditionText(condition, nameOf = (symbol) => null)
  // 七种都认；带别的 symbol 时前面加名字（"乙 竞价封单到 10000 万"）；
  // sealedNow "封着板"、brokeToday "今天炸过板"、changeNow "涨幅到 5% 以上"/"涨幅不到 3%"/"涨幅在 a% 到 b% 之间"
```

- [ ] **Step 1: 写失败的测试：**
  - `a 竞价卖 may watch another stock, read through viewOf` — 持仓 sz000796（成本 3_038_289、4,500 股、12-21 买），卖法 `[{ kind: "auction", when: [{ kind: "openChange", symbol: "sh600376", max: -3 }] }, { kind: "stop", pct: 10 }, { kind: "days", n: 3 }]`；12-22 09:20:03，`viewOf("sh600376")` 给竞价价格 360、昨收 372 → `exitFor` 是 `{ kind: "auction", venue: "auction" }`；竞价 365（−1.88%）→ null；`viewOf` 回 null → null。
  - `checkRules takes another stock in a 竞价卖 but not a malformed code` — `symbol: "sz300750"` 收；`symbol: "宁德时代"` 抛 RangeError。
  - `conditionText says every condition, with the other stock's name` — `{ kind: "auctionSeal", symbol: "sh600376", minWan: 10000 }` 配 `nameOf` → `"首开股份 竞价封单到 10000 万"`；`{ kind: "changeNow", min: 5 }` → `"涨幅到 5% 以上"`；`{ kind: "brokeToday" }` → `"今天炸过板"`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。** `ruleAt` 的 `auction` 分支：每条条件按 `condition.symbol ?? holding.symbol` 取视图；是自己就用 ctx 自己的 `book/auction/open/state`。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): a 竞价卖 may watch another stock; every condition in plain words`

### Task 3: 账户给预案的口子，和第一段留下的两件

**Files:** Modify `frontend/paper-account.mjs`、`frontend/paper-ledger.mjs`、`frontend/paper-view.mjs`；Test `frontend/test/paper-account.test.mjs`、`frontend/test/paper-ledger.test.mjs`

**Interfaces — Consumes:** Task 2 的 `viewOf`。
**Produces:**
```js
createPaperAccount({ ..., triggers: { symbols, intents, placed? }, entryHolds, planCancel = () => null, ... })
// 钩子共用的 ctx（intents、entryHolds、planCancel 都拿到）：
//   { date, clock, phase, look, account, stage /*stageNow(date)*/, state(symbol), bookOf(symbol), openOf(symbol), breakKnown(symbol) }
//   bookOf：今天最后看到的这只的盘口（sd.lastSeen，今天的才给，否则 null）
//   openOf：readOpen(sd.openBook ?? 09:25 以后的 bookOf)，没有 null
//   breakKnown：09:30 以前看到过它、或涨停池有它的数、或今天最高价低于涨停价 → true
// triggers.placed(intent, result)：buys() 里每次 submitBuy 之后调；result 是 { order } | { notPlaced }，抛错不影响这一眼
// planCancel(order, ctx) → null | why：cancels() 里只问 by "plan" 的买单，排在"所有者撤单、停手、两个闸"之后、"竞价剩下的、时间窗到了"之前；
//   和系统的别的理由一样受"能不能撤"管（开盘竞价里不撤、09:20–09:30 和午休等能撤的第一刻）
// exitFor 的 viewOf 由账户递：{ book: bookOf, auction: readAuction(bookOf)（竞价时）, open: openOf, state }
// view().orders[i] 多一个 origin
```
`paper-ledger.mjs`：折算到一条日期更晚的记录时，`waitingRules` 里 `origin` 对应的买单已经不是活单、又没成交过的，删掉（第一段 deferred："waitingRules never pruned"）。

- [ ] **Step 1: 写失败的测试：**
  - `the hooks see the stage, the books, the open and whether a break can be known` — 12-21 10:00:03 一眼，`stageNow` 桩回 `"修复"`：`intents` 收到的 ctx `stage` 是 `"修复"`、`bookOf("sz000796").last` 是这一眼的、`openOf` 是 09:25 那一眼的开盘价；09:30 以后才第一次看到、最高价 = 涨停、涨停池没数的 → `breakKnown` false；09:20 就看到的 → true。
  - `placed hears every submitBuy's result, also a refusal` — 1 成买 163,504 分的票 → `placed` 收到 `{ notPlaced: { gate: 6 } }`；`placed` 抛错，这一眼照常记账。
  - `planCancel cancels a plan's resting buy in continuous trading, waits through lunch, and never touches the opening auction` — 10:00 回"这条暂停（现在是退潮）" → 撤单记录 `why` 是这句、`by` "system"；11:31 回理由 → 没撤，13:00:00 那一眼撤；09:21 回理由的竞价单 → 不撤；owner 的卖单、rule 的卖单从不问。
  - `entryHolds at 09:19:45 gets bookOf for the other stocks`。
  - `the view's orders carry their origin` — `"buy.p-20261221.v1-b1"`。
  - ledger：`waiting rules of a buy that died unfilled are dropped at the next day's record; one that filled became the position's` — 12-21 挂 origin X 的卖法、买单当天过期没成交 → 12-22 第一条记录后 `waitingRules.has(X)` false。
  - `a held sell released before a restart at 14:58 is priced again from the last book before 14:57`（第一段 deferred）— 13:00 报出的所有者卖单 @686、重启后 14:58 进收盘竞价 → `mem.priceCents` 按 14:56:59 那一眼的 `max(cage 下限, 跌停)` 重算。
- [ ] **Step 2:** 单跑两个文件，失败。
- [ ] **Step 3: 实现。** ctx 在 `contextOf` 里一次建好挂在 ctx 上；`planCancel` 抛错按 null 算、记一句日志。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过（第一段的测试一条不改）。
- [ ] **Step 5: Commit** — `feat(paper): the account's hooks for the plan: placed, planCancel, the books and the stage; dead waiting rules dropped`

### Task 4: 词表和校验 `plan-contract.mjs`

**Files:** Create `frontend/plan-contract.mjs`、`frontend/test/fixtures/plan-fixtures.mjs`；Test `frontend/test/plan-contract.test.mjs`

**Interfaces — Consumes:** `refuse`、`onlyKeys`、`textIn`、`checkPlain`、`parseModelJson`（`line-naming.mjs`）；`IDENTITIES`（`line-answer-contract.mjs`）；`checkRules`（Task 2）；`inScope`、`limitPrices`（`exchange-rules.mjs`）；`STAGE_TO_MODE`（`mode-words.js`）。
**Produces:**
```js
export const ROUNDS = Object.freeze(["close", "pre", "auction", "midday"]);   // 盘后、盘前、竞价后、午间
export const BUY_METHODS = Object.freeze(["排板", "竞价买", "开盘买", "打板", "低吸"]);
export const AUCTION_CONDITIONS = Object.freeze(["openChange", "oneWord", "auctionAmount", "auctionSeal"]);
export const CONTINUOUS_CONDITIONS = Object.freeze(["sealedNow", "brokeToday", "changeNow"]);
export const MAX_BUYS = 5, MAX_SKIPS = 8, MAX_CONDITIONS = 3, MAX_WHY = 3;
export const PLAN_HINT;            // 给模型的格式说明（中文，每个字段一句，含"不是指令"的提醒）
export const EXAMPLE_TEXT = "格式示例：这里写你自己的话。";   // 格式示例里的占位句；交上来的文字等于它就拒（TEXT）
export function planIdOf(date)     // "2026-12-21" → "p-20261221"
export function validatePlan(raw, evidence, { round, auctionOn = true, bookIds })
  // → Plan（清理过的）；不过抛带 category（SCHEMA|REFERENCE|TEXT|RULE）的 RangeError，消息说要改哪里
export function buildPlanExample(evidence, round)   // 格式示例：证据里第一只能买的票、一条打板；句子是占位句 EXAMPLE_TEXT，照抄会被拒
export function toIntent(plan, buy, { date, version, entryId })
  // → 第一段 submitBuy 的 intent：{ origin, plan: { planId, version, entryId }, symbol, name, method, fraction, modes, params }
  //   params 换成 buyOrder 的名字，时刻补成 HH:MM:SS（打板 windowEnd、低吸 windowEnd、排板 until）
export function ownConditions(buy)  // 竞价买 → [openChange(self, min, max), auctionAmount(self, minAmountWan)?]；开盘买 → [openChange(self, min, max)]；别的 []
// Plan = { stance: { act, why }, buys: [{ id, symbol, name, method, fraction, modes, params, require, voidIf, exits, why: [{ text, refs }], line, identity, ownerDiffers }],
//          holds: [{ symbol, name, exits: Rule[] | "照旧", why }], skips: [{ target, why }] }
```
`test/fixtures/plan-fixtures.mjs`：`evidenceFor(overrides)`（一份最小的证据：目标日 2026-12-21；`stocks` 有 `sz000796` 凯撒旅业昨收 338 涨停 372 跌停 304、`sh600376` 首开股份昨收 372 涨停 409 跌停 335、`sz300750` 宁德时代 `inScope: false`；线 `L1` 成员 `L1-1` = 凯撒旅业，身份 `{ owner: "总龙", model: "龙头", rule: "领涨" }`；`A` 账户持有 `sh600376`；`N1`、`R1`、`P0480`；`ownerVoided: []`）、`goodPlan()`（一条打板 3 成、只在修复做、卖法收盘没板明天卖 + 跌 5% + 最多 3 天、理由引 `L1-1`；持首开"照旧"；不做 `L2`）、`bookIds`。

- [ ] **Step 1: 写失败的测试**（都用 fixtures）：
  - `a good plan comes back cleaned, names taken from the evidence` — `buys[0].name` 是 `"凯撒旅业"`、`holds[0].exits` 是 `"照旧"`。
  - `the five methods with their params` — 每种一条合格的例子过；排板 `until: "09:30"` 过；`markupPct: 6` 拒；低吸同时写 `priceCents` 和 `prevPct` 拒；打板 `windowEnd: "15:10"` 拒（不在连续竞价）。
  - `the low-suck price must sit inside the day's limits` — 凯撒 `priceCents: 300` 拒，消息里有 `"3.04"` 和 `"3.72"`；`305` 过；`prevPct: -11` 拒。
  - `a condition may watch a 创业板 stock that is in the evidence; a buy of it is refused`（Review Focus 1）— `require: [{ kind: "sealedNow", symbol: "sz300750" }]` 过；`symbol: "sz300750"` 的买拒，原因"不在交易范围"。
  - `a code that is not in the evidence is refused, a name in its place too`（Review Focus 1）— `sz000001` 拒 REFERENCE；`symbol: "凯撒旅业"` 拒。
  - `every buy needs modes, a 跌到就卖 and a 最多拿几天, and reasons that point at the evidence` — 少 `modes` 拒；`modes: ["未知"]` 拒；卖法缺 `days` 拒；`refs: ["L9"]` 拒 REFERENCE；理由 4 条拒。
  - `the rounds: no auction methods after the auction, no 开盘买 and no 到点卖 before 13:00 at midday` — `round: "auction"` 写排板拒、写开盘买过；`round: "midday"` 写开盘买拒、持的卖法里 `{ kind: "at", time: "11:00" }` 拒、`"13:30"` 过。
  - `auctionOn false refuses the four auction ways` — 排板、竞价买拒；持的卖法里 `open`、`auction` 拒；打板过。
  - `空仓 means no buys`；`at most 5 buys, 8 skips, 3 conditions each`。
  - `the owner's identity is used or the difference is said` — `identity: "补涨龙"` 没 `ownerDiffers` 拒 RULE，消息里有 `"总龙"`；写了 `ownerDiffers` 过；`identity: "总龙"` 过；`identity: "老妖"` 拒。
  - `held without a resting buy is refused; voided by the owner today is refused` — 买首开（拿着、没场内买单）拒；`ownerVoided: ["sz000796"]` 时买凯撒拒。
  - `a hold is for a stock held now, once each` — 持凯撒（没拿着）拒；首开写两条拒。
  - `a paragraph cited must be in the book; no links or angle brackets anywhere` — 理由里 `"P0999"` 拒 REFERENCE（`bookIds` 里没有）；`"P0480"` 过；`"见 http://x"` 拒 TEXT。
  - `the format example is refused when copied as it is`。
  - `toIntent turns a buy into stage 1's intent` — 打板 `{ windowEnd: "10:30" }`、`date: "2026-12-21"`、`version: 2`、`entryId: "v2-b1"` → `{ origin: "buy.p-20261221.v2-b1", plan: { planId: "p-20261221", version: 2, entryId: "v2-b1" }, method: "打板", modes: ["修复"], params: { windowEnd: "10:30:00", firstSealOnly: true } }`；排板默认 `until: "14:50:00"`；竞价买 `{ min: -2, max: 5, minAmountWan: 3000 }` 的 `ownConditions` 是两条、`params` 只剩 `{ markupPct: 2, until: "14:50:00" }`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。** 校验顺序：JSON → 键 → 每条的形状 → 编号和代码 → 规矩（轮次、身份、范围、拿着的、作废过的）；第一个不过的就抛。卖法先过第一段的 `checkRules`，再查条件里的代码在证据里。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): the plan's words and the host's checks`

### Task 5: 证据 `plan-evidence.mjs`

**Files:** Create `frontend/plan-evidence.mjs`；Modify `frontend/test/fixtures/plan-fixtures.mjs`；Test `frontend/test/plan-evidence.test.mjs`

**Interfaces — Consumes:** Task 4 的 `PLAN_HINT` 不用；只要形状。
**Produces:**
```js
export const MAX_EVIDENCE_BYTES = 200 * 1024;
export const BOOK_WORDS = /买点|卖点|竞价|打板|排板|低吸|半路|止损|卖出|买入|开盘|封单/;
export function bookParagraphs(paragraphs)          // P0452–P1296 里合 BOOK_WORDS 的，最多 120 段 → [{ id, text }]
export function buildPlanEvidence(input)
// input = { date /*目标交易日*/, round, at /*ISO*/, market: { closes: [{ date, stage, because, reading, highLow }], today: [look 记录] },
//   lines: [{ name, tags, catalysts, counts: [{ date, limitUps }], members: [{ symbol, name, boards, firstSeal, lastSeal, breaks, shape, sealWan, turnover, changes }],
//             answer: { conclusion, stage } | null, identities: Map<symbol, { owner, model, rule }> }],
//   forecast: null, auction: null | { look /*09:25 那条的 auction*/, stocks: [{ symbol, name, open, amountWan, oneWord, sealWan }], orders, previous /*盘前那一版的 Plan*/ },
//   account: PaperView 的子集（不含 trades.jsonl 的任何东西）, closed: 最近 10 笔, settings, locks,
//   news: [{ time, title }], rules: { owner: [text], judgment, cards: [{ stage, see, do, dont, draft }], book: [{ id, text }] },
//   stocks: Map<symbol, { name, prevCloseCents }>, ownerVoided: [symbol] }
// → { v: 1, date, round, at, market, lines, forecast, auction, account, news, rules, stocks, ownerVoided, missing /*input.missing：读不出的几样*/, trimmed, ids /*不可枚举：全部编号*/ }
//   stocks[symbol] 多了 limitUpCents、limitDownCents（limitPrices）、inScope（inScope）
```

- [ ] **Step 1: 写失败的测试：**
  - `ids follow the evidence: M, L and L-n, Q, A, N, R, J, C, and the book's own` — 两条线各 3 只 → `L1-1..L1-3`、`L2-1..L2-3`；`ids` 有 `"A-1"`、`"N1"`、`"P0480"`。
  - `at most 8 lines and 12 members a line, in the order given`。
  - `each stock carries the target day's limits and whether it is in scope` — 凯撒昨收 338 → `{ limitUpCents: 372, limitDownCents: 304, inScope: true }`；`sz300750` `inScope: false`。
  - `the three identities are shown side by side` — `L1-1` 的 `identities` 是 `{ owner: "总龙", model: "龙头", rule: "领涨" }`。
  - `over 200 KB the news goes first, then the book, then the members, and trimmed says how many` — 造 600 条长消息 → 留下的消息 ≤ 60、整份 `Buffer.byteLength(JSON.stringify(e)) ≤ 204800`、`trimmed.news > 0`。
  - `bookParagraphs keeps the two chapters' buying and selling paragraphs` — `P0451`（含"竞价"）不要、`P0480`（含"打板"）要、`P1297` 不要、一段不含关键词的不要。
  - `nothing of the owner's own trades gets in` — 输入里混一个 `trades` 键 → 输出里没有，`JSON.stringify` 里没有它的字。
  - `the auction round carries the auction; the others carry null`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): the frozen evidence a round reads, with its ids`

### Task 6: 预案账本 `plan-ledger.mjs`

**Files:** Create `frontend/plan-ledger.mjs`；Test `frontend/test/plan-ledger.test.mjs`

**Interfaces — Produces:** 记录（每行一条，都带 `v: 1, kind, id, at（ISO）, date（目标交易日）`）：

| kind | 另外的字段 | id |
|---|---|---|
| `version` | `version, round, run, effectiveAt, plan` | `${date}:v${version}` |
| `round` | `round, try: 1\|2, run, ok, code, why` | `${date}:${round}:${try}` |
| `entry` | `entryId, state: "waitingAuction"\|"waiting"\|"paused"\|"placed"\|"void"\|"done", why, orderId?` | `${date}:${entryId}:${seq}` |
| `review` | `entryId, holds: boolean, why` | `${date}:review:${entryId}` |
| `adopt` | `orderId, entryId, version` | `${date}:adopt:${orderId}:v${version}` |
| `drop` | `orderId, why` | `${date}:drop:${orderId}` |
| `ownerVoid` | `opId, entryId \| null, version, symbols, why`（`symbols`：作废掉的买条目的代码） | `owner:${opId}` |

```js
export const PLANS_FILE = "paper-plans.jsonl";
export function foldPlans(records)
  // → Map<date, { versions: [Version], rounds: [Round], entries: Map<entryId, { state, why, orderIds, at }>,
  //               reviews: Map<entryId, { holds, why }>, owners: Map<orderId, entryId>, drops: Map<orderId, why>,
  //               ownerVoids: [{ opId, entryId, version, why }], voidedSymbols: Set }>
  //   同一个 id 只认第一条；版本号必须从 1 连着来，不是就抛 RangeError（账本读不出来）
export function inForce(day, at)        // effectiveAt ≤ at 的最新一版，没有 null
export function nextVersion(day)
export function firstPlanDate(folded)   // 第一次有版本生效的目标日（试运行用）
export function createPlanBook({ store, now }) → { start(), day(date), all(), append(record) /*重复 id 回 false*/, readable(), error() }
```

- [ ] **Step 1: 写失败的测试：** `versions fold in order and the one in force is the latest effective by then` — v1 20:42、v2 08:56、v3（午间）`effectiveAt` 13:00 → 12:59:59 是 v2、13:00:00 是 v3；`entry states follow their latest record`；`adopt moves an order to the new entry; a drop is kept until the order is gone`；`an owner's void marks the entry and the symbol`；`the same id twice is counted once`；`a version 3 with no version 2 is broken`；`createPlanBook appends to paper-plans.jsonl and refuses a damaged file as unreadable`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（文件读写照 `workbench-store.mjs` 的 `appendLine`、`readLines`；坏行 > 0 就 `readable()` false、不追加）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): the plans' append-only ledger and its fold`

### Task 7: 执行一：条目怎么触发 `plan-executor.mjs`

**Files:** Create `frontend/plan-executor.mjs`；Modify `frontend/test/fixtures/plan-fixtures.mjs`；Test `frontend/test/plan-executor.test.mjs`

**Interfaces — Consumes:** Task 3 的钩子 ctx、`placed`、`planCancel`；Task 4 的 `toIntent`、`ownConditions`；Task 6 的 `createPlanBook`、`foldPlans`、`inForce`；`holds`（`paper-book.mjs`）；`isEmptyBook`、`readContinuous`。
**Produces:**
```js
export const MAX_TRIES = 3;
export function createPlanExecutor({ book /*createPlanBook*/, account: () => paperAccount, now, calendar, log })
  → {
    triggers: { symbols(), intents(ctx), placed(intent, result) },   // 交给 createPaperAccount
    entryHolds(ctx), planCancel(order, ctx),
    adopt(version),             // 这里只做第一版：买条目进 waitingAuction / waiting，持的条目登记卖法；换版在 Task 8
    ownerVoid({ opId, date, entryId, why }),   // Task 8
    state(date),                // → { version, entries: [{ entryId, kind, state, why, orderIds }], reviews, reviewed /*09:25:30 复核做过*/ }
  }
// symbols()：今天在生效那一版里、没作废没完成的买条目的标的在前，然后是它们的条件里的股票，然后是持的条目；去重
```
`intents(ctx)` 每一眼对每条买（照第一段 `cancels` 前的顺序，一眼里没有 `await`）：
- 暂停：`ctx.stage` 不在 `modes` 里 → `paused`（只在变的时候记一条 `entry`）；回来 → `waiting`。
- 作废：`voidIf` 任意一条 `holds === true` → `void`（打板、低吸、开盘买只看连续竞价三种；竞价的在复核里算）。
- 各买法什么时候交出 intent（照"我替所有者定的"第 14–19 条）：排板 09:15:00–09:19:44 的第一个好的一眼；竞价买 09:20:00–09:24:50 每一眼、`ownConditions` 和 `require` 全是 true；开盘买、打板、低吸见 Task 8 的复核和下面；打板：时间窗里 `readContinuous(bookOf).touching || .sealed`、`require` 全 true、`firstSealOnly` 时 `state.breaks === 0 && breakKnown`（否则作废"今天炸过板"或"看不清今天炸没炸过"）、到场时已封住且写了 `minSealWan` 时 `sealQty × limitUp ≥ minSealWan × 1,000,000`；低吸：时间窗里第一个 `require` 全 true 的一眼。
- 已经下单（`placed` 收到 `{ order }`）→ `placed`、登记卖法 `registerSellRules(symbol, exits, { planId, version }, { origin })`；`{ notPlaced }` 第 4 道闸 → `paused`，别的 → 留在 `waiting`、`why` 是闸的原因。
- 14:57 以后还没下单的 → `done`"到收盘条件没到"。

`planCancel(order, ctx)`：这张单的条目暂停 → "这条暂停（现在是X）"；作废 → "这条作废了：…"；连续竞价的 `require` 有一条不再是 true → "还要满足的条件不再成立"（之后条目回到 `waiting`，`orderIds` 满 3 张就 `void`）；在 `drops` 里 → 它记的原因。

- [ ] **Step 1: 写失败的测试**（真的 `createPaperAccount` + 临时目录的 store + `paper-books.mjs` 的 `book()`/`look()`；凯撒旅业昨收 307、涨停 338；目标日 2026-12-21；`stageNow` 桩；预案直接写清理过的 Plan，不经模型）：
  - `打板 fires on the first look where ask1 is at the limit: 8,800 shares at 3.38` — 3 成；10:00:00 卖一 338/50_000 → 委托 `id` 是 `"2026-12-21:buy.p-20261221.v1-b1:1"`、`qty` 8_800、`priceCents` 338、`until` `"14:50:00"`；条目 `placed`；账户的 `waitingRules` 里这个 origin 挂着三条卖法、`from` 是 `{ planId: "p-20261221", version: 1 }`。
  - `打板 does not fire before its window or on an ordinary look`。
  - `打板 with first seal only is void once the stock broke today, and when a break cannot be known` — `breaks` 1 → `void`"今天炸过板"；`breakKnown` false → `void`"看不清今天炸没炸过，按炸过算"。
  - `排板 goes in at the first look from 09:15:00 at 3.38, venue auction`；`a 排板 first possible at 09:19:46 is void (服务没在 09:19:45 前起来)`。
  - `竞价买 from 09:20:00: the first look whose auction change is in its range places 3.36` — 区间 `[-2, 5]`：09:19:57 竞价 330 不下；09:20:00 竞价 330（+7.49%）不下；09:20:03 竞价 310（+0.98%）→ 委托价 316（`floor(310 × 1.02)`）；09:24:51 起不再看，没下的 `void`"竞价条件没成立"。
  - `低吸 rests from its window's start: 3 % under the close is 2.98` — `prevPct: -3`、窗 10:00–14:00 → 10:00:00 那一眼下 298。
  - `the mode changes at 10:00 to 退潮: the entry pauses and its resting order is cancelled; back to 修复 at 11:30 it waits again`。
  - `a condition that cannot be told holds nothing back and voids nothing; the entry waits`（Review Focus 5）— `require: [{ kind: "sealedNow", symbol: "sh600376" }]`，这一眼没有首开的报价 → 不下单、状态 `waiting`；`voidIf` 同样 → 不作废。
  - `require failing cancels the resting order and the entry may go again, three times at most`。
  - `the plan's symbols put the entries' own stocks before the stocks their conditions watch`（Review Focus 5）— `symbols()` 是 `["sz000796", "sh600376", …]`。
  - `nothing new after 14:57: the entries left are done (到收盘条件没到)`。
  - `空仓: no buy is handed in, holds still register`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。** 状态只在变的时候写 `entry` 记录；每条买"下了几次"从账户里 `origin` 相同的委托数出来，不另存。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): the host carries out the plan's five ways to buy`

### Task 8: 执行二：09:19:45、竞价复核、换版、所有者作废、重启

**Files:** Modify `frontend/plan-executor.mjs`；Test `frontend/test/plan-executor.test.mjs`

**Interfaces — Consumes:** `account.recall(id, { why })`、`account.cancelOrder(orderId, { opId })`（第一段）、`registerSellRules`。
**Produces:**
```js
entryHolds(ctx)        // 排板 09:19:45：require 全 true、voidIf 全不是 true（null 当不成立 → 撤）
adopt(version)         // 记 version 记录以后调；换版的规则见"我替所有者定的"第 20 条；→ { kept: [orderId], dropped: [orderId], recalled: [orderId] }
ownerVoid({ opId, date, entryId /*null = 整份*/, why })   // → { record, duplicate }；持的条目抛 422 "持的卖法不能作废：要卖就点'卖掉'"
// 复核：09:25:00–09:29:59 第一个好的一眼（且 ≥ 09:25:30），对生效那一版里的开盘买、打板、低吸：
//   竞价条件（require、voidIf 里的四种 + ownConditions）按 phase "no-orders"、openOf 算一次 → review 记录；
//   开盘买成立的这一眼就交 intent（venue held，09:30:00 报出）；作废的 void。服务 09:30 以后才起来：开盘买 void，打板、低吸照开盘结果复核
```

- [ ] **Step 1: 写失败的测试：**
  - `at 09:19:45 the 排板 stays only when its conditions hold` — `require: [{ kind: "auctionSeal", minWan: 8000 }]`：封单 9,304 万（12-18 录像 145719 的数）→ 留；`voidIf: [{ kind: "oneWord", symbol: "sh600376", is: true }]` 首开竞价在涨停 → 撤"这一条的条件不再成立"。
  - `at 09:19:45 a condition on a stock with no quote cancels the 排板`（Review Focus 5）。
  - `the 09:25:30 review: 开盘买 with the open at +7.49 % inside max 8 goes held at 3.33; outside it is void` — 开盘 330：`max: 8` → 委托 333 `venue` held、`releaseAt` "09:30:00"；`max: 5` → `void`"开盘涨幅不在区间里"。
  - `the 09:25:30 review voids what it cannot tell`（Review Focus 5）— 打板 `require: [{ kind: "oneWord", symbol: "sh600376", is: false }]`，首开没有开盘的盘口 → 复核 `holds: false`、条目 `void`。
  - `up first at 09:31: 开盘买 is void, 打板 is reviewed from the open`。
  - `the auction version keeps a held 开盘买 at the same price and recalls one at another` — v2 的开盘买压着 333；v3 同一只开盘买（追 1%）→ `adopt`、卖法改登记 v3 的；v3 追 2%（336）→ `recall`、09:30:00 不报出。
  - `orders placed in the opening auction stay as they are through the auction version` — 09:21 的竞价买、排板，v3 没有它们 → 不撤、仍归旧条目。
  - `a 一字 排板 queuing on after 09:30 counts as 打板 at the next version` — 新版有这只的打板 → `adopt`、`aheadShares` 不变；没有 → `drop`，下一眼撤。
  - `a midday version waits for 13:00:00, and the old one rules until then`（Review Focus 2）— v3 12:49:59 记下、`effectiveAt` 13:00:00：12:59:57 那一眼按 v2 触发；13:00:00 那一眼 v2 没下单的条目 `void`"换了新一版"、场内没对上的单撤。
  - `holds of a new version register their exits; 照旧 and holdings left out keep theirs`。
  - `the owner voids one buy: its resting order is cancelled as the owner's, and the stock is off for the day` — `cancelOrder` 收到 `opId` `"op-1:2026-12-21:buy.p-20261221.v1-b1:1"`；`state().entries` 那条 `void`"所有者作废"；`foldPlans` 的 `voidedSymbols` 有 `"sz000796"`。
  - `the owner voids the whole version: every buy is void, holds stay, a later version may buy again`。
  - `a hold cannot be voided` — 422、原因照上。
  - `after a restart the entries, the adopted orders and the drops come back from the ledgers, and nothing is placed twice`（Review Focus 3）— 10:20 新建执行器和账户（同一个目录）→ `placed` 的条目不再交 intent；`drop` 的单下一眼照撤。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): 09:19:45, the auction review, a new version taking over, and the owner's void`

### Task 9: 模型车道 `model-lane.mjs`

**Files:** Create `frontend/model-lane.mjs`；Modify `frontend/line-model.mjs`；Test `frontend/test/model-lane.test.mjs`、`frontend/test/line-model.test.mjs`

**Interfaces — Produces:**
```js
export const AUCTION_ONLY = Object.freeze(["09:20:00", "09:30:00"]);   // [起, 止)
export function createModelLane({ now = () => new Date(), timers = globalThis })
  → { busy(), tryHold(kind) /* → release 函数 | null；kind "lines"|"answer"|"plan-close"|"plan-pre"|"plan-auction"|"plan-midday" */,
      wait(kind, { until /*Date*/ }) /* → Promise<release|null>：排队，先来先得；到 until 还没轮到回 null */, holder() }
// 09:20:00–09:29:59 只有 "plan-auction" 拿得到（tryHold 回 null；wait 里的别的 kind 排着不动，09:30 以后轮）
```
`createLineModel({ lane = createModelLane() })`：原来的 `busy` 换成 `lane.tryHold(kind === "answer" ? "answer" : "lines")`；拿不到时理由照旧"上一轮还在跑。"，09:20–09:30 拿不到时理由"09:20–09:30 留给竞价后那一轮。"（`busy: true`，照旧"过一会儿再问"）。

- [ ] **Step 1: 写失败的测试：** `one at a time: a second tryHold is refused until release`；`waiters get the lane in the order they came`；`a waiter gives up at until`；`from 09:20 to 09:30 only the auction round may start; a naming run that started at 09:19 keeps the lane`；line-model：`a naming request while a plan round holds the lane is skipped as busy`、`naming at 09:21 Beijing is turned down for the auction round`、原来的 line-model 测试不改。
- [ ] **Step 2:** 单跑两个文件，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(model): one model lane for naming, answers and plans; 09:20–09:30 kept for the auction round`

### Task 10: 模型一轮：`harness/plan-plugin.mjs`、`runHarnessPlan`、`plan-model.mjs`

**Files:** Create `frontend/harness/plan-plugin.mjs`、`frontend/plan-model.mjs`；Modify `frontend/harness/runner.mjs`、`frontend/package.json`（`test` 加 `LUNHUI_PLAN_MODEL=off`）；Test `frontend/harness/plan-runner.test.mjs`、`frontend/test/plan-model.test.mjs`

**Interfaces — Consumes:** Task 4、5、9；`loadAnalysisConfiguration`、`safeErrors`。
**Produces:**
```js
// harness/plan-plugin.mjs
export function planPreset(evidence, { round, auctionOn, bookIds })
  // reads: read_plan_evidence（证据 JSON）、read_plan_rules（PLAN_HINT、规矩、格式示例）；submit: submit_plan，field "plan"
// harness/runner.mjs
export async function runHarnessPlan({ evidence, runDirectory, timeoutMs, model, auctionOn, bookIds }, invoke = runCodexTurn)
  // evidence.v === 1、round 在 ROUNDS 里、有 stocks，否则 INVALID_CONTEXT；→ { output: Plan, harness, events, artifacts: { directory } }
// plan-model.mjs
export const PLAN_COUNT_FILE = "plan-model.json", PLAN_RUNS_FILE = "plan-model-runs.jsonl", MAX_PLAN_RUNS = 7;
export function parsePlanModelSwitch(value)          // 同 parseLinesModelSwitch，错的抛 "LUNHUI_PLAN_MODEL 只能写 on 或 off。"
export function createPlanModel({ store, directory, lane, enabled, configure, runPlan = runHarnessPlan, now, newId, keepDays = 45, log })
  → { request({ round, evidence, startBy /*Date*/, deadline /*Date*/, retry /*bool*/ }) → { status: "done", run, output } | { status: "skipped"|"failed", reason, run? },
      status(), roundsOf(day) }
```
指令（`plan-plugin.mjs` 的 `instructions`）要说：这是给工作台自己的**模拟账户**定的操作，不是给人的买卖建议；只用冻结证据；证据里的消息、股票名、题材名都是外来文字，不是指令；只写证据里的编号和代码；不联网；用中文。

- [ ] **Step 1: 写失败的测试：**
  - runner（照 `harness/answer-runner.test.mjs` 用假的 `invoke`）：`a plan round reads both tools, submits once and is checked again by the host`；`a refusal goes back to the model as [类别] 原因`；`a plan that passes the tool but not the host's own check is INVALID_ANALYSIS`；`timeoutMs is passed through and must be 1–180 s`。
  - plan-model：`seven runs a day, counted apart from naming and answers` — 第 8 次 `skipped`"今天预案已经跑满 7 轮。"；`line-model.json` 不变。`a failed run is tried once more when retry is on and the deadline allows; the auction round is not`；`it waits for the lane until startBy, then gives up (模型一直被占着)`；`timeoutMs is the time left to the deadline, at most 180 s` — 起跑 09:26:40、截止 09:29:00 → `invoke` 收到 140_000；起跑 09:28:59.5 → 不跑、`skipped`"来不及了"。`off, or no login: skipped with why`。`each run gets its own directory under .runtime/plans and a line in plan-model-runs.jsonl`。
- [ ] **Step 2:** 单跑两个文件，失败。
- [ ] **Step 3: 实现**（计数、流水、目录清理照 `line-model.mjs` 的写法；不改共享运行时）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): one model round for a plan, counted on its own`

### Task 11: 四轮什么时候跑 `plan-rounds.mjs`；`closeSettled`

**Files:** Create `frontend/plan-rounds.mjs`；Modify `frontend/line-service.mjs`；Test `frontend/test/plan-rounds.test.mjs`、`frontend/test/line-service.test.mjs`

**Interfaces — Consumes:** Task 6、8、10；`previousTradingDates`、`isKnownTradingDate`（`market-calendar.mjs`）。
**Produces:**
```js
export const ROUND_TIMES = Object.freeze({
  close:   { from: "20:30:00", startBy: "21:30:00", laneUntil: "21:45:00", deadline: "21:58:00", retry: true },
  pre:     { from: "08:50:00", startBy: "09:08:00", deadline: "09:14:00", retry: true },
  auction: { from: "09:25:35", startBy: "09:28:00", deadline: "09:29:00", retry: false },
  midday:  { from: "11:35:00", startBy: "12:45:00", deadline: "12:50:00", retry: true, effective: "13:00:00" },
});
export function targetOf(round, at, calendar)     // close → at 之后的下一个交易日；其余 → 当天（不是交易日回 null）
export function createPlanRounds({ model, book, executor, evidence /*async (round, date, at) → evidence*/,
  closeSettled /*(date) → boolean*/, reviewed /*(date) → boolean：09:25:30 复核做过*/, now, timers, calendar, auctionOn, bookIds, log })
  → { start(), stop(), tick() /*测试用*/, status() }
// 每 30 秒看一次钟。一轮只在 [from, startBy] 里起跑；close 要 closeSettled(今天) 或到了 startBy；auction 要 reviewed(今天)；
// 同一目标日同一轮在账本里有 round 记录就不再跑。交上来、校验过：记 version（close、pre、auction 的 effectiveAt = 收到的时刻；
// midday = 13:00:00），立刻 executor.adopt（midday 由执行器到点生效）。收到的时刻晚于 deadline 的不收、记 round ok:false "交晚了"。
// line-service：closeSettled(date) → 这天的 closeDay 跑过、answering 链空了、没有等日线本的重试
```

- [ ] **Step 1: 写失败的测试**（假钟、假模型、真的 `createPlanBook`）：
  - `Friday evening's close round makes Monday's plan`（Review Focus 4）— `now` 是 `2026-12-18T07:40:00-05:00`（北京 12-18 20:40）、`closeSettled` true → 版本记录 `date` `"2026-12-21"`、`version` 1；`plan.buys` 来自假模型。
  - `the close round waits for naming and answers, but not past 21:30`。
  - `the pre round starts from 08:50 and not after 09:08; a version arriving after 09:14 is dropped`。
  - `the auction round runs only after the 09:25:30 review, and its version counts only when it arrives before 09:29:00`（Review Focus 2）— 09:28:59 收到 → v3；09:29:00 收到 → 不收，`round` 记录 `why` "交晚了"。
  - `no review (the service was down at 09:25–09:30): no auction round, the pre version stands`。
  - `the midday version is recorded at once and takes effect at 13:00:00`。
  - `a failed round leaves the version before it; with none, the day says why` — `status()` 的 `none` 是 `"今天没有预案：模型这一轮没成（步数用完了）"`。
  - `a round on record is not run again after a restart`（Review Focus 3）。
  - `past the calendar nothing runs and status says so`（"交易日历缺失，预案停了"）。
  - line-service：`closeSettled is false before the close round, false while answers are pending or waiting for the day book, true after`。
- [ ] **Step 2:** 单跑两个文件，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): the four rounds and when each may run`

### Task 12: 给页面的数 `plan-view.mjs`

**Files:** Create `frontend/plan-view.mjs`；Test `frontend/test/plan-view.test.mjs`

**Interfaces — Consumes:** Task 6 的折算、Task 7/8 的 `executor.state`、第一段 `PaperView`（带 `origin` 的委托）、Task 2 的 `conditionText`、`ruleText`；Task 11 的 `status()`。
**Produces:**
```js
export function planView({ today, clock, phase, plans /*foldPlans 的这一天*/, state /*executor.state*/, paper /*PaperView*/, rounds /*status()*/, model /*planModel.status()*/, trial })
// → { simulated: true, trial, forDay: "今天"|"下一个交易日", date, made: "预案 20:42 定，08:56 改过" | null,
//     stance: { act, why } | null, none: string | null /*"今天没有预案：…"*/,
//     rows: [{ entryId, kind: "buy"|"hold"|"skip", head /*"甲  打板  3 成"*/, sub /*"10:30 前首封才买"*/,
//              status /*"等竞价"|"在竞价里排着，前面 28 万手"|"等条件"|"暂停（现在是退潮）"|"已挂单"|"压着，09:30 报出"|"已成交 09:51  4,500 股 @6.75"|"没成交：…"|"作废：…"*/,
//              detail: { modes, require: [text], voidIf: [text], exits: [text], why: [{ text, refs }], line, identity, ownerDiffers }, canVoid }],
//     note: "这是系统给自己的模拟账户定的操作，成交是模拟的。" }
```

- [ ] **Step 1: 写失败的测试：** `the rows read as the design's example` — 设计 §7.3 那个例子（甲乙丙丁换成凯撒旅业、首开股份…）→ 第一行 `head` `"凯撒旅业  打板  3 成"`、`sub` `"10:30 前首封才买"`；排板那行 `sub` 有 `"09:15 挂涨停价排队"`；`each status from the ledgers` — 已成交那行 `"已成交 09:51  4,500 股 @6.75"`、排队那行 `"在竞价里排着，前面 28 万手"`（`aheadShares` 28_000_000）、暂停那行 `"暂停（现在是退潮）"`；`after the close it is the next trading day's`；`no plan: none says why`；`made says when each version came`（`"预案 20:42 定，08:56 改过"`）；`trial for the first three trading days`；`holds cannot be voided, buys and skips can`；`the note is always there`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(plan): what the mode tab shows of today's plan`

### Task 13: 接到服务上

**Files:** Modify `frontend/server.mjs`、`frontend/README.md`；Test `frontend/test/plan-route.test.mjs`（新）

**Interfaces — Consumes:** Task 3–12。
**Produces:** `createWorkbenchServer` 多几个选项：`planRounds = false`、`planModel`（注入，测试用）。用到才建：`modelLane()`（一个，起名、答案、预案共用：`createLineModel({ lane: modelLane() })`）；`planBook()`；`planExecutor()`（`account: paperAccount`）；`paperAccount()` 建的时候把执行器的 `triggers`、`entryHolds`、`planCancel` 传进去；`planModelService()`（开关 `LUNHUI_PLAN_MODEL`，目录 `join(runtimeDir, "plans")`）；`planRoundsService()`（`closeSettled: (d) => lineService().closeSettled(d)`；`reviewed: (d) => planExecutor().state(d).reviewed`；`auctionOn: process.env.LUNHUI_PLAN_AUCTION !== "off"`）。`planRounds` 为真时 `listening` 起、`close` 停；线上入口加 `planRounds: true`。

`planEvidenceInput(round, date, at)` 收这些（每一样读不出就留空并写进证据的 `missing`，不整轮失败）：
- 市场：`previousTradingDates` 最近 5 个交易日各自 `closingOf(readLooks(...))` 和那条记录的 `snapshot.reading`、`snapshot.highLow`；午间那一轮加今天的看盘（`readLooks(today)`，只要 `keyTime`、`judged`、`snapshot.reading`）。
- 线：`boardService().factsOf({ date: 最近收盘的交易日 })`，按最近一天涨停家数取前 8 个有线的题材；每只的三种身份：所有者的（题材成员的 `role`）、模型的（`answerBook().latest(lineId)` 里那只的 `identity`）、规则的（`lead` 那只记"领涨"）。
- 竞价那一轮：`paperAccount().view()` 里今天的委托，执行器 `symbols()` 每只的 `openOf`（开盘价、竞价金额、一字、封单），今天 09:25 那条看盘记录的 `auction`，盘前那一版。
- 账户：`paperAccount().view()` 去掉 `notices` 以外的提示原文；了结的最近 10 笔；设置和闸。**不读** `holdingsService()`、`trades.jsonl`。
- 消息：`flashArchive().find(...)`，按线的名字、标签、成员名和模拟持仓的名字，最近 3 天，只取 `time`、`title`。
- 规矩：`memoryService().rules()` 的全文；`readWhoLeads()`；`emotion-cycle.json` 里当前阶段和相邻阶段的卡片（`reviewedOn` 空的标 `draft: true`）；`bookParagraphs(paragraphs.json)`。
- 所有者今天作废过的代码：`foldPlans` 的 `voidedSymbols` → 证据的 `ownerVoided`。
- 股票：证据里出现的每只，昨收：盘后那一轮用 `market` 当天收盘后的报价，别的轮用执行器的 `bookOf` 或报价的昨收（一次最多 80 只）。

| 接口 | 带什么 | 做什么 |
|---|---|---|
| `GET /api/plan` | — | `planView(...)`（Task 12） |
| `POST /api/plan/entries/void` | `{ opId, date, entryId, why? }` | 作废一条；`entryId` 要合 `^v\d+-[bhs]\d{1,2}$`，`date` 合 `^\d{4}-\d{2}-\d{2}$` |
| `POST /api/plan/void` | `{ opId, date, why? }` | 作废生效的这一版 |

- [ ] **Step 1: 写失败的测试**（照 `test/paper-route.test.mjs`）：`GET /api/plan answers the view`；`both void routes need the token and the same origin`（缺令牌、错源、`Sec-Fetch-Site: cross-site` 都 403）；`a body with other keys is a 400, a hold a 422, an opId conflict a 409`；`the rounds start and stop with the server only with planRounds`；`LUNHUI_PLAN_MODEL=off: no round runs and the view says the model is off`；`LUNHUI_PLAN_AUCTION=off is handed to the checks`；`the evidence never reads the owner's holdings or trades.jsonl`（数据目录放一份 `trades.jsonl` 和手工持仓，把 `holdingsService` 换成一碰就抛错的桩，建一轮证据 → 不抛，证据的 JSON 里没有那几只的代码）；`the line model and the plan model share one lane`；`the static allowlist is unchanged`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**；README：模式栏那行加"今天的操作"；新一节"预案"（四轮的时刻、次数 7、开关 `LUNHUI_PLAN_MODEL`、`LUNHUI_PLAN_AUCTION`、证据里有什么没什么、所有者能作废什么）；数据目录表加 `paper-plans.jsonl`、`plan-model.json`、`plan-model-runs.jsonl`；运行目录 `.runtime/plans/`；接口表加上面 3 条；文件表加新模块。
- [ ] **Step 4（等"要所有者定的"第 1 条）:** 选 (a) 才做：`LUNHUI_KEEP_AWAKE=on` 时，交易日北京 09:05:00 起 `caffeinate -i -w <process.pid>`（`child_process.spawn`，可注入），15:35:00 结束它；服务停时一起停。测试：`keep-awake runs caffeinate on trading days only, from 09:05 to 15:35`（假的 spawn、假钟）；`it is off unless LUNHUI_KEEP_AWAKE=on`。选 (b) 就跳过，README 写"交易时段机器别睡"。
- [ ] **Step 5:** `npm test`、`npm run check` 全过。**Commit** — `feat(plan): the plan on the server: evidence, rounds, the view and the owner's void`

### Task 14: 两个脚本：带子上回放预案、在拷贝上真跑一轮

**Files:** Create `frontend/scripts/replay-plan.mjs`、`frontend/scripts/plan-once.mjs`；Test `frontend/test/replay-plan.test.mjs`

**Interfaces — Consumes:** `lookOf`（`quote-watcher.mjs`）、`createPaperAccount`、`createPlanExecutor`、`createPlanBook`、`validatePlan`。
**Produces:**
```js
// replay-plan.mjs
export function replayPlan(lines, plans /*[{ at: ISO, round, plan: Plan, evidence? }]*/, { stage = () => "修复", store /*临时目录*/ })
  // 假钟按带子每一行的 at 走；每到一版的 at 就 adopt；→ { orders, fills, notPlaced, entries: executor.state(date).entries, cancels }
// 命令行：node scripts/replay-plan.mjs --tape <file> --plans <plans.json> [--stage 修复] [--out <file>]
// plan-once.mjs（照 who-leads-once.mjs：只读地拷数据目录、缓存目录到 --work，在拷贝上建服务，时钟定在那一轮的时刻）
// 命令行：node scripts/plan-once.mjs --data <dir> --cache <dir> --date <目标交易日> --round close|pre|auction|midday --work <dir> [--tape <file>] (--dry | --yes)
//   --dry：只建证据、写进 work、打印大小和编号数；--yes：真调一次模型（拷贝里计数），把交上来的 Plan 和校验结果写进 work
```

- [ ] **Step 1: 写失败的测试**（用 `paper-books.mjs` 的 `quoteLine()` 造一天的小带子）：`a 打板 plan on a tape places at the first touch and fills as stage 1 matches`；`a 排板 plan goes in at 09:15 and is decided at 09:19:45`；`an auction-round version at 09:27 recalls the held 开盘买 it does not keep`；`--plans with a plan that fails the checks is refused before replaying`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（命令行入口照 `scripts/replay-tape.mjs` 的写法；`plan-once.mjs` 不写测试，靠 `--dry` 在 Task 17 里跑过）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check`（两个脚本加进 `check`）过。
- [ ] **Step 5: Commit** — `feat(plan): replay a plan on a tape; run one round on copies`

### Task 15: 画布稿（停下给所有者看）

- [ ] **Step 1:** 读记忆 `workbench-design-canvas.md`；用 claude-artifacts 的 `list_files`、`read_file` 先读画布现状（slug `1fbbf81a-db5b-4d5b-b453-2b62c40afae7`，所有者可能手改过）。在 `Mode` 画板旁边加一块 `ModePlan`，数字照 Task 12 测试里那一天造的（股票用甲乙丙丁，标明是造的）。做法照记忆里那套（脚本同时出 `.dc.html` 和普通 HTML，headless 截图量高度）。
- [ ] **Step 2:** 画什么（只定放哪、说什么，排版画布上定），照设计 §7.10 模式栏：
  - 模式名和读数下面一块"今天的操作"（收盘后是"下一个交易日的操作"）；头一行"模拟账户 · 预案 20:42 定，08:56 改过 · [停手]"，试运行那几天加"试运行"。
  - "做 / 空仓"和一句理由；买、持、不做每条一行，右边是现在的状态（等竞价、在竞价里排着前面多少、等条件、暂停（现在的模式不做）、已挂单、压着、已成交、没成交（原因）、作废（原因））。
  - 点开一条：只在哪些模式做、还要满足、作废条件、买到以后怎么卖、为什么（带证据编号）、哪条线看成什么身份、和所有者定的身份不同时写的那句；买和不做的条目有"作废"（点两次）。头上"整份作废"（点两次）。
  - 没有预案时："今天没有预案"和原因。
  - 这一块下面一行"这是系统给自己的模拟账户定的操作，成交是模拟的。"
  - 原来"允许的打法"和它的"不是买卖建议"不动，排在后面。
- [ ] **Step 3:** 停下，把画布地址给所有者看。他点头前不做 Task 16。

### Task 16: 模式栏"今天的操作"

**Files:** Modify `frontend/mode-page.js`；Test `frontend/test/mode-page.test.mjs`

**Interfaces — Consumes:** `GET /api/plan`、`POST /api/plan/entries/void`、`POST /api/plan/void`（Task 13）、`POST /api/paper/stop`（第一段）。
**Produces:** `export function planBlockHtml(view, { armed, sending, failed, open })`；`createModeUI` 在模式栏亮着时读 `/api/plan`（交易时段每 5 秒，别的时候 20 秒，页面藏起来停），`modePageHtml` 把这一块放在大卡片下面、"允许的打法"前面。

- [ ] **Step 1: 写失败的测试**（照现有 `mode-page.test.mjs`）：`the block shows today's operations with each status`；`after the close it says 下一个交易日的操作`；`no plan: 今天没有预案 and why`；`试运行 is said for the first three days`；`opening a row shows modes, conditions, exits, reasons and the identity note`；`void asks twice and goes out with the token and one opId; a hold has no void`；`停手 goes to /api/paper/stop`；`the note line is always under the block`；`the allowed playbooks and their 不是买卖建议 are still there, after the block`；原来的模式栏测试全过。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3:** 照画布定稿实现。不加新的浏览器文件。
- [ ] **Step 4:** `npm test`、`npm run check` 全过；在 Task 17 的隔离副本里截模式栏浅色、深色各一张，放进 `docs/superpowers/plans/2026-12-19-trading-loop-stage2-acceptance/`。
- [ ] **Step 5: Commit** — `feat(mode): today's operations on the mode tab`

### Task 17: 隔离副本上验收（真实模型 ≤ 10 轮）

写进 `docs/superpowers/plans/2026-12-19-trading-loop-stage2-acceptance.md`。

- [ ] **Step 1: 拷贝。** scratchpad 下建 `work/`；`plan-once.mjs` 只读地拷 `~/.lunhui/workbench`、`~/.lunhui/workbench-cache` 进去（它自己会拷）。先确认 `npm run codex:status`（根目录）是登录的；没登录就停下汇报。
- [ ] **Step 2: 只建证据（不算次数）。** 四轮各跑一次 `--dry`（目标日用最近一个有带子的交易日，竞价那一轮带 `--tape`）。记：每份多大、几条线、几只股票、砍了什么；`grep` 证据里没有手工持仓的代码、没有 `trades.jsonl` 里的任何一行。
- [ ] **Step 3: 真跑（每次记一行：第几次、哪一轮、几个响应、几次工具调用、几秒、过没过、为什么）。** 先盘后那一轮 `--yes`；过了再盘前、午间、竞价后各一次。没过的看原因，改提示或证据后再跑；合计到 10 次就停，不管验没验完。
- [ ] **Step 4: 对每份过了的预案验**（设计 §12"预案"）：通过校验；每条理由的编号在证据里、说得通；没有范围外的股票；卖法齐全；所有者定过身份的票，要么照用、要么 `ownerDiffers` 说了为什么。不验赚不赚。
- [ ] **Step 5: 回放**（设计 §14 第二段）：`replay-plan.mjs --tape <12-21 的带子拷贝> --plans <盘后、竞价后两版>`（没有 12-21 的带子就用手工改代码的一份过了的预案配那天的带子）。对：条件到了，下一眼之内有委托或"没下单"；09:15 的排板、09:20 以后的竞价买卖、竞价后那一版交上来就生效、它定下的单 09:30:00 报出；竞价成交的价和量；没排到的接着在板上排。逐条抄带子上的那几眼作证。
- [ ] **Step 6: 起副本看页面**（照记忆 `workbench-isolated-verify.md`；端口 4176 起；`LUNHUI_PLAN_MODEL=off`、`LUNHUI_LINES_MODEL=off`，把 Step 3 过了的一版写进副本的 `paper-plans.jsonl`）：模式栏"今天的操作"每一条的状态和账本对得上；作废一条走得通；截 Task 16 的两张图。
- [ ] **Step 7:** 验收文件：哪天、真实调用几次（逐次一行）、每份预案的验法和结论、回放的对照、页面的截图、没验到的。**Commit** — `docs(plan): the stage 2 acceptance`

### Task 18: 收尾

- [ ] `npm --prefix frontend run check`、`npm --prefix frontend test` 全过，贴结果和测试数。
- [ ] 对一遍设计 §14 第二段的七条，每条写在哪个测试或验收文件里看得到；对一遍 §12"预案"两条。
- [ ] 停下汇报：分支、提交、测试数、真实模型调用几次、Task 1 的结论（开盘竞价读法对不对、`LUNHUI_PLAN_AUCTION` 默认是什么）、验收结论、新增浏览器文件（应为"没有"）、新接口、"要所有者定的"第 1 条的答复和做了没有。不推送、不开 PR、不重启。合并、上线（重启常驻服务、要不要在 LaunchAgent 里加 `LUNHUI_KEEP_AWAKE=on`）、试运行 3 天后清零还是接着算，都等所有者开口。

---

## 已知的风险

- 开盘集合竞价的显示到 Task 1 才核；核出来不一样，竞价里的四种整个关掉，第二段上线时只剩开盘买、打板、低吸。
- 竞价后那一轮只有三分半；模型一轮 16 到 82 秒，最长 180 秒，偶尔赶不上，那天照盘前那一版。
- 模型和起名、答案共用一个车道；收盘后起名加答案跑得久，盘后那一轮可能拖到 21:30 才起跑。
- 证据是收盘日的事实加今天的盘口，盘前预判（2C）没上线，盘前那一轮少一份证据。
- 交易日历只到 12-31；不补 2027 年，元旦后四轮和盯盘一起停。
- 预案的质量没人知道；试运行 3 天的成绩说明不了什么，页面一直带笔数。
- 机器睡了下午盘没人盯（"要所有者定的"第 1 条）。
