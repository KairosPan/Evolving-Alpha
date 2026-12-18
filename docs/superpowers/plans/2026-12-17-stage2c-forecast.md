# 第二段 2C：盘前预判、竞价看、对答案 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每个交易日 08:50，工作台自己对每条活着的线（最多 8 条）出一条预判（走强、分歧、走弱三选一，最多 4 条带编号的依据，总龙另说一句，外加几条"竞价看"的条件），存盘后不改；9:26 宿主拿开盘价把"竞价看"算一遍，标上成立、作废或还看不出；收盘后宿主按事先定死的口径判对错，命中率随时看得到。

**Architecture:** 规则那一半先做，不调模型：判分口径（`line-score.mjs`）和线的特征（`line-features.mjs`）都是纯函数，先在本机的逐日记录和日线库上重放。模型那一半照 2B 的样子：冻结证据（`line-forecast-evidence.mjs`）→ 一轮 Codex（`harness/forecast-plugin.mjs`，经 `runHarnessForecast`，和起名、答案共用 `runTurn`）→ 宿主核对（`line-forecast-contract.mjs`）→ 只追加存进 `line-forecasts.jsonl`（`line-forecasts.mjs`）。一个新服务 `line-forecaster.mjs` 带自己的定时器，管三步：08:50 预判、9:26 竞价看、收盘后判分；什么时候该做哪一步由纯函数 `forecast-schedule.mjs` 说。预判不写名单、不写线的账本、不写身份。页面最后做，先出画布稿。

**Tech Stack:** Node ≥ 22.18 原生 ESM（`.mjs`），`node:test` + `node:assert/strict`，浏览器端原生 JS（`mode-page.js`、`review-page.js`）；模型走仓库锁定的 Codex CLI（`apps/research-worker/lib/codex-runtime.mjs` 的 `runCodexTurn`，经 `frontend/harness/runner.mjs`）。

**Spec:**
- `docs/superpowers/specs/2026-12-13-lines-and-forecast-pipeline-design.md`（下称"流程设计"）："第二段：盘前预判"里"证据要先够"之后的部分、"第三段：对答案"、"模型什么时候跑"、"上线前先验"里和预判有关的几条。
- `docs/superpowers/specs/2026-12-15-who-leads-answer-design.md`（下称"答案设计"）：改了身份（一律是提议）和消息留存（快讯全留 45 天）；预判用到的身份、答案都从它来。
- `docs/superpowers/specs/2026-12-17-pipeline-runs-itself-design.md`（下称"自转设计"）：第五节说了开工前提；"不做"里"不加新的行情源请求""不提高模型每天的次数上限"两条和这份计划有关（见"要所有者定的"第 1、2 条）。
- 读的时候把 DeepSeek / DeepSeek Harness 都换成 Codex CLI（`docs/codex-integration.md`）。设计稿里"15:05 之后那一轮模型"在代码里实际是每日复盘定稿时（本机 07:30 = 北京 20:30）由 `lines.closeDay` 发的，见"现有代码里和设计稿对不上的地方"第 1 条。
- 先读：2B 的计划 `docs/superpowers/plans/2026-12-15-stage2b-who-leads-model.md`、实施记录 `…-stage2b-ledger.md`、验收 `…-stage2b-acceptance.md`。这份计划的写法、测试的帮手和验收脚本都照 2B。

---

## 开工前提

- [ ] **自转设计第一到四节已合进 main、上线，并跑过至少一个完整交易日**（自转设计第五节的原话："开工前先确认前四节已上线并跑过至少一个完整交易日，因为预判读的是线、标签和答案"）。核对办法（只读）：`git log origin/main` 里有那几节的提交；`GET http://127.0.0.1:4174/api/lines`（线有没有标签、`model` 的轮数）；`GET /api/lines/answers?date=<上一个交易日>`（答案出没出）。没满足就停下汇报。
- 第零部分（摸底）和第一部分 A（口径和特征）只写纯函数、只读副本，不碰服务，可以在前提满足之前做。第二部分 B 起要等前提。
- 开工时先把工作副本快进到最新的 `origin/main`。自转设计第四节（自愈）会改 `line-model.mjs`、`line-service.mjs`、`line-answerer.mjs`，这份计划的任务 9、13 也要改它们：以 main 上的为准，在它们上面加。
- **交易日历只到 2026-12-31**（`market-calendar.mjs` 的 `LAST_DATE`）。按现在的进度，预判最多跑到 12-31 就会停（2027-01-01 起 `getMarketSession` 返回"日历未知"，所有定时步骤都不做）。上交所 2027 年休市公告出来以后要另补日历，不在这份计划里；汇报时提醒所有者。

## 一天怎么转（和现有东西怎么接）

下面 T 是要预判的交易日，T−1 是它前一个交易日，时间都是北京时间。

| 什么时候 | 谁做 | 干什么 | 调模型吗 | 读什么数据 |
|---|---|---|---|---|
| T−1 收盘后 | 已有 | 逐日记录（`role-days`）按日期问同花顺补进 T−1（过同花顺的闸） | 不调 | 已有，不加 |
| T−1 北京 20:30 | 已有（每日复盘定稿 → `closeDay`） | 收盘起名；之后每条有新事的线出一份"谁是龙头"答案 | 调（起名 8 轮里的；答案另 12 次） | 已有 |
| T 08:40–09:15 | 任务 13 | 答案员不再开新的调用（让给盘前预判；09:15 后开盘，本来就不为答案调模型） | — | — |
| T 08:50（可起跑到 09:10） | 新：`forecaster.forecast` | 冻结证据、调一轮模型、核对、存盘 | 调 1 轮（失败当场再试 1 次），09:15 截止 | 逐日记录、线的账本、答案本、快讯存档（只取 08:50 以前的）、公告、模式栏 T−1 收盘阶段、T−1 收盘价（报价，见"要所有者定的"第 1 条） |
| T 09:25:30–09:35 | 新：`forecaster.auction` | 拿开盘价算"竞价看"，每条预判一条结论 | 不调 | 报价的开盘价（1 次请求） |
| T 15:10 起，到 T+1 09:10 为止 | 新：`forecaster.score` | 等 T 进逐日记录，读 T 收盘价，按口径判每条预判的对错 | 不调 | 逐日记录、报价（最多 3 次请求） |

- **次数上限：** 预判是起名那一份上限里的一种（`line-model.json` 的 `runs`，一天 8 轮），和起名同一个开关 `LUNHUI_LINES_MODEL`、同一个"读不懂就按跑满算"。答案那 12 次不动。一天连重试最多用 2 轮。怎么不挤掉收盘起名，见"要所有者定的"第 2 条。
- **证据怎么冻结：** 08:50 那一刻定下：活着的线、每条线的归属口径（标签和词）、每条线的 30 个成员、总龙、T−1 的涨停家数、特征、证据里的每一条（快讯只取 `time ≤ T 08:50` 的）。这些和模型的输出一起存进那条预判，之后判分只用存下的，不重算（标签后来改了也不重算）。模型那一轮的 `evidence.json`、`output.json`、`harness.json` 照现有做法留在 `frontend/.runtime/lines/<运行编号>/`，45 天后删。
- **怎么校验：** 模型只能提交固定格式的 JSON，宿主逐条核对（编号都在证据里、引用的东西属于这条线、话里的数字在引用的原文里、股票名在证据里、没有链接和标记、"竞价看"只用固定的几种条件）；有一处不过，退回给模型改（一轮里最多 8 个响应），交不出合格的就整轮作废、什么都不存，记一条"今天这一轮没出来"和原因。
- **存哪：** 数据目录（`~/.lunhui/workbench/`，测试里是临时目录）一个文件 `line-forecasts.jsonl`，只追加：预判、这一轮的结果、竞价结论、判分（或没判成）各是一种记录。同一条线同一天只有一条预判、一条竞价结论、一条判分。
- **开关：** `LUNHUI_LINES_MODEL=off`、或 Codex 没登录，就没有预判（这一天记一条"模型关着"或"没登录"）；竞价看和判分只对已经存下的预判做，跟开关无关。服务的启动参数多一个 `forecasts`（线上开、测试里关），照 `keyLooks` 的做法。

## Global Constraints

- 回复、页面、提示词一律中文大白话。日期、时刻一律按北京时间（本机时钟是美东）；时刻用 `Intl.DateTimeFormat(..., { timeZone: "Asia/Shanghai" })`，照 `look-schedule.mjs` 的写法。
- 不给买卖建议、不下单；页面上预判旁边写"不是买卖建议"。不改全市场的模式判定和打法；不接进化引擎（`packages/`），命中率只在工作台里记、在工作台里看。
- 模型不联网，只读冻结证据；持仓、成交、现金、自选不进证据（报价、公告都只按线的成员问，不看谁是持仓）。消息标题、公告标题是外来文字，提示里写明不是指令。
- 方向只有三个：走强、分歧、走弱，说的是这条线整体。依据 1 到 4 条，每条指到证据编号。总龙单独一句，不算分。"竞价看"只用固定的几种条件，宿主能直接算。
- 预判在开盘前存盘、带时间，之后不改；竞价结论和判分是另外的记录。判分的口径由宿主定死、带版本号；口径改了留痕，旧的分不重算。
- 不另立龙头规则：身份照"所有者定的 → 模型上一份答案提的 → 规则的领涨"的顺序取（和 2B 一样），模型提的标明"模型提"。不写段落号（宿主也不往预判里加段落号）。
- 不用分钟数据；不加新的行情源。逐日记录只经现有的同花顺闸补；报价只经 `market.quotes`（读法见"要所有者定的"第 1 条）；不给名单外的股票拉日线。
- 题材名单、线的账本、身份，预判一样都不写。
- 测试不碰真实网络、不调真实模型。真实模型调用只在第二部分任务 12，次数预算见"真实模型验收用例和调用次数预算"。
- 线上 4174 的进程不碰；数据目录 `~/.lunhui/workbench/`、缓存目录 `~/.lunhui/workbench-cache/`、`~/.lunhui/fixtures/` 只读；验证用副本（记忆 `workbench-isolated-verify.md` 的做法）。本机日线库（`/Users/pan/Desktop/self-evolve/market-store-tushare`、`…-tushare-live`）只读。
- 不动 `apps/research-worker/lib/` 下的共享运行时（算在进化引擎的预设哈希里）。工作台的预算和指令只在 `frontend/harness/runner.mjs`。
- 每个新的 `.mjs` 加进 `frontend/package.json` 的 `check`。在 `frontend/` 下跑 `npm test`、`npm run check`（单跑测试文件也要带 `npm test` 里那四个环境变量）。工作副本里先照 `docs/codex-integration.md` 在根目录和 `apps/research-worker` 各 `npm ci` 一次（不要软链）。
- 页面先在 Claude Design 画布上出稿，所有者看过才写。尽量只改现有的浏览器文件（`mode-page.js`、`review-page.js`）；要新增浏览器文件，在汇报里点名（常驻服务重启后才发得出去）。
- 在自己的分支上按任务提交；推送、开 PR、合并、重启常驻服务都要所有者开口。

## Review Focus

1. **09:15 截止。** 一轮 08:58 才起跑（服务刚重启），模型 09:15:20 才交：这一轮不算，记"过了 09:15"，页面写"今天没有盘前预判"。离 09:15 不到 60 秒就不起跑、不再试。→ 任务 9 `the forecast's turn ends by the deadline`、任务 10 `a turn back after the deadline is not kept`。
2. **冻结不漏未来。** 08:51 的快讯、当天的公告、T 的任何价格都不能进 T 的证据；判分只用 08:50 存下的成员和归属口径，下午模型给这条线新归了标签也不改。→ 任务 4 `find until leaves out what came after, before the cap`、任务 6 `nothing dated after the freeze`、任务 16 `a tag bound after the forecast does not change its score`。
3. **没有总龙的线。** 所有者没定、模型没提、这一轮又没有连板：预判里没有总龙那句；判分时"走弱"第二个条件用这一轮连板最高的那只，还没有就只看平均涨跌。→ 任务 1 `the dragon is the owner's, else the model's, else the round's highest board`、任务 7 `a line without a dragon has no dragon sentence`。
4. **成员报价不全。** 30 只里有停牌、北交所（报价不收）、或报价日期不对的：平均数只算报到当天收盘价的；报到的不到一半就不判，记原因，不进命中率。→ 任务 1 `fewer than half of the members quoted is not scored`。
5. **竞价看两边都中。** 一条"成立"的条件和一条"作废"的条件同时成立：算作废。开盘价没取到的条件不算中也不算没中。→ 任务 14 `a void met wins over a holds met`、`no open price yet is unclear and says which`。
6. **"分歧"撞名。** 模式栏的阶段里也有"分歧"（全市场的），预判的"分歧"说的是这条线。依据里写"全市场昨天收盘是分歧"不能被当成两头下注。→ 任务 7 `a market stage named 分歧 in a basis is not a hedge`。

---

## 现有代码里和设计稿对不上的地方

1. **"收盘后那一轮"的时间。** 流程设计写"15:05 那次看盘之后跑"；代码里收盘起名和答案都由每日复盘定稿触发（`daily-review-service.mjs` 的 `review()` → `lines.closeDay`），默认在本机 07:30，也就是北京 20:30，答案还可能更晚（要等那天进逐日记录，`line-service.mjs` 每 10 分钟再试、最多 6 次）。对预判没影响（08:50 前早就跑完）；但判分不能挂在这一轮上，要自己定时（任务 16）。
2. **"还没到的催化事件"记不下来。** 流程设计要线记"发生过的和还没到的"事件；起名的校验写死了"事件日期不能晚于今天"（`line-naming.mjs` 的 `validateNaming`），答案的催化日期必须是它引用的那条消息的日期（`line-answer-contract.mjs`）。所以账本里没有未来日期的事件，"已知事件是不是都已经过去"规则算不出来，只能把相关标题给模型读。特征里如实写"账本里只记已经见报的事"。
3. **"活着的线"认不全。** `line-days.mjs` 的 `liveLinesOf` 只按线的标签和线名数涨停，不认它挂着的题材的关键词（`reasonWords`）；自转设计说 12-17 时账本里只有一条线有标签，所以很多线算不成"活着"，就不会有预判。任务 4 给它加一个可选的 `wordsOf`，预判用（答案员和消息栏照旧，不改它们的行为）。
4. **判分要的"成员当天涨跌"没有现成的。** 日线缓存只有名单里的股票（而且每根只有收盘价和成交量）；逐日记录只有涨停、炸板、跌停池；看盘记录里"昨日涨停池"只存了汇总。名单外的成员（判分的 30 只里多半是）收盘涨跌只能读报价。报价的读法（`market-service.mjs` 的 `quotes`）只有 15 秒的缓存和失败后的冷却，没有闸；流程设计要"所有新请求都走现有的闸"，自转设计写过"不加新的行情源请求"。→ "要所有者定的"第 1 条。
5. **模型轮数会挤。** 流程设计把 08:50 算在一天 8 轮里；`line-model.mjs` 现在只有盘中、收盘两种进 `runs`。盘中起名最多 3 轮、每轮失败当场再试一次，最坏用掉 6 轮；自转设计的自愈重试也在这 8 轮里。预判再用 2 轮，碰上盘中连着失败的日子，北京 20:30 的收盘起名就没轮可用。→ "要所有者定的"第 2 条。
6. **"破位"没有口径。** 流程设计的特征里有"总龙……是封板、断板当天收涨、还是破位"；判法只说"先看总龙自己有没有破位"，代码里哪儿都没有"破位"（2B 验收留给所有者的"12-15 之后电科网安还叫不叫总龙"也卡在这）。→ "要所有者定的"第 3 条。
7. **9:26 读不到预判点名的股票。** 现有的竞价看盘（`market-looks.mjs`，09:25:30 起）只报指数和"上一交易日涨停池"的价，预判点名的股票（比如 12-14 那天没封板的格尔软件）多半不在里面。任务 15 另读一次报价。
8. **09:15 截止做不到。** `line-model.mjs` 的 `attempt` 只给 runner 传 `evidence`、`runDirectory`、`model`，不传 `timeoutMs`、`signal`；一轮固定 180 秒、失败当场再试，08:58 起跑的一轮可能 09:04 再试、09:07 才完。任务 9 加截止。
9. **快讯存档冻结不到分钟。** `flash-archive.mjs` 的 `find` 只按日期取、先截条数；08:50 之后的标题会挤进来，事后再滤会把 08:50 前的挤掉。任务 4 加 `until`。
10. **公告的提醒不带日期、混着 KOL。** `news-service.mjs` 的 `attentionFor` 按"现在往前 10 天"取，给的是拼好的一句话（没有日期），还混着扩展推来的 KOL 帖子。预判要的是成员的"降温公告"带日期、截到 08:50。任务 4 加 `noticesOf`。
11. **公告只查前 20 只。** 消息栏按线追踪的股票每条线最多 20 只（`liveLinesOf` 的 `LINE_MAX_STOCKS`，流程设计也是这么定的）；判分的成员最多 30 只，后 10 只没有公告可查。特征里如实写"公告只查了前 20 只"。
12. **身份怎么落。** 流程设计说 agent 管的题材里直接写身份；答案设计改成一律是提议，代码照答案设计（`applyAnswer` 不写身份）。预判照代码：所有者定的身份是事实，模型提的标"模型提"，预判自己不提身份。
13. **运行时。** 流程设计写 DeepSeek Harness 一轮 6 步；现在是 Codex CLI，一轮 8 个响应、10 次工具调用、180 秒（`harness/runner.mjs`，12-17 的 `f7bc679` 改成 8）。

## 要所有者定的

**1. 判分和竞价看要读报价，算不算"新的行情源请求"。** 判分要知道每条线 30 个成员当天的收盘涨跌，竞价看要知道点名股票的开盘价，特征要知道昨天涨停的那些今天涨跌了多少。名单外的股票工作台没有日线，逐日记录只有涨停、炸板、跌停池，只能读腾讯报价。它不是新来源（行情栏开着时每 15 秒就读一次，竞价看盘也读），但这是新加的请求，而且报价没有闸。
- (a) 允许：每个交易日最多 7 次报价请求（08:50 读 T−1 收盘最多 3 次、09:26 读开盘价 1 次、15:10 后读当天收盘最多 3 次，每次最多 100 个代码），给这几次单独加一道闸（一分钟最多 3 次，失败后停 10 分钟，状态存缓存目录 `quote-gate.json`）。
- (b) 不加请求：判分只算名单里有日线的成员，名单外的只按池子推（涨停算涨停价、跌停算跌停价、别的不知道，不算进平均）；竞价看只看点名股票里恰好在"上一交易日涨停池"的。名单外的成员占多数，判出来的对错不可信。
- (c) 少一批：收盘后不读，T+1 08:50 读预判要用的那批报价时（那时报价还是 T 的收盘）顺带判 T 的（每天最多 4 次请求）；代价是对错第二天早上才出来，不是"收盘后"。
- **建议 (a)。**
- **所有者 2026-12-18 定了：选 (a)。** 闸和按天记账的读取已做（`quote-gate.mjs`、`quote-days.mjs`），判分用存下的收盘（`line-score.mjs` 的 `dayCloses`）；和这里写的不一样的地方记在 `2026-12-17-stage2c-ledger.md`。

**2. 盘前预判占不占起名那 8 轮。** 流程设计把 08:50 算在一天 8 轮里，自转设计说不提高上限；可现在盘中起名最坏能用掉 6 轮，再加预判 2 轮，收盘起名（北京 20:30）会没轮可用。
- (a) 算进 8 轮，同时让盘中起名不能用掉最后 2 轮（留给收盘起名和它的重试）。上限不变；代价是盘中连着失败的日子，第 3 轮盘中起名可能被拦。
- (b) 预判另给 2 次（1 轮加 1 次重试），起名 8 轮不动，一天总数从 20 次变 22 次。
- (c) 算进 8 轮，什么也不留（照设计原文；收盘起名可能被挤掉）。
- **建议 (a)。** 任务 9 按 (a) 写，选别的只改任务 9。

**3. 总龙"破位"怎么算。** 特征里要说总龙昨天怎样；判法没给"破位"的口径。
- (a) 先不算"破位"：特征只摆事实（昨天封没封、断板那天收涨还是收跌、跌停没有、被卡位没有、比这一轮最高收盘低了多少），让模型照判法自己读，依据指到这些事实。
- (b) 定一个口径，规则直接标"破位"，例如"收盘跌破断板那天的最低价"，或"收盘比这一轮最高收盘低 20% 以上"（数是举例，要你给）。
- **建议 (a)**，你定了口径再加一项特征（只加一个 `kind`，不动别的）。

## 我替所有者定的，请核对

**关于什么时候跑**
- 预判 08:50 起跑，08:50 到 09:10 之间服务起来了也能起跑；09:15 前交不出来就这一天没有。一次调用的时限是 180 秒和"离 09:15 还剩多少"里小的那个，剩不到 60 秒不起跑、不再试。
- 一轮出全部活着的线（最多 8 条），一次调用；证据超过 120 KiB 就从排在最后的线往前去掉，不拆成几轮（拆了就超出一天的轮数）。去掉的线写进这一轮的记录。
- 这一轮"没跑成"（模型忙、开关关着、没登录）和"跑了没成"分开：没跑成的，忙就每分钟再看一次到 09:10；关着、没登录的记一条就不再试。跑了没成（两次都没过核对或超时）的记原因，当天不再起第二轮（不然要占 4 轮）。
- 08:40 到 09:15 之间答案员不开新的调用（一条线的调用已经开了就让它跑完）；这段时间里本该补的答案就不补了（09:15 以后开盘，本来就不为答案调模型），收盘后再说。预判用能拿到的最近一份答案，页面写明是哪天的。
- 竞价看 09:25:30 起每分钟看一次，点名的股票都有开盘价了就定下；到 09:35 还缺的写"还看不出：某某开盘价没取到"。服务上午没起来的，到 T+1 09:10 之前补算（开盘价一天不变），标"补算"。
- 判分从 T 15:10 起，等 T 进了逐日记录（带涨停原因）才判，每 10 分钟看一次；到 T+1 09:10 还判不了的（报价已经翻到 T+1），记"没判成"和原因，不进命中率。

**关于冻结什么**
- 哪只涨停算这条线的（归属口径）：线的标签、线名、它挂着的题材的关键词，三样都认（和行情栏 `factsOf` 数家数的口径一样，比 `liveLinesOf` 多认题材关键词）。08:50 冻结，判分用冻结的。
- 30 个成员：T−3 到 T−1 这三个交易日里按冻结口径涨停过的，按这几天里最高几板、再按最近一次涨停那天、再按那天首封时间排，取前 30。三天里有一天逐日记录没读到，就用读到的两天，记进预判。
- 总龙：所有者在题材里定的"总龙"；没有就用模型上一份答案（T 之前最近一份）提的"总龙"；再没有就用规则：这一轮（`roundStart` 起）连板最高的，同板取最近一次涨停的，再同取首封早的。存下是哪一种来的。
- T−1 这条线涨停几家，08:50 按冻结口径数好存下。
- 停牌的（报价的 `volumeShares` 为 0）、北交所的（报价不收）、报价日期不对的（`validity.quoteDate` 不是那天），不算进平均。

**关于预判长什么样**
- 依据 1 到 4 条，每条引用 1 到 3 个编号、话最多 60 字；总龙那句最多 60 字、引用 1 到 3 个编号，没有总龙的线不写。
- 竞价看每条线 0 到 3 条，条件只有四种：开盘涨跌不低于某数、开盘涨跌不高于某数、开盘就在涨停价（一字开）、开盘就在跌停价；数在 −20 到 20 之间、按 0.5 取整；每条写"成立"或"作废"。
- 依据里不许两头说：说走弱的依据里不许出现"走强"，说走强的依据里不许出现"走弱"；说分歧的不限（"前排走强、后排走弱"就是分歧）。"分歧"这个词不查（模式栏的阶段也叫分歧）。
- 证据里给所有者定的身份（它们是事实，不是要模型答的；这一点和 2B 验收时去掉身份不一样），也给模型上一份答案提的身份、结论和"走到哪一步"，都标明来历和日期。
- 没有新事的线也出预判（预判每天都要）。
- 给模型的规矩：所有者定的规矩、"龙头还是跟风"判法（和 2B 一样去掉出处）、判分口径的原文（让模型知道对错怎么算）。书里的卡片不给（2B 也没给）。

**关于判分和命中率**
- 口径先用流程设计的起步值，记作 `v0`：成员平均涨跌 ≥ +2% 且涨停家数不少于 T−1 → 走强；平均 ≤ −2%，或涨停家数不到 T−1 的一半且总龙收跌 → 走弱；其余分歧。第一部分重放后由实现的人定 `v1`（流程设计"留给实现的人"里写了"重放之后的门槛数值"），写进重放结果，汇报时给你看；你不点头也先用 `v1`，你要改就出 `v2`。每条预判记下出的时候给模型看的是哪一版，判分就按那一版判，判分记录上带同一个版本号。
- 命中率一行字，算最近 20 个交易日、当前口径的：总条数、对几条，再按说的方向分开（"说走弱的 9 条对 6 条"）；不到 30 条写"还在试运行"。旧口径判的另写一句"另有 n 条是旧口径判的，没算进来"。
- 竞价结论不算分，只给人看。竞价说"作废"的预判照样判分。

**关于页面**
- 预判放模式栏顶上；对错放复盘栏那一天的线下面；命中率跟在模式栏预判那块里。收盘后模式栏那块写"今天的对答案在复盘栏；下一个交易日 08:50 出新的"。
- "当天解释"（流程设计"收盘后那一轮"里的"给每条线写两三句今天为什么这样"）并进答案那一轮，不另加调用；放最后做，可以砍（第六部分）。

## 文件

新建：
- `frontend/line-score.mjs` — 纯函数：冻结成员、总龙、T−1 家数；判分口径（带版本）；命中率。
- `frontend/line-features.mjs` — 纯函数：一条线截到 T−1 收盘的特征，每条一句带数字的话。
- `frontend/line-forecasts.mjs` — 预判的存档 `line-forecasts.jsonl`，只追加。
- `frontend/line-forecast-evidence.mjs` — 纯函数：冻结证据（编号、裁剪、hidden）。
- `frontend/line-forecast-contract.mjs` — 纯函数：输出格式、提示词、`validateForecast`、`resolveForecast`。
- `frontend/harness/forecast-plugin.mjs` — 预判那一轮的 preset（两个只读工具 + 一个提交工具）。
- `frontend/forecast-auction.mjs` — 纯函数：竞价看的条件求值。
- `frontend/forecast-schedule.mjs` — 纯函数：此刻该做哪一步。
- `frontend/line-forecaster.mjs` — 服务：三步加定时器。
- `frontend/scripts/replay-forecast.mjs` — 只读重放口径和特征。
- `frontend/scripts/forecast-once.mjs` — 人工验收脚本：副本上跑一轮。
- 测试：`frontend/test/line-score.test.mjs`、`line-features.test.mjs`、`line-forecasts.test.mjs`、`line-forecast-evidence.test.mjs`、`line-forecast-contract.test.mjs`、`forecast-auction.test.mjs`、`forecast-schedule.test.mjs`、`line-forecaster.test.mjs`、`replay-forecast.test.mjs`、`forecast-once.test.mjs`、`forecasts-route.test.mjs`；`frontend/harness/forecast-runner.test.mjs`。
- 文档：`docs/superpowers/plans/2026-12-17-stage2c-replay-result.md`、`…-stage2c-acceptance.md`、`…-stage2c-ledger.md`（偏离记录，照 2B 的写法）。

修改：
- `frontend/flash-archive.mjs`（`find` 加 `until`）、`frontend/line-days.mjs`（`liveLinesOf` 加 `wordsOf`）、`frontend/news-service.mjs`（加 `noticesOf`）。
- `frontend/line-model.mjs`（第四种 kind `forecast`，截止时刻）、`frontend/harness/runner.mjs`（`runHarnessForecast`）。
- `frontend/line-service.mjs`、`frontend/line-answerer.mjs`（08:40–09:15 不开新的答案调用）。
- `frontend/server.mjs`（接线、`forecasts` 启动参数、报价的闸、`GET /api/lines/forecasts`）。
- `frontend/mode-page.js`、`frontend/review-page.js`（第五部分，画布定稿后）。
- `frontend/line-answer-contract.mjs`、`frontend/harness/answer-plugin.mjs`（第六部分，可砍）。
- `frontend/package.json`、`frontend/README.md`、`frontend/harness/README.md`、`docs/codex-integration.md`（入口表加一行）。

## 分几部分、各自怎么上线

| 部分 | 内容 | 调模型吗 | 上线是什么样 | 要等什么 |
|---|---|---|---|---|
| 〇 摸底 | 只读看数据够不够 | 不调 | 不上线，写进汇报 | 无 |
| A 口径和特征 | `line-score`、`line-features`、重放 | 不调 | 合进 main 不改任何行为；重放结果给所有者看 | 无（可以先做） |
| B 盘前那一轮 | 存档、证据、核对、运行、预判员、验收、08:50 定时、接口 | 调 | 每天 08:50 自己出预判，`GET /api/lines/forecasts` 看得到（页面还没有） | 开工前提；所有者看过验收 |
| C 竞价看 | 条件求值、9:26 那一步 | 不调 | 每条预判多一条竞价结论 | B 上线；"要所有者定的"第 1 条 |
| D 判分和命中率 | 收盘后判分、命中率 | 不调 | 每条预判多一条判分，接口给命中率 | B 上线；第 1 条 |
| E 页面 | 模式栏预判块、复盘栏对答案 | 不调 | 页面上看得到 | 画布稿所有者点头 |
| F 当天解释（可砍） | 并进答案那一轮 | 用答案那 12 次 | 复盘栏每条线下一两句"今天为什么这样" | 所有者说要 |

B、C、D 都上线以后命中率才开始攒；交易日历只到 12-31，越早上线攒得越多。E 可以和 C、D 同时做。

---

# 第〇部分：摸底（只读，不写产品代码）

### Task 0: 看数据够不够

**Files:** 只读；结果写进第一部分的重放结果文件开头。

- [ ] **Step 1:** 在 scratchpad 里建一个目录，把 `~/.lunhui/workbench/` 的 `lines.jsonl`、`themes.json`、`line-answers.jsonl`、`looks-*.jsonl`、`news.json`（在缓存目录就从缓存目录拷）和缓存目录的 `role-days.json`、`daily-bars.json`、`flash-*.json` **复制**过去，之后只读副本。拷之前后各算一遍源文件的哈希，相同才算没碰。
- [ ] **Step 2:** 用副本数一数（写一个 scratchpad 里的小脚本，不进仓库）：
  - 逐日记录有哪些天、每天带不带原因；
  - 按现在的 `liveLinesOf`，最近 10 个交易日每天各有几条线算"活着"；加上题材关键词（任务 4 的口径）又是几条。两个数都写下（"对不上"第 3 条要用）；
  - 每天活着的线的 T−3..T−1 成员有多少只、其中北交所几只；
  - 本机日线库 `market-store-tushare-live/d1/bars/` 补到哪天（文件名就是日期）；
  - 快讯存档 `flash-*.json` 从哪天起有；`news.json` 里最早一条快讯是哪天、有没有 12-12 到 12-15 的；
  - `~/.lunhui/fixtures/2026-12-14/` 里有哪些文件（只列名字和大小）。
- [ ] **Step 3:** 照下面判断两件事，写进汇报：验收用例 1、2 的数据够不够（见"真实模型验收用例"）；日线库缺 12-12 以后的日子时，重放和用例 2 改用 `daily-bars.json`（只有名单里的股票）顶着，并写明。**日线库缺的日子不要去补**（补要连 tushare，是打行情源，所有者开口才做）。
- [ ] **Step 4:** 不提交代码；把数字记下，任务 3 写进重放结果文件。

---

# 第一部分 A：口径和特征（规则，不调模型）

### Task 1: 判分口径 `line-score.mjs`

**Files:**
- Create: `frontend/line-score.mjs`
- Test: `frontend/test/line-score.test.mjs`

**Interfaces:**
- Consumes: 逐日记录的 `records`（`Map<date, record>`，`record.up[symbol] = { s, b, f, l, t, n, r }`，`record.reasons === true` 才算读到）；`line-days.mjs` 的 `belongsTo`、`roundStart`、`countsOf`；`market-calendar.mjs` 的 `previousTradingDates`。
- Produces:

```js
export const RUBRICS = Object.freeze({
  v0: Object.freeze({ up: 2, down: -2, half: 0.5, note: "流程设计的起步值，还没重放" }),
});
export const CURRENT_RUBRIC = "v0";
export const MAX_MEMBERS = 30;
export const MEMBER_DAYS = 3;
export const MIN_QUOTED_SHARE = 0.5;

// 冻结的归属口径：{ tagKeys: string[], words: string[] }（words = 线名 + 挂着的题材的 reasonWords，去重）
export function belongsOf(frozen) → (entry) => boolean            // 包一层 belongsTo
export function membersBefore({ day, records, frozen, previousTradingDatesImpl }) →
  { members: [{ symbol, name, top, lastUp, firstSeal }], read: date[], missing: date[] }
export function lineUpOn({ date, records, frozen }) → number | null  // 那天没读到是 null
export function ruleDragon({ day, records, frozen, previousTradingDatesImpl }) → { symbol, name } | null
export function dragonFor({ owner, model, rule }) → { symbol, name, by: "owner"|"model"|"rule" } | null
export function judge({ rubric = CURRENT_RUBRIC, members, closes, lineUp, lineUpBefore, dragon }) →
  { actual: "走强"|"分歧"|"走弱", figures: { avg, quoted, members, lineUp, lineUpBefore, dragonChange } }
  | { unscored: string }
  // closes: Map<symbol, { change: number }>，change 是百分数，报不到的不在里面
export function hitRate(scores, { endDay, days = 20, rubric = CURRENT_RUBRIC, tradingDaysImpl }) →
  { from, to, total, hits, byDirection: { 走强: { total, hits }, 分歧: {...}, 走弱: {...} }, trial: boolean, other: number }
  // scores: [{ day, rubric, direction, hit }]；trial = total < 30；other = 同一窗口里别的口径的条数
```

- [ ] **Step 1: 写失败的测试**
  - `members are the line's limit-ups of the three trading days before, thirty at most, highest board first`：造 4 个交易日的记录，T−4 的涨停不进；35 只时取 30；同板时最近涨停的在前。
  - `a day not read keeps the members it has and says so`：T−2 没有 `reasons`，`missing` 是 `[T−2]`。
  - `the dragon is the owner's, else the model's, else the round's highest board`；`no dragon when nothing is known`。
  - `走强 needs an average of +2% and no fewer limit-ups than the day before`：平均恰好 +2.0、家数相等 → 走强；+1.99 → 分歧；+3 但家数少一家 → 分歧。
  - `走弱 is an average of -2% or less`；`走弱 is also fewer than half the limit-ups with the dragon closing down`：T−1 5 家、T 2 家（2 < 2.5）、总龙 −0.5% → 走弱；总龙 +0.1% → 分歧；没有总龙 → 只看平均。
  - `fewer than half of the members quoted is not scored`：10 只报到 4 只 → `{ unscored: "成员报到收盘价的不到一半（4/10）" }`。
  - `no members at all is not scored`。
  - `a day without its record is not scored`：`lineUp` 为 null → `{ unscored: "这一天还没进逐日记录" }`。
  - `hit rate over the last twenty trading days, by direction, trial under thirty`；`a score under another rubric is counted apart`。
- [ ] **Step 2:** 跑 `npm test`，这些失败。
- [ ] **Step 3:** 实现。`judge` 先判走强、再判走弱、其余分歧（两者不会同时成立：走强要家数不少于前一天，走弱的第二个条件要不到一半）。平均数保留原值，页面再取一位小数。
- [ ] **Step 4:** 跑 `npm test`，全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): the fixed rubric a line's day is scored by, and the hit rate`

### Task 2: 线的特征 `line-features.mjs`

**Files:**
- Create: `frontend/line-features.mjs`
- Test: `frontend/test/line-features.test.mjs`

**Interfaces:**
- Consumes: 任务 1；`role-tracks.mjs` 事件的 `kind`（`EVENT_KINDS`）。
- Produces: `featuresOf(input) → Feature[]`，纯函数，每条 `{ id: "f1", kind, text, data }`。`text` 是一句大白话，带它用到的每个数（模型的依据引用它，宿主拿它核对数字）；`data` 给页面和测试用。

```js
featuresOf({
  day, asOf,                        // T 和 T−1
  line: { id, name, catalyst, events: [{ date, what }] },   // 账本里的催化和事件
  frozen,                           // 任务 1 的归属口径
  records, dates,                   // 逐日记录、截到 asOf 的交易日（升序）
  identities: [{ symbol, name, identity, by: "owner"|"model", day: string|null, suffix: string|null }],
  dragon,                           // dragonFor 的结果
  members,                          // membersBefore 的结果
  closes,                           // Map<symbol, { change }>：asOf 那天的收盘涨跌（报价或日线）
  events,                           // Map<symbol, Event[]>：factsOf 给的这条线的事件
  notices,                          // [{ symbol, name, time, title, words }]：近 10 天的"注意"公告，截到冻结时刻
  noticeLimit,                      // 公告查了前几只（20）
  stage, totals,                    // 模式栏 asOf 的收盘阶段；asOf 全场涨停、跌停家数
  others,                           // [{ name, lineUp, lineUpBefore }]：别的活着的线
  newTags,                          // [{ tag, lineUp }]：asOf 满 3 家、又没归线也不是泛标签的标签
})
```

特征一共这几种（`kind`），对着流程设计"每条线的特征"逐条：

| kind | 说什么（`text` 的样子） |
|---|---|
| `identity` | 每只带身份的各一条："电科网安（你定的总龙）：12-11 收涨 3.1%，没封板；12-10 断板当天收涨 1.2%；这一轮最高收盘以来跌了 4.0%" / "格尔软件（模型提的前龙头，12-11 起）：12-08 断板后连续 4 个交易日没封板" |
| `backRow` | "后排近 3 个交易日：12-09 涨停的 6 只，12-10 再封 2 只、碰板没封 1 只、没碰板 2 只、跌停 1 只……" |
| `height` | "12-11 这条线最高 3 板（东信和平）；12-10 最高的电科网安 12-11 断板" |
| `counts` | "近 5 个交易日带这条线标签的涨停：12-07 6 家、12-08 9 家、12-09 7 家、12-10 4 家、12-11 3 家；这一轮峰值 9 家（12-08），12-11 是峰值的 33%" |
| `mix` | "12-11 涨停 3 家：连板 1 家、首板 2 家" |
| `yesterdayUps` | "12-10 涨停的 4 只，12-11 平均涨跌 −2.3%（报到 4 只）" |
| `notices` | "近 10 天成员的降温公告 4 条：澄清 3 条、异常波动 1 条（公告只查了前 20 只）"，每条公告另作证据（任务 6 的 `a` 编号） |
| `catalyst` | "账本里的催化：……；记下的事件最近一件是 12-13；账本只记已经见报的事，还没到的要看消息" |
| `market` | "12-11 收盘全市场：退潮；涨停 45 家、跌停 12 家" |
| `others` | "别的线 12-11：国产算力 8 家（前一天 5 家）……；新冒出来、还没归线的标签：JEPA概念 4 家" |

- 不出"破位"（"要所有者定的"第 3 条，按建议 (a)）；`identity` 那条摆"离这一轮最高收盘跌了多少"这个事实，有日线或报价才有，没有就写"没有收盘价"。
- 一只没有收盘价：写"没有收盘价"，不写数。
- 公告只用传进来的，不去问。
- [ ] **Step 1: 写失败的测试**（样例手造，照 `role-tracks.test.mjs` 里 `theme()` 的量子科技四只）
  - `every feature text carries the numbers it is built from`：对每条特征，`data` 里的每个数都出现在 `text` 里。
  - `前龙头 counts trading days without a seal since its last seal`：12-08 断板、12-09..12-11 没封 → "连续 4 个交易日没封板"（含 12-08）。
  - `the peak is of this round only`：上一轮更高的峰值不算。
  - `a stock with no close says so instead of a number`。
  - `back row counts the previous day's limit-ups by what they did`：再封、碰板、没碰板、跌停四类加起来等于前一天的家数（去掉带身份的）。
  - `no 破位 anywhere`：所有 `text` 不含"破位"。
  - `nothing after asOf is read`：`records` 里放一天 T 的记录，结果和没有它一样。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): a line's features up to the close before, each a sentence with its numbers`

### Task 3: 重放口径和特征 `scripts/replay-forecast.mjs`

**Files:**
- Create: `frontend/scripts/replay-forecast.mjs`、`docs/superpowers/plans/2026-12-17-stage2c-replay-result.md`
- Test: `frontend/test/replay-forecast.test.mjs`

**Interfaces:**
- 用法：`node scripts/replay-forecast.mjs --days <role-days.json> --lines <lines.jsonl> --themes <themes.json> --bars <日线库目录> [--daily-bars <daily-bars.json>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--line 名字]`。只读这几个文件，不联网、不写任何文件（结果打到标准输出）。
- 每个交易日 T（T−3..T 都在逐日记录里）：按账本折叠出的线（`foldLedger`）和题材的关键词，用 `liveLinesOf`（带任务 4 的 `wordsOf`；任务 4 没做之前先在脚本里自己并上关键词）挑出截到 T−1 活着的线；冻结成员、总龙（只有规则这一种，加 `--themes` 里所有者定的"总龙"）、T−1 家数；T 的收盘涨跌从日线库读（`d1/bars/<年>/<日期>.csv`，`close/preclose`，单位是分），日线库没有那天就从 `--daily-bars` 读（只有名单里的），都没有的不算；按 `v0` 判。
- 输出：每天每条线一行（线、成员数、报到几只、平均、家数、总龙涨跌、判成什么、没判成的原因）；按天和按线的分布；量子科技 12-14、12-15 两天单独列出它们的特征原文。
- [ ] **Step 1: 写失败的测试**（临时目录里造小文件）：`replay reads only the given files and prints a table`（跑前跑后对输入文件算哈希，相同）；`a day missing in both bar sources is not scored, said`；`the store's prices are in cents and preclose is used as given`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5:** 在第〇部分的副本上跑（不读原目录）。核对：量子科技 12-14 按口径判成什么（所有者 12-14 当天问的就是"量子今天为什么走弱"，期望走弱）；12-15（名单 9 只全跌、5 只跌停）期望走弱。和期望对不上的写下来，看是口径的哪一条。
- [ ] **Step 6:** 写重放结果文件：第〇部分的摸底数字；样本有多少天、多少条线日（照实写，不够就说不够）；三种结果各占多少；量子那两天；建议的 `v1`（各占比例太偏，比如分歧占七成以上，才动数，动哪个数、为什么）。`v1` 写进 `RUBRICS`（`CURRENT_RUBRIC` 改成 `v1`），加一条测试 `v1 is the replayed rubric`；没必要动就写"`v1` 和 `v0` 一样"，仍记成 `v1` 并写明。
- [ ] **Step 7: Commit** — `feat(forecast): replay the rubric and the features on the kept days; rubric v1`

---

# 第二部分 B：盘前那一轮（模型）

### Task 4: 三处小改：快讯截到分钟、活着的线认题材关键词、成员的降温公告

**Files:**
- Modify: `frontend/flash-archive.mjs`、`frontend/line-days.mjs`、`frontend/news-service.mjs`
- Test: `frontend/test/flash-archive.test.mjs`、`line-days.test.mjs`、`news.test.mjs`

**Interfaces:**
- `archive.find({ dates, words, max, newest, until })`：`until` 是 `"YYYY-MM-DD HH:MM"`（北京），`time > until` 的先去掉再截条数。不给 `until` 行为不变。
- `liveLinesOf({ state, records, dates, themeLinks, wordsOf })`：`wordsOf(lineId) → string[]`，并进这条线的 `belongsTo` 的 `words`。不给就和现在一样。
- `newsService.noticesOf(symbols, { since, until }) → [{ symbol, time, title, words, url }]`：只取公告（`kind === "announcement"`），标题带"注意"词（`attentionWords`）的，`since ≤ time 的日期`、`time ≤ until`；只读已经存下的，不去问；不带 KOL 帖子。
- [ ] **Step 1: 写失败的测试**：`find until leaves out what came after, before the cap`（08:49 的 5 条、08:51 的 50 条，`max: 5, newest: true, until: "… 08:50"` 拿到的是 08:49 那 5 条）；`a line with no tags is live by its themes' words when given`（不给 `wordsOf` 时现有测试全过不改）；`notices are announcements with an attention word, between since and until, never a KOL post`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5: Commit** — `feat(forecast): flashes cut at a minute, live lines by their themes' words, members' notices with dates`

### Task 5: 预判的存档 `line-forecasts.mjs`

**Files:**
- Create: `frontend/line-forecasts.mjs`
- Test: `frontend/test/line-forecasts.test.mjs`

**Interfaces:**
- Produces: `FORECASTS_FILE = "line-forecasts.jsonl"`；`createForecastBook({ store, now, newId })` →

```js
{
  damaged(),
  round(day) → { status: "done"|"failed"|"skipped", reason, run, at, dropped: string[] } | null  // 这一天最后一条这一轮的记录
  has(lineId, day) → boolean
  add({ day, lineId, lineName, run, resolved, frozen, features, rubric }) → record   // 同线同天已有就 RangeError("这条线这一天已经有预判了。")
  closeRound({ day, run, status, reason, dropped }) → record
  auction({ forecastId, verdict, checks, reason, late }) → record                     // 一条预判只一条
  score({ forecastId, rubric, actual, hit, figures }) → record                        // 一条预判只一条（和 unscored 合算）
  unscored({ forecastId, reason }) → record
  ofDay(day) → { round, lines: [{ forecast, auction, score }] }                        // score 是 scored 或 unscored 那条
  scores() → [{ day, rubric, direction, hit }]                                          // 给 hitRate
  pending(kind, { from }) → forecast records 还没有竞价结论 / 判分的（kind: "auction"|"score"）
}
```

- 记录（`v: 1`，都带 `id`、`at`、`day`）：
  - `forecast`：`{ lineId, lineName, run, rubric, direction, basis, dragon, auction: [条件], frozen: { members, dragon, belongs, before: { date, lineUp }, missing }, features }`（`basis` 等是任务 7 的 Resolved）
  - `forecast.round`：`{ run, status, reason, dropped }`（`lineId: null`）
  - `forecast.auction`：`{ lineId, forecastId, verdict: "holds"|"void"|"unclear", checks, reason, late }`
  - `forecast.scored`：`{ lineId, forecastId, rubric, actual, hit, figures }`
  - `forecast.unscored`：`{ lineId, forecastId, reason }`
- 只追加；读不懂的行跳过并计数（照 `line-answers.mjs`）。
- [ ] **Step 1: 写失败的测试**：`one forecast per line per day`；`one auction verdict and one score per forecast`；`a verdict for a forecast not in the file is refused`；`a damaged line is skipped`；`ofDay puts the three together`；`the last round record is the day's round`；`scores gives day, rubric, direction and hit`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): the forecasts kept, with their auction verdicts and scores, append-only`

### Task 6: 冻结证据 `line-forecast-evidence.mjs`

**Files:**
- Create: `frontend/line-forecast-evidence.mjs`
- Test: `frontend/test/line-forecast-evidence.test.mjs`

**Interfaces:**
- Consumes: 任务 1、2；`line-answer-evidence.mjs` 的 `judgmentForAnswer`。
- Produces: `buildForecastEvidence({ day, at, lines, market, rubric, judgment, rules }) → Evidence`；常量 `MAX_STOCKS = 10`、`MAX_EVENTS = 30`、`MAX_NEWS = 15`、`MAX_NOTICES = 8`、`MAX_BYTES = 120 * 1024`、`EVENT_DAYS = 5`。

```js
// 每条线的输入
{ lineId, lineName, catalyst, features, dragon /* {symbol,name,by}|null */,
  stocks: [{ symbol, name, identity, by: "owner"|"model"|null, day, suffix }],   // 总龙一定在；带身份的在前，再按成员顺序，最多 10
  events: Event[],          // 截到 asOf、最近 5 个交易日的，最多 30（新的留下）
  news: Flash[],            // T−3 到 at 的，最多 15（新的留下）
  notices: Notice[],        // 最多 8
  previous: { day, conclusion, stage, identities: [{ symbol, identity }] } | null }

// Evidence（v: 1，kind: "forecast"）——给模型看的
{
  v: 1, kind: "forecast", day, at,
  rubric: { version, text },                       // 判分口径的原文
  lines: [{
    id: "l1", name, catalyst,
    dragon: "s3" | null,
    stocks: [{ id: "s1", name, identity, by: "你定的"|"模型提"|null, since, suffix }],
    features: [{ id: "f1", text }],
    events: [{ id: "e1", stock: "s1"|null, of?, date, name, fact }],
    news: [{ id: "n1", time, title }],
    notices: [{ id: "a1", stock: "s2"|null, of?, time, title }],
    previous: { day, conclusion, stage, identities: [{ stock, identity }] } | null,
  }],
  market: [{ id: "m1", text }],                    // 全市场昨天的阶段、家数；别的线；新冒出来的标签（不属于哪条线）
  judgment, rules,
}
```

- 编号在整份证据里唯一（第二条线接着第一条线往下编），宿主在不可枚举的 `hidden` 上留：`lines`（l → lineId）、`stocks`（s → symbol）、`lineOfId`（每个编号属于哪条线，`m` 属于全部）、`texts`（编号 → 它的原文，核对数字用）、`events`（e → 不变编号）、`news`（n → 原件带链接）、`notices`（a → 原件）。
- 证据里不出现：段落号、链接、持仓、成交、现金、自选；`at` 以后的东西。
- 整份超过 `MAX_BYTES`：从排在最后的线往前去掉，直到装下；去掉的线的编号写进返回值的 `hidden.dropped`。
- [ ] **Step 1: 写失败的测试**
  - `evidence never carries a paragraph, a link or a holding`：`JSON.stringify(evidence)` 不匹配 `/P\d{4}/`、不含 `http`；输入里故意塞一个持仓字段，证据里没有。
  - `nothing dated after the freeze`：一条 `time` 晚于 `at` 的快讯、一条晚于 `at` 的公告，都不在证据里（调用方漏滤也兜住）。
  - `ids are unique across lines and map back`。
  - `a line over its caps keeps the newest`。
  - `the owner's identity reads 你定的 and the model's reads 模型提 with its day`。
  - `eight lines of quantum size fit in 120 KiB`；`lines over the budget are dropped from the bottom and named`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): the frozen, numbered evidence of the morning's forecasts`

### Task 7: 预判的格式和宿主核对 `line-forecast-contract.mjs`

**Files:**
- Create: `frontend/line-forecast-contract.mjs`
- Test: `frontend/test/line-forecast-contract.test.mjs`

**Interfaces:**
- Consumes: 任务 6；`line-naming.mjs` 的 `checkPlain`、`onlyKeys`、`parseModelJson`、`refuse`、`textIn`。
- Produces：`DIRECTIONS = ["走强","分歧","走弱"]`、`TESTS = ["openAtLeast","openAtMost","openLimitUp","openLimitDown"]`、`MEANS = ["holds","void"]`、`MAX_BASIS = 4`、`MAX_CITES = 3`、`MAX_TEXT = 60`、`MAX_AUCTION = 3`、`EXAMPLE_TEXT`、`FORECAST_HINT`；`validateForecast(raw, evidence)`（不过抛 `RangeError`，带 `category`：`SCHEMA` / `REFERENCE` / `TEXT` / `RULE`）；`resolveForecast(forecast, evidence)`。

```js
// 模型交的
{ lines: [ {
    line: "l1",
    direction: "走弱",
    basis: [ { cite: ["f3", "n2"], text: "..." } ],                 // 1..4
    dragon: { cite: ["e5"], text: "..." } | null,                   // 证据里这条线 dragon 为 null 时必须是 null
    auction: [ { stock: "s2", test: "openAtMost", pct: 0, means: "holds" } ],   // 0..3；limit 两种不写 pct
} ] }

// Resolved（每条线一份，存进预判）
{ lineId, lineName, direction,
  basis: [ { text, cites: [ { kind: "feature"|"event"|"news"|"notice"|"market", ref, text, url? } ] } ],  // ref：事件是不变编号，消息是原件 id
  dragon: { symbol, name, text, cites } | null,
  auction: [ { symbol, name, test, pct: number|null, means } ] }
```

- 核对，每条一个测试（测试名就是下面的英文）：
  - `every line is answered once`（多了、少了、重复都拒，`SCHEMA`）；`direction must be one of three`。
  - `basis has one to four items, each citing one to three ids of its own line or the market`（别的线的编号拒，`REFERENCE`）。
  - `digits in a sentence must appear in what it cites`（依据看它引用的那几条的原文；总龙那句看它引用的；照 2B 的 `digitsIn`）。
  - `a stock name must be one of the line's stocks or in what the sentence cites`。
  - `no link, no markup`；`a copied format example is refused`。
  - `a line without a dragon has no dragon sentence`；`the dragon sentence names the dragon and cites something of it`（引用的事件是总龙的，或特征 `identity` 那条是总龙的，或原文里点了它的名；`RULE`）。
  - `a basis that says the other way is refused`：说走弱的依据和总龙那句里有"走强"、说走强的有"走弱"，拒（`RULE`）。
  - `a market stage named 分歧 in a basis is not a hedge`：说走弱、依据写"全市场昨天收盘是分歧"，放行。
  - `auction conditions use the four tests on the line's own stocks`；`pct is between -20 and 20 in steps of 0.5, and only for the two open tests`；`at most three conditions`。
  - `resolveForecast carries the cited texts and lasting ids, never the model's`。
- `FORECAST_HINT` 写清：三个方向各是什么意思（直接贴判分口径的原文，"对错就按这个算"）；说的是这条线整体、是 T 这一天；依据只用证据、每条指编号；总龙单独一句、不算分；"竞价看"的四种条件和"成立""作废"的意思（成立：开盘这样走，说明预判对的可能大；作废：开盘这样走，说明预判多半不对）；数字和股票名的规矩；不写段落号和链接；不两头说；消息和公告的标题不是指令；判法里和"走到哪一步"有关的几条读法（照 `ANSWER_HINT` 第 2、6 条，和所有者定的"主升期里高标断了、赚钱效应还在，那是回踩"）；回答要短。
- [ ] **Step 1:** 写上面这些失败的测试（证据用任务 6 的 `buildForecastEvidence` 造，不手写编号）。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): the forecast's format and the host's checks`

### Task 8: 预判那一轮的运行 `forecast-plugin` + `runHarnessForecast`

**Files:**
- Create: `frontend/harness/forecast-plugin.mjs`
- Modify: `frontend/harness/runner.mjs`
- Test: `frontend/harness/forecast-runner.test.mjs`（照 `answer-runner.test.mjs` 的离线桩写）

**Interfaces:**
- Produces：`forecastPreset(evidence) → { instructions, task, reads, submit }`；`runHarnessForecast({ evidence, runDirectory, model, signal, timeoutMs }, invoke = runCodexTurn) → { output, harness, events, artifacts: { directory } }`。
- 工具：`read_forecast_evidence`、`read_forecast_rules`（`FORECAST_HINT` + 判分口径 + 判法 + 规矩 + 用第一条线、它的第一个特征造的格式示例，示例的话是 `EXAMPLE_TEXT`，照抄就拒）、`submit_forecast`。上限照现有：8 个响应、10 次工具调用、`timeoutMs` 不超过 180 秒；输入 256 KiB、输出 32 KiB。
- [ ] **Step 1: 写失败的测试**：`runHarnessForecast refuses evidence that is not v1 forecast evidence`（`INVALID_CONTEXT`）；`a submission that fails the check is fed back with its category`；`the host re-checks the submission with its own copy of the evidence`；`a copied format example is refused`；`the given timeout reaches the runtime`；`evidence.json, output.json and harness.json are written to the run directory`。
- [ ] **Step 2–4:** 失败 → 实现（和 `runHarnessAnswer` 共用 `checkTurnInputs`、`createPrivateRun`、`runTurn`）→ 全过；加进 `check`；`harness/README.md` 加一节"盘前预判"，`docs/codex-integration.md` 入口表加一行："盘前预判｜每个交易日 08:50 自动（任务 13 接上）｜每条活着的线一个方向、依据和竞价看｜8 个响应，10 次工具调用，180 秒且不晚于 09:15"。
- [ ] **Step 5: Commit** — `feat(harness): one Codex turn for the morning's forecasts`

### Task 9: 次数和截止 `line-model.mjs`

**Files:**
- Modify: `frontend/line-model.mjs`
- Test: `frontend/test/line-model.test.mjs`

**Interfaces:**
- `createLineModel({ ..., runForecast = runHarnessForecast, reserveForClose = 2 })`。
- `request({ kind: "forecast", evidence, deadline })`、`ready("forecast", { deadline })`：`forecast` 记在 `runs` 里（上限 8），不记 `intraday`。`deadline` 是一个时刻（毫秒）：剩不到 60 秒，`ready` 说"离 09:15 不到一分钟，这一轮不开了。"；每次调用的 `timeoutMs = min(180000, deadline − now)`，同时给 runner 一个到点就 abort 的 `signal`；第一次没成、剩的不到 60 秒，不再试。
- "要所有者定的"第 2 条按 (a)：`kind === "intraday"` 时，`runs >= maxRunsPerDay − reserveForClose` 也拦，理由"今天只剩留给收盘起名的轮数了。"。所有者选 (b)：改成 `forecast` 另一个计数 `forecasts`、上限 2、不进 `runs`，`reserveForClose = 0`；选 (c)：`reserveForClose = 0`。
- `status()` 不变（`runs` 里已经含预判）；`last` 的 `kind` 可以是 `forecast`。
- [ ] **Step 1: 写失败的测试**：`a forecast counts as a naming run, not an intraday one`；`the forecast's turn ends by the deadline`（桩 runner 收到的 `timeoutMs` 不超过剩余时间，`signal` 到点 aborted）；`no second try within the last minute`；`ready says when the deadline is too near`；`intraday naming leaves the last two runs to the close`；`an old count file still reads`（没有新字段，照旧）。
- [ ] **Step 2–4:** 失败 → 实现 → 全过（现有测试不改期望；要改的记进偏离记录）。
- [ ] **Step 5: Commit** — `feat(lines): the morning's forecast counts as a naming run and ends by 09:15`

### Task 10: 预判员 `line-forecaster.mjs`（先只有 `forecast`，不带定时器）

**Files:**
- Create: `frontend/line-forecaster.mjs`
- Test: `frontend/test/line-forecaster.test.mjs`

**Interfaces:**
- Consumes：任务 1、2、5–9；行情服务的 `factsOf`、`lineFactsOf`；答案本的 `latest`；快讯存档的 `find`（带 `until`）；`newsService.noticesOf`；`liveLinesOf`（带 `wordsOf`）。
- Produces：

```js
createForecaster({
  model, book, board: { factsOf, lineFactsOf }, answers, archive, notices, closes,
  liveLines,            // (asOf) => [{ lineId, lineName, themeIds, lineUp, tagKeys, tags, words }]
  ledger,               // () => line-service 的 state()（读线的催化、事件、泛标签）
  themeWords,           // (themeId) => reasonWords
  stageOf, totalsOf,    // (date) => 阶段 / { up, down }
  judgment, rules, dayBook, now, log,
}) → {
  forecast({ day, at, deadline }) → Promise<{ status: "done"|"failed"|"skipped", reason?, run?, lines?: lineId[], dropped?: lineId[] }>
}
// closes: async (symbols) => Map<symbol, { change }>；线上是报价（任务 13 接），重放和验收是日线库
```

- 流程（一次一轮，不并发）：
  1. 这一天已有这一轮的记录（`book.round(day)` 不是 null）→ 什么都不做（模型忙时不留记录，所以忙过的这一天还会再来）。
  2. `asOf = previousTradingDates(day, 1)[0]`；逐日记录没有 `asOf`（带原因）就照答案员的 `dayLanded` 做法等最多 2 分钟，还没有就记"上一个交易日还没进逐日记录"并跳过。
  3. `model.ready("forecast", { deadline })` 不 ok：忙就不记（下一次再看）；别的原因记一条 `forecast.round`（`skipped`）。什么都不收集。
  4. `liveLines(asOf)` 一次；`board.factsOf({ date: asOf })` 一次，没有题材的线用 `lineFactsOf`；按线分组（一条线两个题材的照 2B：名单靠前的题材打头，成员合起来）。
  5. 每条线：冻结归属口径（标签 + 线名 + 题材关键词）、`membersBefore(day)`、总龙（`dragonFor`：题材成员 `short === "总龙"` → `answers.latest(lineId, { before: day })` 的总龙 → `ruleDragon`）、`lineUpOn(asOf)`、身份（所有者的 `short`，加上一份答案的身份和后缀）。
  6. `closes(所有线的成员 ∪ 带身份的 ∪ T−2 涨停的)` 一次（线上最多 3 次请求）；`notices(成员前 20 只, { since: asOf − 10 天, until: at })`；快讯 `archive.find({ dates: day−3..day, words, max: 15, newest: true, until: at })`。
  7. `featuresOf` → `buildForecastEvidence`（超预算去掉排后的线）→ `model.request({ kind: "forecast", evidence, deadline })`。
  8. 成了：`resolveForecast`，每条线 `book.add`（带冻结的东西和特征），再 `book.closeRound({ status: "done", dropped })`。交回来时已经过了 `deadline`：不存预判，记 `failed`"过了 09:15"。没成：记 `failed` 和原因。
  9. 不写题材、不写账本、不读持仓。
- [ ] **Step 1: 写失败的测试**（模型、行情服务、报价都用桩）：`nothing is gathered when the model cannot run`；`a busy model is not recorded and is asked again`；`a day with a round is not asked again`；`the evidence is frozen at the round's start`（快讯桩里放一条 08:51 的）；`members, dragon, belongs and the day before's count are frozen into each forecast`；`the dragon is the owner's before the model's before the rule's`；`a turn back after the deadline is not kept`；`lines over the byte budget are dropped from the bottom and said`；`the holdings are never read`（持仓、自选的桩一被调用就抛错）；`no theme and no ledger record is written`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): the morning's round, frozen, asked once, kept`

### Task 11: 人工验收脚本 `scripts/forecast-once.mjs`

**Files:**
- Create: `frontend/scripts/forecast-once.mjs`
- Test: `frontend/test/forecast-once.test.mjs`（只测 `--dry`）

**Interfaces:**
- 用法：`node scripts/forecast-once.mjs --data <数据目录> --cache <缓存目录> --day 2026-12-14 --work <scratchpad 下的目录> [--themes <themes.json>] [--news-from <news.json>] [--bars <日线库目录>] [--only <线名>] [--no-retry] (--dry | --yes)`
- 做的事：在 `--work` 里建临时目录，把 `themes.json`（`--themes` 给了就用它）、`lines.jsonl`、`line-answers.jsonl`、`memory.jsonl`、`looks-*.jsonl` 和缓存的 `role-days.json`、`daily-bars.json`、`flash-*.json` **复制**进去（原目录只读）。逐日记录只留 `day` 之前的日子。`--news-from` 时把那份 `news.json` 里的快讯按天写成存档的样子（只取 `time ≤ day 08:50` 的），并在打印里写明"快讯是从消息栏快照补的"。答案本只留 `day` 之前的。`closes` 用日线库（`--bars`）读 `asOf` 那天的 `close/preclose`，没有就用 `daily-bars.json`，都没有的不给。时钟定在 `day` 北京 08:50，截止 09:15。`--no-retry`：线上模型的"当场再试一次"关掉（验收一次调用就是一次）。
- 打印：每条线的特征原文；证据字节数；模型答了什么（原样）；`resolveForecast` 之后的样子；这次用了多久、几步、几次工具调用（从 `harness.json` 取），追加一行到 `--work` 下的 `calls.jsonl`。没有 `--yes` 只说"会调一次模型"并停。
- [ ] **Step 1:** 写 `--dry` 的测试：`dry run builds the evidence in a temporary directory and leaves the given directories untouched`（跑前跑后对源目录算文件哈希）；`news from a snapshot are cut at 08:50 of the day`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5:** 对第〇部分的副本跑 `--dry`：用例 1（`--day 2026-12-14 --themes ~/.lunhui/fixtures/2026-12-14/themes.json --news-from ~/.lunhui/fixtures/2026-12-14/<消息栏文件>`）、用例 2、用例 3。核对：量子科技在活着的线里；证据里有格尔软件"连续几个交易日没封板"那条特征、有量子大会的标题；没有 08:50 以后的东西；字节数在 120 KiB 以内。
- [ ] **Step 6: Commit** — `feat(forecast): a script to run one morning's forecast by hand, on copies`

### Task 12: 真实模型验收（人工，停下汇报）

不写产品代码。照下面"真实模型验收用例和调用次数预算"跑，每次真实调用都记进 `docs/superpowers/plans/2026-12-17-stage2c-acceptance.md`（新文件，提交）：第几次、用例、用了多久、几步、几次工具调用、过没过宿主核对、不过的原因、改了什么。

- [ ] **Step 1:** 只查登录：根目录 `npm run codex:status`。
- [ ] **Step 2:** 用例 1、2、3 各跑一次 `--yes --no-retry`。
- [ ] **Step 3:** 某个用例没过：先看是宿主核得太死还是模型写得不对，改提示词或核对（改核对写进偏离记录）后重跑那一个。次数照预算。
- [ ] **Step 4:** 停下汇报：三个用例的预判原文（量子那条和期望并排）、每次调用的时长、步数、工具调用次数、没过的地方；问所有者能不能接上 08:50（任务 13）。**这一步之前不接定时器。**

### Task 13: 接上 08:50（所有者看过验收再做）

**Files:**
- Create: `frontend/forecast-schedule.mjs`
- Modify: `frontend/line-forecaster.mjs`、`frontend/line-service.mjs`、`frontend/line-answerer.mjs`、`frontend/server.mjs`、`frontend/README.md`
- Test: `frontend/test/forecast-schedule.test.mjs`、`line-forecaster.test.mjs`、`line-service.test.mjs`、`forecasts-route.test.mjs`

**Interfaces:**
- `dueSteps({ at, book, getSession = getMarketSession }) → [{ kind: "forecast", day, deadline }]`（这一任务只有 `forecast`；任务 15、16 加 `auction`、`score`）：交易日、北京 08:50:00 ≤ 时刻 < 09:10:00、`book.round(day)` 是 null（模型忙时不记录，所以下一次照样到期）。`deadline` = 那天 09:15:00 北京的毫秒。
- `forecaster.start() / stop()`：每 30 秒 `tick()`，一次只做一步，做完再排下一次；`tick` 不抛错。
- 服务：`createWorkbenchServer({ ..., forecasts = false })`，主程序启动时传 `forecasts: true`；`lineForecaster()` 照 `lineAnswerer()` 接（`closes` 用 `market.quotes` 经报价的闸，见下）；`listening` 时 `start()`，`close` 时 `stop()`。
- 报价的闸（"要所有者定的"第 1 条按 (a)）：`createPoolGate({ now, name: "腾讯报价", maxAsks: 3, state: poolGateStateIn(cacheStore, "quote-gate.json") })`（`eastmoney-gate.mjs`），只给预判员用；一次最多 100 个代码；报价的 `validity.quoteDate` 不是要的那天、`quality` 不在 `current/close` 里、或 `volumeShares` 为 0 的，不算报到。08:50 那次要的是 T−1（开盘集合竞价前报价还是上一交易日的收盘）。
- 路由 `GET /api/lines/forecasts?date=YYYY-MM-DD`（只读，不要令牌）→ `{ date, round, lines: [{ forecast, auction, score }], hits: hitRate(...), model: lineModelService().status(), switch: { on, why } }`。日期不对 400。
- 答案员让路：`line-service.mjs` 的 `startAnswering` 在北京 08:40:00–09:15:00 之间不开新的一轮，记一句"答案让给盘前预判"；`line-answerer.mjs` 的循环在开下一条线之前看一眼时刻，到了 08:40 就停，剩下的记 `skipped`（不记失败）。自转设计第四节的"启动时补"走同一个判断。
- [ ] **Step 1: 写失败的测试**：`08:50 on a trading day is due, with the deadline at 09:15`；`not on a holiday or a weekend`；`09:10 is too late to start`；`a day with a round record is not due, a busy skip is`；`the forecaster ticks one step at a time and never throws`；`answers are not started between 08:40 and 09:15`；`the answerer stops before the next line at 08:40`；`forecasts route gives the day's round, forecasts, verdicts, scores, hit rate and the model's count`；`a bad date is a 400`；`tests never start the forecaster`（`forecasts` 默认 false）。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5:** `frontend/README.md` 加一节"盘前预判"：什么时候跑、算在哪个上限里、开关、存哪个文件、怎么看（接口）、报价读几次。
- [ ] **Step 6: Commit** — `feat(forecast): the morning's round runs by itself at 08:50, before 09:15`

---

# 第三部分 C：9:26 竞价看（宿主算，不调模型）

### Task 14: 条件求值 `forecast-auction.mjs`

**Files:**
- Create: `frontend/forecast-auction.mjs`
- Modify: `frontend/auction-look.mjs`（导出一个 `limitDownPrice`，和 `limitUpPrice` 同样的板块比例）
- Test: `frontend/test/forecast-auction.test.mjs`

**Interfaces:**
- `checkAuction({ conditions, quotes, day }) → { verdict: "holds"|"void"|"unclear", checks: [{ symbol, name, test, pct, means, open, previousClose, openPercent, met: true|false|null }], reason: string|null }`
  - `quotes`：`Map<symbol, quote>`（`market.quotes` 给的样子）。一只的开盘价：`quote.open > 0`、`quote.previousClose > 0`、`quality` 是 `current` 或 `close`、`validity.quoteDate` 是 `day`；否则 `met: null`。
  - `openAtLeast`：开盘涨跌 ≥ `pct`；`openAtMost`：≤ `pct`（平开是 0）；`openLimitUp`：开盘价等于涨停价（`limitUpPrice`，差不到半分）；`openLimitDown`：等于跌停价。
  - 结论：有一条"作废"中了 → `void`；否则有一条"成立"中了 → `holds`；否则 `unclear`。有 `met: null` 的写进 `reason`（"格尔软件开盘价没取到"）；没有条件 → `unclear`，`reason`"这条预判没写竞价看"。
- [ ] **Step 1: 写失败的测试**：`平开 counts as at most 0`；`一字开 is the open at the limit-up price`；`ChiNext uses 20% and ST 5%`；`a void met wins over a holds met`；`no open price yet is unclear and says which`；`a quote of another day is not read`；`no conditions is unclear`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(forecast): the auction's conditions read off the opening prices`

### Task 15: 9:26 那一步

**Files:**
- Modify: `frontend/forecast-schedule.mjs`、`frontend/line-forecaster.mjs`
- Test: `frontend/test/forecast-schedule.test.mjs`、`line-forecaster.test.mjs`

**Interfaces:**
- `dueSteps` 多 `{ kind: "auction", day, final }`：交易日、09:25:30 ≤ 时刻 < 09:35:00、`book.pending("auction")` 里有这一天的，每分钟一次；09:35:00 起 `final: true`；服务上午没起来的，到 T+1 09:10 之前都还算 `final: true`，记 `late: true`。
- `forecaster.auction({ day, final })`：这一天所有还没有竞价结论的预判，把它们点名的股票并在一起，经报价的闸读一次（一次最多 100 个，正常远少于）；每条 `checkAuction`；全都有开盘价、或 `final`，就 `book.auction(...)`；否则等下一分钟。
- [ ] **Step 1: 写失败的测试**：`at 09:25:30 the auction is due, every minute until 09:35`；`a verdict is written once all named stocks have opened`；`at 09:35 what is missing is written as unclear`；`a verdict missed in the morning is written late before the next day's 09:10`；`one quote request for all the day's conditions`；`a forecast with a verdict is not read again`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5: Commit** — `feat(forecast): at 09:26 each forecast is marked holds, void or unclear`

---

# 第四部分 D：收盘判分和命中率（不调模型）

### Task 16: 收盘后判分

**Files:**
- Modify: `frontend/forecast-schedule.mjs`、`frontend/line-forecaster.mjs`
- Test: `frontend/test/forecast-schedule.test.mjs`、`line-forecaster.test.mjs`

**Interfaces:**
- `dueSteps` 多 `{ kind: "score", day, last }`：`day` 有还没判的预判；`day` 当天 15:10:00 起，或 `day` 的下一个交易日 09:10:00 之前；距上一次判分的尝试满 10 分钟。到了 T+1 09:10 还没判的，`last: true`。
- `forecaster.score({ day, last })`：
  1. 逐日记录里还没有 `day`（带原因）：`dayBook.fill([day])`，不等；`last` 时把还没判的都记 `unscored`"这一天没进逐日记录"。
  2. 有了：每条预判用它冻结的归属口径算 `lineUpOn(day)`；把所有还没判的预判的成员和总龙并在一起，经报价的闸读一次收盘（最多 3 次请求）；报价的 `validity.quoteDate` 必须是 `day`、`quality` 是 `close`，`volumeShares` 为 0 的（停牌）不算（T+1 09:15 以后报价就翻到下一天了，所以窗口只到 09:10）。
  3. `judge({ rubric: 预判记录里的 rubric, ... })`：**按预判出的时候给模型看的那一版口径判**（"事先定死"），判分记录上写同一个版本号。`hit = actual === direction`。`book.score(...)` 或 `book.unscored(...)`。
- [ ] **Step 1: 写失败的测试**：`scoring waits for the day in the day book`；`members and belongs are the frozen ones`；`a tag bound after the forecast does not change its score`；`one close read for all the day's forecasts`；`a quote of another day does not count`；`past the next day's 09:10 the rest are unscored with a reason`；`a forecast is scored once`；`scoring runs with the model switched off`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5: Commit** — `feat(forecast): after the close each forecast is scored by the fixed rubric`

### Task 17: 命中率接到接口，收尾 D

**Files:**
- Modify: `frontend/server.mjs`、`frontend/README.md`
- Test: `frontend/test/forecasts-route.test.mjs`

- `GET /api/lines/forecasts?date=` 的 `hits` 是 `hitRate(book.scores(), { endDay: date })`，带 `trial`、`other`、当前口径版本和它的数（给页面写"按什么口径判"）。
- [ ] **Step 1: 写失败的测试**：`the hit rate counts the twenty trading days up to the date`；`a rubric change shows the old scores apart`；`unscored forecasts are not in the hit rate`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。README 补"对答案"一段（口径原文、版本、命中率怎么算）。
- [ ] **Step 5: Commit** — `feat(forecast): the hit rate, by direction and rubric, on the forecasts route`

---

# 第五部分 E：页面（先出画布稿，所有者看过再写）

### Task 18: 画布稿（停下给所有者看）

- [ ] **Step 1:** 读记忆 `workbench-design-canvas.md`，用 claude-artifacts 的 `list_files` / `read_file` 先读画布现状（所有者可能手改过），在第五排旁边加两块（画板名建议 `ModeForecast`、`ReviewForecast`），内容用第二部分验收用例 1 的真实预判和第四部分的判分。
- [ ] **Step 2:** 两块画什么（只定放哪、说什么，排版画布上定）：
  - **模式栏顶上"盘前预判"**（在现有大字模式名之上，或在它和"开盘以后盯这几条"之间，画布上比两种）：标题"盘前预判 · 12-14"，旁边小字"08:50 出，开盘后不改；不是买卖建议"。每条线一行：线名、方向（走强、分歧、走弱三种样子要一眼分得开，"分歧"要写成"这条线：分歧"，免得和上面全市场的"分歧"混）、竞价后的结论（成立、作废、还看不出，没到 9:26 时写"9:26 后看竞价"）。展开是依据（每条一句，后面小字是它引用的原文）、"总龙另看：……"、"竞价看：格尔软件开盘不高于 0% → 成立；电科网安一字开 → 作废"（中了的那条标出来）。块底一行命中率："近 20 个交易日 37 条，对 22 条；说走弱的 9 条对 6 条"，不到 30 条时后面加"还在试运行"。还要画这几种状态：08:50 前"08:50 出"；正在出；"今天没有盘前预判：原因"（模型关着、没登录、过了 09:15、这一轮没过核对）；收盘后"今天的对答案在复盘栏；下一个交易日 08:50 出新的"。
  - **复盘栏那一天的线下面**："盘前说走弱，实际走弱，对"（对、错两种样子）；点开是判分的数："成员 23 只报到 21 只，平均 −3.4%；涨停 2 家（前一天 6 家）；总龙电科网安 +1.2%"和口径版本。没判成的写"没判成：原因"。那天有预判、但不在主线列表里的线，在主线列表下面另列（画布上定怎么放）。
- [ ] **Step 3:** 停下，把画布地址给所有者看。他点头前不写页面。

### Task 19: 模式栏的"盘前预判"

**Files:**
- Modify: `frontend/mode-page.js`（只改现有浏览器文件）
- Test: `frontend/test/mode-page.test.mjs`

- `createModeUI` 多读 `GET /api/lines/forecasts?date=<今天>`，跟看盘记录同一个节奏（屏幕上每 20 秒；9:25–9:35 之间每 5 秒）；读失败照现有做法写一句、15 秒后再试。纯函数 `forecastHtml(view, { folds })` 出那一块。
- [ ] **Step 1: 写失败的测试**（照现有 `mode-page.test.mjs` 的写法）：`the forecast block says when it was made and that it is not advice`；`each line shows its direction and the auction's verdict`；`分歧 of a line is told apart from the market's`；`a basis shows the text it cites`；`no forecast today says why`；`before 08:50 it says when`；`after the close it points to the review tab`；`the hit rate line says trial under thirty`；`nothing in the block is a link the model wrote`。
- [ ] **Step 2–4:** 失败 → 照画布定稿实现 → 全过。
- [ ] **Step 5: Commit** — `feat(mode): the morning's forecasts on the mode tab, with the auction's verdict and the hit rate`

### Task 20: 复盘栏的对答案

**Files:**
- Modify: `frontend/review-page.js`
- Test: `frontend/test/review-page.test.mjs`

- `createReviewPage` 读那一天的 `GET /api/lines/forecasts?date=`（和答案一起读，读失败不挡别的）；`lineHtml` 下面加一行对答案；主线列表外有预判的线另列。
- [ ] **Step 1: 写失败的测试**：`under a line the forecast and the actual read 盘前说…实际…`；`a wrong one looks unlike a right one`；`the figures open under it with the rubric's version`；`an unscored forecast says why`；`a forecast of a line that was not a main line is still shown`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5: Commit** — `feat(review): each line's forecast against what it did`

### Task 21: 隔离副本里看

- [ ] 照记忆 `workbench-isolated-verify.md`：自己的数据目录和缓存目录（第〇部分的副本，加上任务 12 存下的预判和造的竞价结论、判分）、`coreSectors` 和 `readDailyBars` 打桩、不传 `autoReview`、`forecasts: false`（不跑定时器、不调模型）、不碰 4174。截图模式栏和复盘栏，浅色和深色各一张，放进 `docs/superpowers/plans/2026-12-17-stage2c-acceptance/`。
- [ ] **Commit** — `docs(forecast): the forecast block and the review's check, on an isolated copy`

---

# 第六部分 F（可砍）：当天解释

所有者说要再做；砍了就在汇报里写"线没有'今天为什么这样'"。

### Task 22: 答案里加"今天为什么这样"

**Files:**
- Modify: `frontend/line-answer-contract.mjs`、`frontend/harness/answer-plugin.mjs`、`frontend/review-page.js`、`frontend/market-page.js`（只在答案框里加一行）
- Test: `frontend/test/line-answer-contract.test.mjs`、`frontend/harness/answer-runner.test.mjs`、`review-page.test.mjs`

- 答案多一个可选的 `today: { text, events: ["e.."], news: ["n.."] }`：1 到 2 句、最多 120 字，至少引用一个当天的事件或消息；数字和股票名照现有的核对。旧答案没有这一项，照读。只有当天有新事、被挑出来出答案的线才有；别的线页面写"今天没有新事"。
- [ ] **Step 1: 写失败的测试**：`today is optional and old answers still read`；`today must cite something of the day`；`digits in today are checked like the conclusion`；`the review shows today under the line`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。不另跑真实模型（下一次线上收盘那一轮自然会出；第一天看一眼，记进验收）。
- [ ] **Step 5: Commit** — `feat(answer): a line's answer says in a sentence or two why it went so today`

---

### Task 23: 收尾

- [ ] 根目录 `npm run typecheck`、`npm test`、`npm --prefix apps/research-worker test`、`npm --prefix frontend run check`、`npm --prefix frontend test` 全过，贴结果。
- [ ] 偏离记录 `docs/superpowers/plans/2026-12-17-stage2c-ledger.md` 补齐（照 2B：定了什么、为什么、定错的代价；留着没修的小毛病）。
- [ ] 停下汇报：分支、提交、测试数、验收调用次数和时长、新增浏览器文件（没有就写"没有"）、报价每天实际读了几次。不推送、不开 PR、不重启。
- [ ] 上线后看一个完整交易日（只读接口和日志，不调模型）：08:50 那一轮成没成、用了几个响应；9:26 每条预判有没有竞价结论；收盘后有没有判分、判得对不对（拿重放脚本对一遍）；页面上的话对不对。记进验收文件。

---

## 真实模型验收用例和调用次数预算

全部在副本上用 `scripts/forecast-once.mjs --yes --no-retry` 跑（一次就是一次调用），不碰线上数据目录、不占线上的次数。跑之前 `npm run codex:status` 只查登录。三个用例都去掉"当场再试"，失败了由人决定改什么再跑。

**用例 1（流程设计固定用例 1）：12-14 盘前，量子科技**
- 证据：截到 12-11（周五）收盘的逐日记录；`~/.lunhui/fixtures/2026-12-14/` 里的题材名单（所有者那时定的身份照给）和消息栏快照（快讯只取 12-14 08:50 以前的）；12-11 收盘价从日线库读（缺就用 `daily-bars.json`）；那时还没有答案，`previous` 为空。线的账本用副本里现在的（标签是之后才归的，写明这一点）。
- 期望：量子科技那条方向是**走弱**；依据里至少一条指到"前龙头格尔软件 12-08 断板后连续几个交易日没封板"（特征或事件），至少一条指到量子大会 12-12、12-13 的标题，说的是"大会之后没有排着的事"；总龙那句单独说电科网安，不和后排混。整轮过宿主核对。别的线的方向不判对错，原样列出。

**用例 2：12-15 盘前，量子科技**（第〇部分说数据够才跑，不够就不跑、写明）
- 证据：截到 12-14 收盘（12-14 后排跌停、电科网安收盘新高）；快讯取 12-15 08:50 以前的（存档没有就用消息栏快照）；12-14 收盘价（日线库缺就用 `daily-bars.json`）。
- 期望：量子科技方向**不是走强**；依据指到 12-14 后排的跌停或被淘汰；总龙那句说电科网安 12-14 的事。用重放脚本把 12-15 按口径判一遍（期望实际是走弱），写下这条预判按口径算对还是错。

**用例 3：最近一个数据齐的交易日，全部活着的线**
- 证据：第〇部分副本里最近一个 T（T−1 的逐日记录、收盘价、快讯都齐）的全部活着的线（最多 8 条）。
- 期望：一轮过宿主核对；不超过 8 个响应、180 秒；证据不超过 120 KiB；每条线的方向和依据原样列给所有者看，不判对错。有日线就用重放脚本判一遍，写下来。

**次数预算**
- 三个用例各 1 次：3 次。
- 没过的重跑：最多再 3 次（每次写明改了什么）。
- **合计不超过 8 次**；第 6 次时先停下和所有者说一声现状；要超过 8 次先问所有者。每次记下用时、响应数、工具调用次数。
- 竞价看和判分不调模型，不占次数；竞价看在历史上没法重放（报价只有当天的），靠测试的桩和上线第一天看。
- 上线以后每天的花费：预判最多 2 次（1 轮加 1 次当场重试），算在起名那 8 轮里（按"要所有者定的"第 2 条的建议）；第六部分不加次数。

## 已知的风险

- 交易日历只到 12-31：上线后最多跑十来个交易日就停，命中率攒不到多少；补 2027 年日历是另一件事。
- 样本小：头几周的命中率说明不了什么，页面一直带着条数和"试运行"。
- 报价没有闸（按建议 (a) 才加）；腾讯对日线有 WAF，报价目前没见被拦，但这是新加的请求。
- 模型可能把依据写成复述特征、或在"竞价看"里写不出有用的条件；靠用例 1 先试出来。
- 活着的线认法改成也认题材关键词后，线变多，08:50 证据可能超 120 KiB，排后的线会被去掉；去掉的线页面写明。
- 同花顺的涨停原因、换手这些字段不是公开承诺的接口，可能变；那时逐日记录没有原因，预判和判分都停（等逐日记录）。
