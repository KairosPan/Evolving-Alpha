# 交易闭环第一段：账户和撮合 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 工作台里开一个本金 10 万的模拟账户：服务端按设计的节奏读腾讯五档报价、录带子，按交易所规则和风控闸下模拟单，按五档和排队保守撮合（含开盘、收盘两个集合竞价），账本只追加、重启接得上；持仓栏默认显示这个账户。第一段没有预案，账户不会自己买；先在隔离副本上只录带子，回放做验收。

**Architecture:** 纯函数和带时钟、带网络的部分分开（设计 §11），纯函数都能在带子上回放。纯函数：`exchange-rules.mjs`（时段、涨跌停、有效申报范围、一手、费用）、`paper-book.mjs`（读连续竞价和集合竞价的盘口、当天的封板状态、七种条件）、`paper-ledger.mjs`（账本记录和折算）、`paper-risk.mjs`（总资产、九道闸、两个闸、设置）、`paper-match.mjs`（每种买法卖法下什么单、怎么成交）、`paper-exits.mjs`（八种卖法和兜底）。带状态的：`paper-account.mjs`（每一眼按设计 §7.5 的顺序走一遍、所有者的操作、日终结算、重启）、`quote-tape.mjs`（带子）、`quote-watcher.mjs`（节奏、退避、太旧、录带子的名单）。报价直接读腾讯（`market-provider.mjs` 新加 `fetchQuoteText` 和 `parseTencentBooks`），不经行情服务那 15 秒的缓存。第二段的预案从 `paper-account.mjs` 的 `triggers`、`entryHolds` 两个口子接进来，第一段只留口子、用测试把口子钉住。

**Tech Stack:** Node ≥ 22.18 原生 ESM（`.mjs`），`node:test` + `node:assert/strict`，`node:zlib`；浏览器端原生 JS。只改 `frontend/`。

**Spec:** `docs/superpowers/specs/2026-12-18-trading-loop-design.md`（下称"设计"），只做 §8 的第一段"账户和撮合"；测试按 §12"撮合和风控"，做完的标准按 §14"第一段"。第二段（词表和校验、证据、四轮模型、竞价复核、触发、模式栏"今天的操作"、作废预案）和第三段（行情栏标记、复盘栏、了结列表和每天的净值）不在这里。

## Global Constraints

- 计划、页面、提示一律中文大白话。时间一律北京时间；本机时钟是美东，北京日期和时刻只用 `Intl.DateTimeFormat(..., { timeZone: "Asia/Shanghai" })` 取（照 `look-schedule.mjs:21`），不拿 `getHours()`、`toISOString().slice(0, 10)` 当北京的。
- 测试不碰网络、不调模型。在 `frontend/` 跑 `npm test`、`npm run check`。单跑一个文件要带四个变量：`LUNHUI_WORKBENCH_DATA=/nonexistent/lunhui-test LUNHUI_WORKBENCH_CACHE=/nonexistent/lunhui-test-cache LUNHUI_EVOLUTION_STORE= LUNHUI_LINES_MODEL=off node --test test/<文件>`（下文"单跑"指这一行）。每个新的 `.mjs`、`.js`（含 `scripts/` 和 `test/fixtures/` 下的）加进 `package.json` 的 `check`。
- 在自己的 git 工作副本里做（分支 `claude/trading-loop-stage1`），按任务提交；不合并、不推送、不开 PR。不写 `~/.lunhui/` 下任何文件（`~/.lunhui/fixtures/` 只读）；不重启、不发信号给 LaunchAgent `com.lunhui.workbench`（4174），对它只许只读的 GET，而且只在 Task 15。
- 不动 `apps/research-worker/lib/`、`packages/`（`packages/replay/src/fill.ts`、`settle.ts`、`costs.ts` 只参考）。
- 所有者真实成交的 `trades.jsonl` 一个字节不变；`trades-ledger.mjs`、`holdings-service.mjs` 不改、不被新模块 import；模拟账户另起文件：数据目录 `paper-account.jsonl`、`paper-settings.jsonl`，缓存目录 `tape/`。
- 钱一律整数的分，数量一律整数的股，成交按 100 股的整数倍。账本只追加，每条带 `id`，同一个 `id` 只认第一条；重启不重复记。
- 每笔成交、每个盈亏数都看得出是模拟的；代码里没有任何通向券商、真实下单、存账号的东西。
- 交易范围只有沪深主板普通股：代码 `sh60`、`sz00` 开头，名字不带 ST、不带"退"，不以 N、C 开头。
- 腾讯报价：盯盘一次请求最多 40 个代码，同一时间只有一个请求在路上。节奏照设计 §7.5：09:15–09:25 每 3 秒；09:25–09:30 每 10 秒；09:30:00–09:31:00 每秒；其余连续竞价和 14:57–15:00 每 3 秒；15:00:10、15:05:00 各一眼（这两眼没拿到收盘价，按退避再取，最晚到 15:30）；别的时候不问。失败或慢就退到 6 秒、再到 15 秒（开盘那一分钟 1→3→6→15），页面上说出来，不悄悄丢。日线闸、东方财富和同花顺的涨停池闸一个都不绕；盯盘不另问涨停池，炸板次数只经 `strongest.snapshot({ maxAgeMs: 180_000 })`。
- 设计里的数照抄：本金 100,000 元；佣金成交额 0.025%，一张委托不足 5 元按 5 元；过户费 0.001%；印花税 0.05% 只在卖出；每档最多吃显示量的 20%；最多 3 只、单只不超过总资产三分之一、日亏损闸 3%、回撤闸 15%；有效申报范围 2% 或 0.10 元；一手 100 股，一张单最多 1,000,000 股；兜底卖法"跌到成本 −10% 就卖、最多拿 5 天"；太旧的线 10 秒（集合竞价 20 秒）；排板 09:19:45 决定；开盘一字没排到的接着排到 14:50；开盘买 09:35 撤；带子留 30 天。
- 新的浏览器文件一个都不加，只改 `holdings-page.js`、`app.js`（白名单在内存里，新文件要重启才发得出去）。持仓栏的样子先在 Claude Design 画布上画、所有者看过才写，放在最后（Task 16、17）。

## Review Focus

1. **全是 0 的五档**：09:15:00、14:57:00 那一眼和 15:00 以后五档全是 0。读成"卖盘全空 → 封住"或"卖一不在了 → 板开了"，会凭空成交或误卖。全零的一眼不读盘口、不改封板状态、不撮合。→ Task 3 `an all-zero book reads as nothing, not as a seal or a break`；Task 6 `an all-zero book matches nothing`。
2. **一批里有一只不新**：沪深快照时间不一样，停牌的不动。"下一眼"按每只自己的报价时间认；这一批最新的够新、某只却落后 60 秒以上，那只不触发、不撮合。→ Task 10 `a stock lagging a fresh batch neither triggers nor matches`。
3. **北京日期**：北京 09:15 是美东前一天晚上 20:15。委托编号、T+1、结算日、带子的文件名都按北京日期。→ Task 2 `beijing() gives Monday 09:15 for Sunday 20:15 in New York`；Task 12 `the watcher wakes for Monday's auction on Sunday evening in New York`。
4. **竞价那几分钟里重启**：09:22 才起来的服务没法在 09:19:45 决定排板撤不撤；09:27 重启时，压着的单要在 09:30:00 报出一次、只一次。→ Task 10 `first up at 09:22 the 排板 stays in and it is noted`、`held orders go out once at 09:30:00, also after a restart at 09:27`。
5. **报价回来的先后乱了**：1 秒一眼时请求可能比间隔慢，旧快照后到。同一时间只一个请求；某只的报价时间不比上次处理的新，就不再处理。→ Task 12 `a tick while a request is out is skipped`；Task 10 `an older quote of a stock is not processed again`。

---

## 开工前

- [ ] 用 superpowers:using-git-worktrees 从 `main`（现在是 `4c7348c`，含派活时说的 `ca7f0aa`）开工作副本，分支 `claude/trading-loop-stage1`。
- [ ] 设计稿和这份计划在主目录里还没提交（`git status` 是 `??`）。把 `docs/superpowers/specs/2026-12-18-trading-loop-design.md` 和本计划拷进工作副本，第一个提交只放这两份：`docs: the trading loop design and its stage 1 plan`。主目录里别的未提交文件不碰。
- [ ] `cd frontend && npm test` 全过，记下测试数（`frontend/` 没有依赖，不用 `npm ci`）。
- [ ] **2027 年交易日历**：日历只到 2026-12-31（`market-calendar.mjs:5`），元旦后盯盘、结算和别的定时步骤一起停。12-18 之后 2026 年只剩 9 个交易日（12-21 至 12-25、12-28 至 12-31），录带子和试跑多半要跨年。只照上交所的公告补：公告出了先做 Task 0；没出不等，照常开工，汇报时提醒。
- Task 15 要一个完整交易日从北京 09:10 跑到 15:05 之后（美东晚上 8:10 到凌晨 2:05），先看"要所有者定的"第 1 条。

## 现有代码

| 在哪 | 是什么 | 这份计划怎么用 |
|---|---|---|
| `market-provider.mjs:118–155` | `parseTencentQuotes` 只读字段 1、3、4、5、6、30–34、37；`:9` `MAX_SYMBOLS = 100`；`:216–306` `fetchBytes`（超时、限大小、不跟跳转）；`:308–326` `fetchQuotes` | 新加 `fetchQuoteText`（`fetchQuotes` 改成用它，行为不变）和 `parseTencentBooks`。`parseTencentQuotes` 不动：`test/market-provider.test.mjs:40` 用 `deepEqual` 钉着它的输出，多一个键就破 |
| `market-service.mjs:322–324`、`:99–154` | 报价 15 秒缓存、失败冷却 10 秒；只留 9 个字段 | 盯盘不用它（3 秒、1 秒过不去，五档会被丢）。行情栏和别处照旧 |
| `market-calendar.mjs:104`、`:209`、`:220`、`:234` | `getMarketSession`（只到分钟）、`isKnownTradingDate`、`previousTradingDates`、`tradingDaysBetween`；`:5` 只到 2026-12-31 | 交易日和"最多拿几天"用它；到秒的时段自己算（`exchange-rules.mjs` 的 `phaseAt`） |
| `look-schedule.mjs:21` | 北京时刻的格式器 | 照抄 |
| `look-log.mjs:75` | `marketOn(store, date)`：这天起作用的模式，带 `stage`（页面上的名字） | 第 4 道闸默认的"现在的模式"（设计 §7.6 第 4 行） |
| `market-looks.mjs:39`、`:57–74`、`:113–137` | `createMarketLooks`（定时器可注入）；从上一个交易日 15:00 那次看盘读涨停股；到点看盘的 `tick` | 加可选回调 `seen`，到点看盘后把涨停池、炸板池的股票交给录带子的名单；上一个交易日的涨停股照 `:60` 读 |
| `cycle-service.mjs:367` | `look()` 回 `members`（涨停池），炸板池只有家数 | `look()` 多回 `brokenMembers` |
| `strongest-service.mjs` | `snapshot({ maxAgeMs })`，涨停池每只带 `brokenCount`、`firstSealTime`，走东方财富的闸 | 盯盘拿炸板次数只经它，3 分钟最多一次 |
| `workbench-store.mjs:30`、`:97`、`:9` | `createStore`；`appendLine` 每行 fsync；文件名 `^[a-z][a-z0-9-]*\.(json|jsonl)$`；没有改名 | 账本照它写；加 `rename`（重开时旧账本改名留着）。带子不用它（要子目录、要压缩、不必每行 fsync） |
| `trades-ledger.mjs:61`、`:11`；`holdings-service.mjs:223` | `toCents`、`LedgerError`；按 `opId` 防重复的 `write` | 只参考写法，不 import、不改。手工账本的口径（成本不含费用、期初基线）和模拟账户不一样 |
| `holdings-page.js:96`、`:378`；`app.js` 的 `pageHtml`、`activate` | 持仓栏整页 | 默认改成模拟账户，原来的整页挪到 `#holdings/mine`，功能不变 |
| `server.mjs:139`、`:186`、`:311`、`:771`、`:875`、`:1448`、`:1564–1588`、`:1591–1622`、`:1634` | 静态白名单；服务的选项；用到才建；`guardWrite`；`apiRoutes`；非 GET 先过 `guardWrite`；带 `httpStatus` 的错误原样回页面；定时的东西在 `listening` 起、`close` 停；线上入口带哪些选项 | 新接口进 `apiRoutes`；盯盘照 `keyLooks` 的样子用 `paperWatch` 开关；拒绝用带 `httpStatus` 的错误，不新加 catch 分支 |
| `auction-look.mjs:19`、`streak.mjs:7` | 自己算涨停价（ST 还按 5%） | 不用：涨跌停以报价第 47、48 个字段为准 |
| `mode-service.mjs:539` | `startWatch`，每分钟看一次进化引擎的挂单 | 不动，和新盯盘无关 |
| `packages/replay/src/costs.ts` | 0.025%、5 元、0.001%、0.05% | 只对数，不 import |

录像：`~/.lunhui/fixtures/close-auction-2026-12-18/tencent-quotes-raw.txt`（UTF-8，29 个 `=== HHMMSS` 块，每块 5 只、每条 88 个字段）。对过的字段：买一到买五价 9/11/13/15/17、量 10/12/14/16/18；卖一到卖五价 19/21/23/25/27、量 20/22/24/26/28（量是手）；成交量 6（手）；成交额 37（万元）；换手率 38；涨停 47；跌停 48；报价时间 30。

## 设计里对不上的地方（照这里写）

1. §7.6 交易范围要"报价有成交"，可 09:15 排板时当天还没成交，09:15:00 那一眼五档还可能全是 0。照这里：集合竞价的单只查代码、名字、报价带着昨收和涨跌停价；09:25 以后第一眼没有开盘价的，单子不成交，09:30 撤，原因"没开盘"。连续竞价的单照原样查"有成交"。
2. §12 的"竞价后那一版收回盘前那一版压着的开盘买"要换版，换版是第二段的事。第一段只做机制：压着的单 09:30:00 之前能收回，收回的不报出、不成交（Task 10、11）；哪一版收回哪张由第二段调。
3. §7.10 持仓栏画了"了结的买卖""每天的净值"，§8 把它们放在第三段。第一段页面不画这两块，接口只给"了结了几笔"（"才 N 笔，说明不了什么"要用）。
4. §7.3 说"涨到就卖：现价涨到线上或以上"（像触发），§7.7 又有"'涨到就卖'挂在上面的单，现价严格高于委托价才成交"。照这里：现价到线上或以上时，下一张挂在线上的卖单；买一够得着就吃买盘，够不着就挂着，等哪一眼现价严格高于它，全部按线价成交（记"冲高成交"）。
5. §12 写"上线后先只录不交易"。派活时要求在隔离副本上录，所以录带子默认关（环境变量 `LUNHUI_PAPER_TAPE` 不写就是关），Task 15 在副本上打开。
6. §7.6 第 4 道闸按看盘记录的阶段名认。第一段没有买条目，这道闸只有函数和测试，默认的"现在的模式"取 `marketOn(store, date)?.stage`。

## 要所有者定的

**1. 交易时段机器不能睡（设计第 10 节第 1 条）。** 录带子那天要从北京 09:10 跑到 15:05 以后（美东晚上 8:10 到凌晨 2:05），机器一睡就断，验收白做；上线以后每个交易日也一样。
- (a) 只在验收那天：副本起来后跑系统自带的 `caffeinate -i -w <副本进程号>`，副本停了它也停。服务本身不加东西。
- (b) 服务自己挡：交易日北京 09:05 到 15:10 起一个 `caffeinate -i -w <服务进程号>`，收盘后停；在 Task 13 加一个开关和测试，线上也这样。
- (c) 你在系统设置里自己管，我们什么都不加。
- **建议 (a)**；线上要不要 (b) 等第二段上线前再定（第一段账户不会自己买，睡了只是少录带子）。**没答复之前不跑 Task 15。**

## 我替所有者定的（实现层）

**报价和带子**
1. 五档用新函数 `parseTencentBooks` 读，`parseTencentQuotes` 一字不改（它的输出被测试钉着，别处也在用）。
2. 盘口里的价一律记成分（整数），量记成股；集合竞价时的 `0.00` 档记成 0，不记成"没有"。
3. "下一眼"按每只自己的报价时间认，不按整批。整批太旧按这一批里最新的报价时间算（设计 §7.5）；另外，连续竞价时某只比整批最新的落后 60 秒以上，那只当作没有报价（多半停牌），不触发、不撮合。
4. 一次请求最多 40 只，挤不下时先留场内委托的股票，再留持仓，再留第二段的预案标的，最后是录带子的名单。
5. 退避：1 秒、3 秒节奏时一次请求最多等 2.5 秒，别的 5 秒；失败、或回得比 2 秒慢，都往下退一档（3→6→15，开盘那一分钟 1→3→6→15），成功一次回到原节奏。连续 3 眼失败或太旧，算"盯盘断了，从第一次失败那一刻起"。
6. 同一时间只一个请求在路上；轮到下一眼时上一个还没回，这一眼跳过。
7. 带子存腾讯回的原文（解好码的 `v_...` 那几行）、取的时刻、这次问了哪些代码；失败也记一行。放缓存目录 `tape/YYYY-MM-DD.jsonl`（北京日期），15:05 结算后压成 `.jsonl.gz`，30 个日历日以前的删掉。带子是缓存，不每行 fsync。
8. 录带子的名单：开盘前（09:10 那一跳）最多 30 只：上一个交易日 15:00 看盘记下的涨停股按连板数从高到低，再加题材名单的核心；留 10 个空位，10:00、11:30、14:30 到点看盘后把新进涨停池、炸板池的补进来（先涨停池），总数不过 40；当天只加不减。重启时从当天带子最后一行的代码接上。
9. 机器睡了、服务停了：两跳之间隔了 60 秒以上（在盯盘时段里），或者服务在盯盘时段里刚起来，记一条"这段时间没盯盘"，从上一次（带子最后一行，或 09:15）到这一刻。
10. 录带子用环境变量 `LUNHUI_PAPER_TAPE=on` 打开，默认关；盯盘本身（服务选项 `paperWatch`，线上入口打开）没东西可盯时不发请求。

**撮合**
11. 成交一律是 100 股的整数倍：吃盘口时每档的 20% 向下取到一手；排队排到的也向下取到一手。
12. 费用按一张委托累计算：每一笔收"累计到这一笔该收的 − 之前已收的"，所以整张委托只碰一次 5 元起收；每项四舍五入到分，费率用整数分数算（`25/100000`、`1/100000`、`5/10000`），不用浮点。
13. 要马上卖的单（到点卖、炸板卖、跌到就卖、最多拿几天、所有者卖掉）每一眼按新的盘口重新定价：`max(有效申报范围下限, 跌停价)`。
14. 跌停那头的排队，板打开时没成交的按跌停价成交，记"开板时成交"（买那头叫"炸板时成交"）。"涨到就卖"挂着的单记"冲高成交"，低吸挂着的买单记"回落成交"。
15. 竞价买的价 = 竞价价格 × 102% 向下取到分，开盘买 = 开盘价 × 101% 向下取到分，都不超过涨停价（参数可改 2、1 这两个数）。
16. 收盘竞价：14:57 那一刻还没进排队、价又正好挂在涨停（跌停）价上的单，按 14:57 前最后一眼那一边在这个价上的量排在后面（没有就是 0）。竞价成交的量 = 15:00 以后第一眼的成交量 − 15:00 以前最后一眼的成交量。
17. 数据断了的时候，到点该撤的单（含所有者要撤的）等恢复后第一眼：先按恢复的规矩撮合，再撤（设计"撤之前已经成交的照算"）。
18. 炸板次数从 `strongest.snapshot({ maxAgeMs: 180_000 })` 取，只在有挂在涨停价排队的买单、或持仓里有"炸板卖"时才取，3 分钟最多一次；取不到就不用它。

**卖法**
19. 开盘集合竞价里只看开盘卖、竞价卖、欠着的卖出和"到点卖 09:30"；跌到就卖、涨到就卖、炸板卖、别的到点卖从 09:30 以后第一眼起看。14:57 以后不下新单。
20. "到点卖"带"只在没封板时卖"、那一刻封着：记一条，这条当天不再看（重启后从记录接上）。
21. 开盘以前没盯着的股票"封住过"怎么认：09:30 以后才第一次看到它时，涨停池里有它、或它的炸板次数大于 0、或今天最高价等于涨停价，都算封住过（照设计 §7.5 的原话）。
22. 登记卖法时也要求有"跌到就卖"和"最多拿几天"（第二段的预案校验同一条）；没登记的走兜底，页面提示。

**风控和账户**
23. 两个闸含边界：总资产 ≤ 上一次结算净值的 97% 锁日亏损闸；≤ 最高结算净值的 85% 锁回撤闸。
24. 回撤闸锁了、所有者点"恢复"以后，最高净值从恢复时最近一次结算的净值重新算；不然一恢复马上又锁。
25. 账户第一次起来、账本是空的，就自己开户（100,000 元，记"系统开的"）。重开：要带 `confirm: "重开"`，旧账本改名成 `paper-account-YYYYMMDD-HHMMSS.jsonl`（北京时间）留着，再开一个新户（记"所有者开的"）。
26. 设置放数据目录 `paper-settings.jsonl`：每行是一整份数、谁改的、为什么，最后一行合格的算数；没有文件用设计的起步值。第一段只能经 `POST /api/paper/settings` 改，页面不放控件。
27. 账本里有一行读不出来（坏行）就算"账本读不出来"：不下任何新单，页面报错，不自己修；所有者重开才出得来。
28. 所有者"现在卖掉"：09:15–09:25 进集合竞价、挂跌停价；09:25–09:30 压到 09:30:00；午休压到 13:00:00；09:15 以前、14:57 以后、这只报价不新时拒绝。所有者撤单：不能撤的时段（09:20–09:30、14:57–15:00、午休）先记下，到能撤的第一刻撤；还压着没报出的单随时收回。
29. 日终结算：15:05 以后第一跳，持仓都有 15:00 以后的收盘价就结；没有就每跳再试，到 15:30 还缺就用最新知道的价结并写明。服务错过了结算：下次起来只补最近那一个交易日（收盘价用当天收盘后的报价，已经翻到下一个交易日就用它的昨收），更早的只记"这几天没结算"。
30. 09:25 以前持仓市值按上一次结算的收盘价算（没有就用报价的昨收）；09:25 以后按最新价（设计 §7.6）。
31. 涨跌停价和自己按昨收算的不一样：用报价的，这只这天记一条备注。持仓的报价昨收和上次结算价不一样：记一条"除权"备注，不调整。
32. 同一个来源（某条买条目、某只的某条卖法）被风控拦了，同一天同一道闸只记一条"没下单"，不每眼都记。

## 文件

| 文件 | 做什么 |
|---|---|
| `market-provider.mjs`（改） | `fetchQuoteText`、`parseTencentBooks` |
| `exchange-rules.mjs`（新） | 北京时刻、到秒的时段、能不能撤、涨跌停、交易范围、基准价、有效申报范围、一手、费用 |
| `paper-book.mjs`（新） | 读连续竞价的盘口、读集合竞价、读开盘结果、当天的封板状态、七种条件 |
| `paper-ledger.mjs`（新） | 账本记录、编号、能不能追加、折算成账户 |
| `paper-risk.mjs`（新） | 设置、总资产、两个闸、买和卖的九道闸 |
| `paper-match.mjs`（新） | 五种买法、各种卖单下什么价；连续竞价撮合和排队；开盘、收盘两个集合竞价；压着的单报出 |
| `paper-exits.mjs`（新） | 八种卖法、兜底、开盘那几分钟怎么卖、收盘定下明天卖的 |
| `quote-tape.mjs`（新） | 带子的写、读、压缩、清理 |
| `paper-account.mjs`（新） | 账户：每一眼的流程、留给第二段的口子、所有者的操作、结算、重启、给页面的数 |
| `quote-watcher.mjs`（新） | 节奏、退避、太旧、40 只、录带子的名单、喂给账户 |
| `market-looks.mjs`、`cycle-service.mjs`（改） | `seen` 回调；`look()` 多给 `brokenMembers` |
| `workbench-store.mjs`（改） | `rename` |
| `market-calendar.mjs`（改，Task 0，有公告才做） | 2027 年 |
| `server.mjs`、`README.md`（改） | 接口、开关、说明 |
| `scripts/replay-tape.mjs`（新） | 带子回放和逐眼查看 |
| `holdings-page.js`、`app.js`（改，最后） | 持仓栏默认模拟账户；手工记成交挪到 `#holdings/mine` |
| `test/fixtures/close-auction-2026-12-18.txt`（新） | 12-18 收盘竞价实录截出的两只八眼（公开行情） |
| `test/fixtures/paper-books.mjs`（新） | 测试用：造盘口、造一眼、造腾讯原文、读录像 |

---

### Task 0: 2027 年交易日历（上交所公告出了才做）

**Files:** Modify `frontend/market-calendar.mjs`；Test `frontend/test/market-calendar.test.mjs`

- [ ] **Step 1:** 找上交所"2027 年部分节假日休市安排"公告的原文页（sse.com.cn），记下地址。没有就跳过本任务，汇报写"2027 年日历还没补"。
- [ ] **Step 2: 写失败的测试**：`2027 holidays are closed days, sourced to the announcement`（每个休市区间头尾两天 `isKnownTradingDate` 是 false、`source` 是公告地址）；`the calendar crosses the year`（`previousTradingDates("2027-01-04", 1)` 是公告认定的 2026 年最后一个交易日；`tradingDaysBetween` 跨年按公告数）。
- [ ] **Step 3:** 单跑，看它失败。
- [ ] **Step 4:** 改：`holidays` 加 2027 年各区间，`LAST_DATE` 到 `2027-12-31`，`calendarCoverage` 和"只核实了 2026 年"那句话改成覆盖两年（原来断言 `'2026'` 的测试照新写法改，提交说明写明）。`npm test` 全过。
- [ ] **Step 5: Commit** — `feat(calendar): 2027 from the SSE announcement`

### Task 1: 五档报价

**Files:**
- Modify: `frontend/market-provider.mjs`（`:308` 的 `fetchQuotes` 改用新的 `fetchQuoteText`；新加 `parseTencentBooks`）
- Create: `frontend/test/fixtures/close-auction-2026-12-18.txt`
- Test: `frontend/test/market-provider.test.mjs`

**Interfaces — Produces:**
```js
/** 价都是分（整数），读不出或是 0 的价为 null；量都是股（字段的手 × 100）。
 * @typedef {{ symbol, name, quotedAt: string|null, quotedMs: number|null,
 *   last, prevClose, open, high, low,            // 字段 3、4、5、33、34
 *   limitUp, limitDown,                           // 字段 47、48
 *   volume, amountYuan, turnoverPct,              // 字段 6、37（万元→元）、38
 *   bids: {price, qty}[], asks: {price, qty}[] }} Book   // 各 5 档；0.00 记 0，不记 null */
export function parseTencentBooks(text, symbols)            // → Book[]，按 symbols 的顺序；没回的那只价为 null、十档 {0,0}
export async function fetchQuoteText(symbols, { fetchImpl = fetch, timeoutMs = 7000 } = {})  // → GB18030 解好的文本
```

- [ ] **Step 1: 截录像进仓库。** 用一段 `node -e` 只读地打开 `~/.lunhui/fixtures/close-auction-2026-12-18/tencent-quotes-raw.txt`，按 `/^=== /m` 切块，只留 `145635 145646 145657 145708 145719 145836 145953 150004` 这 8 块里 `sz000796`（凯撒旅业）、`sh600376`（首开股份）两行，块头 `=== HHMMSS` 照留，第一行写 `# 腾讯公开报价 qt.gtimg.cn，2026-12-18 收盘集合竞价实录，凯撒旅业、首开股份，每块一眼`，写到 `frontend/test/fixtures/close-auction-2026-12-18.txt`。同时建 `frontend/test/fixtures/paper-books.mjs`，先只放 `sample(hhmmss)`（读这份录像、取那一块的文本），加进 `check`。
- [ ] **Step 2: 写失败的测试：**

```js
test("books read the five levels, the limits and the turnover from the 12-18 close auction record", () => {
  const [k] = parseTencentBooks(sample("145635"), ["sz000796"]);
  assert.equal(k.name, "凯撒旅业");
  assert.deepEqual([k.last, k.prevClose, k.open, k.high, k.low, k.limitUp, k.limitDown], [338, 307, 322, 338, 318, 338, 276]);
  assert.equal(k.volume, 47_764_800);
  assert.equal(k.turnoverPct, 3.59);
  assert.deepEqual(k.bids.slice(0, 2), [{ price: 338, qty: 32_369_600 }, { price: 337, qty: 499_500 }]);
  assert.deepEqual(k.asks, Array(5).fill({ price: 0, qty: 0 }));
  assert.equal(k.quotedAt, "2026-12-18T14:56:33+08:00");
});
test("an auction look keeps its 0.00 levels: matched at bid1 and ask1, unmatched at the second level", () => {
  const [k] = parseTencentBooks(sample("145719"), ["sz000796"]);
  assert.deepEqual(k.bids.slice(0, 2), [{ price: 338, qty: 110_200 }, { price: 0, qty: 27_527_000 }]);
  assert.deepEqual(k.asks[0], { price: 338, qty: 110_200 });
  const [s] = parseTencentBooks(sample("145836"), ["sh600376"]);
  assert.deepEqual([s.bids[0], s.asks[1]], [{ price: 367, qty: 3_829_500 }, { price: 0, qty: 39_100 }]);
});
test("the 14:57:00 look and the looks after 15:00 have every level at zero", () => {
  // 145708 和 150004 两只的十档都是 { price: 0, qty: 0 }；150004 凯撒旅业 last 338、volume 47_980_800
});
test("parseTencentQuotes gives exactly the keys it gave before", () => {
  // 录像 145635 的凯撒旅业：Object.keys 还是原来那 14 个，不多不少；原来的 deepEqual 测试不改
});
```
- [ ] **Step 3:** 单跑 `test/market-provider.test.mjs`，新测试失败（`parseTencentBooks is not a function`）。
- [ ] **Step 4: 实现。** 认记录的那段正则和"第 2 个字段要等于代码"的核对，从 `parseTencentQuotes` 抽成一个内部函数两边共用；价"小数字符串 → 分"用 `Math.round(Number(s) * 100)`，`numeric` 过不了的为 null；档位价 `0.00` 记 0；`fetchQuotes(symbols, o)` = `parseTencentQuotes(await fetchQuoteText(requested, o), requested)`，原来的校验、空列表回 `[]` 照旧。
- [ ] **Step 5:** `npm test` 全过（原来的报价测试一条不改），`npm run check` 过。**Commit** — `feat(quotes): read the five levels, the limits and the auction rows from Tencent`

### Task 2: 交易所规则 `exchange-rules.mjs`

**Files:** Create `frontend/exchange-rules.mjs`；Test `frontend/test/exchange-rules.test.mjs`

**Interfaces — Consumes:** `Book`（Task 1）；`isKnownTradingDate`（`market-calendar.mjs`）。
**Produces:**
```js
export const RULES_2026 = Object.freeze({ from: "2026-07-06", limitPct: 10, lot: 100, maxQty: 1_000_000, cagePct: 2, cageCents: 10,
  commission: [25, 100_000], commissionMinCents: 500, transfer: [1, 100_000], stampSell: [5, 10_000] });
export function rulesOn(date)                          // 2026-07-06 以前抛 RangeError（附录一：这天起施行）
export function beijing(at)                            // → { date: "YYYY-MM-DD", clock: "HH:MM:SS" }
export function phaseAt(at, isTrading = isKnownTradingDate)
  // → "closed"|"unknown"|"pre"|"open-auction"|"open-auction-locked"|"no-orders"|"continuous"|"lunch"|"close-auction"|"after"
export function canCancel(phase)                       // 只有 "open-auction"、"continuous" 是 true
export function limitPrices(prevCloseCents, rules)     // → { up, down }，四舍五入到分
export function inScope({ symbol, name })              // → { ok, why }
export function basePrice(side, book)                  // 买：卖一→买一→最新价→昨收；卖：买一→卖一→最新价→昨收（价为 0 的档不算）
export function cage(side, book, rules)                // 买：max(基准×102%, 基准+10) 四舍五入；卖：min(基准×98%, 基准−10)
export function checkPrice(side, priceCents, book, venue, rules)   // venue "auction"|"held"|"continuous" → { ok, why }
export function lotsDown(shares)
export function feesFor(side, beforeCents, fillCents, rules)       // → { commission, transfer, stamp }：这一笔该收的（按整张委托累计）
export function worstFees(side, amountCents, rules)                // 冻结现金用
```

- [ ] **Step 1: 写失败的测试：**
  - `beijing() gives Monday 09:15 for Sunday 20:15 in New York` — `beijing(new Date("2026-12-20T20:15:00-05:00"))` 是 `{ date: "2026-12-21", clock: "09:15:00" }`。
  - `the phases by the second` — 2026-12-21：`09:14:59` pre，`09:15:00` open-auction，`09:19:59` open-auction，`09:20:00` open-auction-locked，`09:24:59` open-auction-locked，`09:25:00` no-orders，`09:29:59` no-orders，`09:30:00` continuous，`11:29:59` continuous，`11:30:00` lunch，`12:59:59` lunch，`13:00:00` continuous，`14:56:59` continuous，`14:57:00` close-auction，`14:59:59` close-auction，`15:00:00` after；2026-12-19（周六）closed；日历外的日子 unknown。
  - `orders can be cancelled only in the opening auction before 09:20 and in continuous trading`。
  - `limits are 10% of the previous close, half up to the cent` — `limitPrices(307)` `{ up: 338, down: 276 }`；`349` → `{ 384, 314 }`；`148640` → `{ 163504, 133776 }`；`1023` → `{ 1125, 921 }`。
  - `the cage: buy up to max(102%, +0.10) of the base, sell down to min(98%, −0.10)` — 买基准 300 → 310，1000 → 1020，675 → 689；卖基准 300 → 290，1000 → 980，650 → 637。
  - `the base price falls back in order` — 买：卖一有就卖一；卖盘全 0 用买一；都没有用 last；last 是 null 用昨收；卖反过来。
  - `the auctions are bound by the limits only; continuous trading by the cage too` — 卖一 320 的盘口，买 338 在 `"auction"` 合法，在 `"continuous"` 不合法、`why` 是"超出有效申报范围"；高过涨停价在哪都"超出涨跌停"。
  - `scope: main board only, no ST, 退, N or C` — `sh600376`、`sz000796`、`sz001979` 合格；`sz300750`、`sh688981`、名字 `*ST张三`、`退市李四`、`N王五`、`C赵六` 不合格。
  - `lots round down to 100` — `lotsDown(4444)` 4400，`lotsDown(99)` 0。
  - `fees: 0.025% with 5 yuan an order, 0.001% transfer, 0.05% stamp on sells` — `feesFor("buy", 0, 2_000_000)` `{ commission: 500, transfer: 20, stamp: 0 }`；`feesFor("buy", 0, 3_037_500)` `{ 759, 30, 0 }`；`feesFor("sell", 0, 3_267_000)` `{ 817, 33, 1634 }`；同一张委托两笔：`feesFor("buy", 0, 600_000)` `{ 500, 6, 0 }`，`feesFor("buy", 600_000, 600_000)` `{ 0, 6, 0 }`；`worstFees("buy", 1_931_800)` 519。
- [ ] **Step 2:** 单跑，全失败（模块不存在）。
- [ ] **Step 3: 实现。** 时刻照 `look-schedule.mjs:21` 的格式器；四舍五入用整数：`Math.floor((a * num * 2 + den) / (2 * den))`。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check`（加进 `check`）过。
- [ ] **Step 5: Commit** — `feat(paper): the exchange's rules: phases, limits, the price cage, lots and fees`

### Task 3: 读盘口 `paper-book.mjs`

**Files:** Create `frontend/paper-book.mjs`；Modify `frontend/test/fixtures/paper-books.mjs`；Test `frontend/test/paper-book.test.mjs`

**Interfaces — Consumes:** `Book`、`limitPrices`。
**Produces:**
```js
export function isEmptyBook(book)              // 十档价和量全是 0
export function readContinuous(book)           // 全零 → null；否则 { sealed, sealQty, touching, sealedDown, downQty, bid1, ask1 }
export function readAuction(book)              // 全零 → null；否则 { price, matched, unmatchedBuy, unmatchedSell, atLimitUp, atLimitDown, amountCents, sealCents, changePct }
export function readOpen(book)                 // 09:25 以后第一眼：没有开盘价 → null；否则 { open, volume, oneWord, oneWordDown, sealQty, downQty }
export function seedDayState(book, poolFact)   // 09:30 以后才第一次看到的股票：涨停池里有它、炸板次数>0、或最高价=涨停价 → sealedOnce
export function nextDayState(state, book, { at })   // 只在连续竞价、非全零时调；→ { sealedOnce, sealedNow, touchedOnce, brokeAt, breaks, sealedDownNow }
export function holds(condition, ctx)          // → true|false|null（null = 看不出）
//   condition.kind: "openChange"(min?,max?) "oneWord"(is) "auctionAmount"(minWan) "auctionSeal"(minWan) "sealedNow" "brokeToday" "changeNow"(min?,max?)
//   ctx: { phase, book, auction (readAuction 的), open (readOpen 的), state (DayState) }
```
`test/fixtures/paper-books.mjs` 加 `book({ symbol, name, at, last, prev, open, high, low, volume, bids, asks })`（价是分、量是股，涨跌停按 `limitPrices` 填）、`look(at, books, { stale })`、`quoteLine(book)`（反过来造一条 88 个字段的腾讯原文，给 Task 9、14 用）。

- [ ] **Step 1: 写失败的测试：**
  - `a sealed board: no asks and bid1 at the limit` — 录像 145635 凯撒旅业：`sealed` true，`sealQty` 32_369_600；首开股份 145635：`sealed` false，`touching` false。
  - `touching: the last or ask1 at the limit, not sealed`；`sealed limit down: no bids and ask1 at the limit down`。
  - `an all-zero book reads as nothing, not as a seal or a break` — 录像 145708：`readContinuous`、`readAuction` 都是 null；`nextDayState(s, 全零, …)` 和 `s` `deepEqual`。
  - `the auction from the 12-18 record` — 145719 凯撒旅业：`{ price: 338, matched: 110_200, unmatchedBuy: 27_527_000, unmatchedSell: 0, atLimitUp: true, amountCents: 37_247_600, sealCents: 9_304_126_000 }`，`changePct.toFixed(2)` 是 `"10.10"`；145836 首开股份：`price` 367、`matched` 3_829_500、`unmatchedSell` 39_100、`atLimitUp` false。
  - `the same 14:57:18 look read as continuous would look like a broken board` — `readContinuous(145719 凯撒)` 的 `sealed` 是 false（钉住"收盘竞价不能按连续竞价读"的理由）。
  - `the open's first look gives the open, the auction volume and a 一字 seal` — 造：开盘价 338 = 涨停，`volume` 3_000_000，买一 338/15_000_000 → `{ open: 338, volume: 3_000_000, oneWord: true, sealQty: 15_000_000 }`；开盘价 null → null。
  - `day state: sealed, broken at the look it opened, resealed clears brokeAt, breaks counts` — 10:00:00 封住；10:01:03 卖一出现 → `brokeAt` 是 10:01:03 那一刻、`breaks` 1；10:02:00 又封住 → `brokeAt` null、`sealedOnce` true。
  - `seeded late: the pool or a high at the limit count as sealed once` — 最高价=涨停 → true；`{ brokenCount: 2 }` → true、`breaks` 2；`{ inUpPool: true }` → true；都没有 → false。
  - `conditions: the auction price in the auction, the open after 09:25, the continuous ones only in continuous trading` — 昨收 307：竞价 301（−1.95%）时 `openChange { min: -2 }` true，300 时 false；竞价在涨停时 `oneWord { is: false }` false；`auctionSeal { minWan: 10000 }` 对 145719 是 false（9,304 万多一点不到 1 亿）；集合竞价时 `sealedNow` 是 null；`brokeToday` 状态不知道时 null；`changeNow { min: 5 }` 现价 322 是 false。
- [ ] **Step 2:** 单跑，全失败。
- [ ] **Step 3: 实现**（照设计 §7.5 的两张读法：连续竞价那张表；集合竞价时买一=卖一=竞价价格、量是已匹配，价为 0 的买二/卖二是没匹配的量）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): read the book in continuous trading and in the auctions, the day's seal and the seven conditions`

### Task 4: 账本 `paper-ledger.mjs`，`store.rename`

**Files:** Create `frontend/paper-ledger.mjs`；Modify `frontend/workbench-store.mjs`；Test `frontend/test/paper-ledger.test.mjs`、`frontend/test/workbench-store.test.mjs`

**Interfaces — Consumes:** `feesFor`、`worstFees`、`lotsDown`（Task 2）。
**Produces:** 记录（每行一条，都带 `v: 1, kind, id, at（ISO）, date（北京）`）：

| kind | 另外的字段 | id |
|---|---|---|
| `open` | `capitalCents: 10_000_000, by: "system"\|"owner", opId` | `open` |
| `order` | `side, symbol, name, priceCents, qty, venue: "auction"\|"held"\|"continuous", releaseAt, until, checkAt, reprice, how（买法或卖法的中文名，或"所有者卖掉"）, by: "plan"\|"rule"\|"owner", origin, plan: null\|{planId, version, entryId}, params, quotedMs, look` | `orderId(date, origin, n)` |
| `fill` | `orderId, priceCents, qty, feesCents: {commission, transfer, stamp}, how, quotedMs, look` | `${orderId}:f${k}` |
| `queue` | `orderId, aheadShares, volumeShares, quotedMs, brokenCount` | `${orderId}:q${quotedMs}` |
| `cancel` | `orderId, why, by: "system"\|"owner"` | `${orderId}:x` |
| `notPlaced` | `side, symbol, origin, gate: 1–9, why, look` | `${date}:${origin}:n${gate}` |
| `sellRules` | `symbol, rules, from: null\|{planId, version}` | `${date}:rules:${symbol}:${k}` |
| `settle` | `closesCents: {symbol: cents}, cashCents, valueCents, equityCents, peakCents, owed: [{symbol, why}], notes` | `${date}:settle` |
| `control` | `what: "stop"\|"resume"\|"dailyLock"\|"drawdownLock"\|"drawdownResume"\|"cancelRequest"\|"ruleSpent", by, why, opId, orderId?, symbol?` | 所有者的 `owner:${opId}`；系统的 `${date}:${what}:…` |
| `note` | `what: "gap"\|"exRights"\|"limitMismatch"\|"undecided"\|"lateSettle"\|"noSettle", text, symbol?, from?, to?` | `${date}:note:${what}:${symbol ?? from}` |

```js
export const ACCOUNT_FILE = "paper-account.jsonl";
export class PaperLedgerError extends Error { /* code: "DUPLICATE_ID"|"BROKEN" */ }
export function orderId(date, origin, n)        // "2026-12-21:sell.sz000796.stop:1"；origin 只许 [a-z0-9.-]，否则 RangeError
export function foldAccount(records)            // → Account；记录违规抛 PaperLedgerError("BROKEN")
export function checkAppend(account, record)    // 能追加就不出声；id 重复 DUPLICATE_ID；成交超量、撤了还成交、卖超可卖 BROKEN
export function sellableOf(position, date)      // date 以前买的股数
// Account = { opened: {date, capitalCents}|null, cashCents, frozenCents, availableCents,
//   positions: Map<symbol, { symbol, name, qty, lots: [{date, qty}], costCents /*含买入费用*/, openedOn, buyOrderId, rules: {list, from, at}|null }>,
//   orders: Map<id, { record, state: "held"|"open"|"done"|"cancelled", filled, remaining, amountCents, feesCents, queue, lastQuotedMs, cancelRequested }>,
//   closed: [{ symbol, name, boughtOn, soldOn, qty, pnlCents, buyOrderId, sellOrderId }],
//   settles, lastSettle, peakCents, controls: { stopped, dailyLockOn, drawdownLocked }, owed: [{symbol, why}], spent: Set<"date:symbol:kind">, notes, ids: Set }
```
`workbench-store.mjs` 加 `rename(from, to)`：两个名字都要过 `NAME`；目标已经有了抛错，不覆盖。

- [ ] **Step 1: 写失败的测试：**
  - `nothing recorded is not opened; the opening gives 10,000,000 cents of cash`。
  - `a buy fill: cash down by the amount and the fees, a lot dated that day, the cost with the fees` — 4,500 股 @675、费用 `{759, 30, 0}` → `cashCents` 6_961_711、`costCents` 3_038_289。
  - `a resting buy freezes price × remaining and the worst fees` — 2,600 股 @743 → `frozenCents` 1_932_319、`availableCents` 8_067_681。
  - `today's shares are not sellable today` — 12-21 买的：`sellableOf(p, "2026-12-21")` 0，`"2026-12-22"` 4_500。
  - `a sell that empties the position records the closed trade` — 12-21 买 4,500 @675（费用 789），12-22 卖 4,500 @726（费用 `{817, 33, 1634}`）→ `closed[0].pnlCents` 226_227、`cashCents` 10_226_227、持仓没了。
  - `the same id twice: checkAppend refuses the second and the fold keeps the first`。
  - `a fill beyond the order, after its cancel, or a sell beyond what is sellable is BROKEN`。
  - `the latest queue record of an order stands`。
  - `settles give the equity history and the peak; drawdownResume restarts the peak from the latest settle`。
  - `stop holds until resume; a daily lock only on its date; a drawdown lock until resume; owed comes from the latest settle`。
  - `orderId keeps to the date, the origin and the attempt` — 上面那个例子；`origin` 里有 `/` 抛 RangeError。
  - store：`rename moves a data file and refuses an existing target or a name outside the pattern`。
- [ ] **Step 2:** 单跑两个文件，失败。
- [ ] **Step 3: 实现。** 折算照追加顺序；成交的费用用记录里存的，不重算。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the account's append-only ledger and its fold; the store can rename a file`

### Task 5: 风控闸 `paper-risk.mjs`

**Files:** Create `frontend/paper-risk.mjs`；Test `frontend/test/paper-risk.test.mjs`

**Interfaces — Consumes:** Task 2、3、4 的函数，`Account`。
**Produces:**
```js
export const DEFAULT_SETTINGS = Object.freeze({ maxNames: 3, nameShare: Object.freeze([1, 3]), dailyLossPct: 3, drawdownPct: 15 });
export const SETTINGS_FILE = "paper-settings.jsonl";
export function checkSettings(values)            // maxNames 1–10；nameShare [num, den] 1≤num≤den≤10；dailyLossPct 0.5–20；drawdownPct 1–50；不对抛 RangeError
export function readSettings(records)            // → { values, at, by, why }，最后一行合格的；没有 → { values: DEFAULT_SETTINGS, at: null, by: null, why: null }
export function totalAssets(account, { phase, books, settleCloses })   // 现金（含冻结）+ 持仓市值；09:25 以前用 settleCloses（没有用昨收），以后用最新价
export function lockState(account, totalCents, settings, date)      // → { dailyLocked, drawdownLocked }
export function checkBuy(intent, ctx)   // → { ok: true, qty, priceCents } | { ok: false, gate, why, pause? }
export function checkSell(spec, ctx)    // → { ok: true, qty } | { ok: false, gate, why }
//   ctx: { account, date, phase, venue, book, fresh, settings, totalCents, locks, stage, soldToday: Set, rules }
//   intent: { symbol, name, fraction: 1..10, priceCents, modes: string[]|null }；spec: { symbol, priceCents, venue }
```

- [ ] **Step 1: 写失败的测试**（每条都断言拦在第几道、原因是什么）：
  - `gates run in order and the first that fails is the one said`。
  - `gate 1: stop, the daily lock and the drawdown lock refuse buys, never sells`。
  - `gate 2: a stale quote, out of scope, or no trade yet in continuous trading; in the auction only the code, the name and the limits` — 见"设计里对不上的地方"第 1 条。
  - `gate 3: nothing new from 14:57, at lunch, before 09:15 or after 15:00; the opening auction takes auction orders, 09:25–09:30 held ones only`。
  - `gate 4: the stage in force must be one of the modes; no stage refuses; 分歧 is a stage like the others` — 返回 `pause: true`。
  - `gate 5: over the cage in continuous trading is refused, in the auction only the limits count` — 卖一 320 时买 338。
  - `gate 6: three tenths of 100,000 at 6.75 is 4,400 shares; under 100 shares is not placed` — 1 成买茅台 163,504 分 → 拦，"不够 100 股"。
  - `gate 7: a third of the total at most, three names at most counting resting buys, no adding, nothing bought back the day it was sold` — 5 成 @1000 分缩到 3,300 股；已有 2 只持仓加 1 张场内买单时拦。
  - `gate 8: available cash trims by lots and nothing left refuses` — 可用 1,000,000 分、@675、要 4,400 → 1,400。
  - `gate 9: a sell takes every share bought before today and none bought today`。
  - `total assets use the last settle's close before 09:25 and the last price after` — 12-21 买 4,500、结算价 726：12-22 09:20 市值 3_267_000；09:31 最新价 700 → 3_150_000。
  - `the daily lock at 97% of the last settle: 9,700,000 locks, 9,700,001 does not`；`the drawdown lock at 85% of the peak`。
  - `settings: defaults without a file, the last good line wins, bad values are refused`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（顺序照设计 §7.6 的表；第 6 道：`lotsDown(floor(total × fraction / 10 / price))`）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): total assets, the nine gates, the two locks and the settings`

### Task 6: 撮合一：连续竞价 `paper-match.mjs`

**Files:** Create `frontend/paper-match.mjs`；Test `frontend/test/paper-match.test.mjs`

**Interfaces — Consumes:** Task 2、3。
**Produces:**
```js
export function buyOrder(intent, ctx)
  // intent.method → 下什么单（ctx: { book, auction, open, rules }）：
  //   "排板"  涨停价，venue "auction"，checkAt "09:19:45"，until params.until ?? "14:50:00"；
  //          params.minSealWan：09:19:45 时竞价封单不到这么多万也撤（设计 §7.3 排板的参数）
  //   "竞价买" min(floor(竞价价格 × (100+markupPct)/100), 涨停价)，markupPct 默认 2，venue "auction"
  //   "开盘买" min(floor(开盘价 × (100+chasePct)/100), 涨停价)，chasePct 默认 1，venue "held"，releaseAt "09:30:00"，until "09:35:00"
  //   "打板"  涨停价，venue "continuous"，until params.windowEnd ?? "14:50:00"
  //   "低吸"  params.priceCents，或昨收 × (100+prevPct)/100 四舍五入，venue "continuous"，until params.windowEnd
  // → { priceCents, venue, releaseAt, until, checkAt, reprice: false }
export function sellOrder(exit, ctx)
  // exit.venue "auction" → 跌停价；"held"、"immediate" → max(cage("sell"), 跌停价)、reprice true；"take" → exit.lineCents
export function matchContinuous(order, state, book, ctx)
  // → { fills: [{ qty, priceCents, how }], state, queue: null|{ aheadShares, volumeShares, quotedMs, brokenCount } }
  //   state = { priceCents, filled, remaining, queue, lastQuotedMs }；ctx = { rules, brokenCount: number|null }
  //   book.quotedMs ≤ state.lastQuotedMs 时什么都不做（不是下一眼）
```
排队这一段（设计 §7.7）签名和测试定不下来，照这个写：
```js
// 买单；卖单在跌停那头对称（卖一↔买一、封住↔封死跌停、sealQty↔downQty、"炸板时成交"↔"开板时成交"、"吃卖盘"↔"吃买盘"）
const c = readContinuous(book);
if (!c) return unchanged;                                        // 全零不读
if (state.queue) {
  if (!c.sealed) return fillAll(state.priceCents, "炸板时成交");                // 卖一出现，或现价低于涨停价
  if (ctx.brokenCount != null && state.queue.brokenCount != null && ctx.brokenCount > state.queue.brokenCount)
    return fillAll(state.priceCents, "炸板时成交");                              // 两眼之间炸了又回封，涨停池看得出
  let ahead = state.queue.aheadShares - (book.volume - state.queue.volumeShares);
  const mine = ahead < 0 ? Math.min(state.remaining, lotsDown(-ahead)) : 0;    // 前面排完以后的量才轮到我们
  ahead = Math.max(0, Math.min(ahead, c.sealQty));                               // 真实的买一更少：前面有人撤了
  return { fills: mine ? [{ qty: mine, priceCents: state.priceCents, how: "排队排到" }] : [], queue: { aheadShares: ahead, volumeShares: book.volume, quotedMs: book.quotedMs, brokenCount: ctx.brokenCount ?? state.queue.brokenCount } };
}
// 还没排队：先从卖一往上吃到委托价，每档 lotsDown(档量 × 20 / 100)，记"吃卖盘"
// 还剩、封住了、委托价就是涨停价：排在这一眼整个买一后面 → queue { aheadShares: c.sealQty, volumeShares: book.volume, ... }
// 还剩、现价严格低于委托价：剩下的全部按委托价成交，记"回落成交"（卖单：现价严格高于委托价，"冲高成交"）
```

- [ ] **Step 1: 写失败的测试**（盘口用 `paper-books.mjs` 的 `book()`；凯撒旅业的价，昨收 307、涨停 338）：
  - `the order never matches the look that placed it, and a look with the same quote time is not the next one`。
  - `eating the asks takes at most 20% of each level, in lots` — 打板买 4,500 @338；下一眼卖一 338/10_000、没封 → 成交 2,000 @338"吃卖盘"，剩 2,500。
  - `then the board seals: the rest queues behind the whole first sealed bid` — 再下一眼封住、买一 5_000_000 → `queue.aheadShares` 5_000_000。
  - `a board sealed at first sight is not reached (秒封排不到)` — 一到就封、买一 30_000_000；之后 10 眼每眼成交 1_000_000、买一不变 → 没有成交，`aheadShares` 20_000_000。
  - `the queue's turn comes (排队排到)` — 前面 1_000_000；成交 800_000 → 200_000；再成交 500_000 → 成交 2,500"排队排到"。
  - `a smaller bid1 shrinks what is ahead` — 前面 1_000_000、没成交、买一 600_000 → 600_000。
  - `the board opens: the rest fills at the limit (炸板时成交)` — 排着时卖一出现 338/50_000 → 剩下的全部 @338。
  - `opened and resealed between looks` — 前面 100_000、两眼间成交 400_000、还封着 → 成交"排队排到"；前面 10_000_000、成交 100_000、`ctx.brokenCount` 2 大于排队时记的 1 → 全部"炸板时成交"。
  - `低吸 fills when the last trades strictly below its price; equal is not (回落成交)` — 2,000 @650、卖一 651：现价 650 不成交；下一眼 649 → 2,000 @650。
  - `an immediate sell is priced at max(cage low, limit down) and eats bids at 20% a level (吃买盘)` — 4,500 股，买一 700/10_000、买二 699/50_000、跌停 600 → 价 686；成交 2,000 @700、2,500 @699。
  - `what is left of it is repriced at the next look` — 下一眼买一 650 → 价 637。
  - `a sealed limit down: the sell queues behind the whole ask; when it opens the rest goes at the limit down (开板时成交)`。
  - `涨到就卖 eats bids at or above its line, else waits for a last strictly above (冲高成交)`。
  - `an all-zero book matches nothing`（Review Focus 1）。
  - `buyOrder prices each method` — 排板 338、`checkAt` "09:19:45"、`until` "14:50:00"；竞价买：竞价 330 → 336；竞价 333 → 338（不过涨停）；开盘买：开盘 330 → 333、`releaseAt` "09:30:00"、`until` "09:35:00"。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（上面那段排队照写，别的照签名和测试）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): continuous matching: eating the book at 20% a level, the queue, the board opening`

### Task 7: 撮合二：两个集合竞价和压着的单

**Files:** Modify `frontend/paper-match.mjs`；Test `frontend/test/paper-match.test.mjs`

**Interfaces — Produces:**
```js
export function trackOpenAuction(order, state, book, clock)   // 09:15–09:25 每一眼；只管挂在涨停价的买单、挂在跌停价的卖单 → state（auction.aheadShares）
export function settleOpenAuction(order, state, book)         // 09:25 以后第一眼 → { fills, carry: null|{ aheadShares, volumeShares, quotedMs }, expire, why }
export function releaseHeld(order, preOpenBook, firstBook, rules)   // 09:30:00（或 13:00:00）报出 → { ok: true, priceCents } | { ok: false, why }
export function freezeForClose(order, state, lastContinuousBook)    // 14:57 那一刻；没排队又挂在涨停/跌停价的，按第 16 条入队
export function settleCloseAuction(order, state, volumeBefore, afterBook)   // 15:00 以后第一眼 → { fills }
```
开盘竞价里的排队（设计 §7.7）这样跟：
```js
// trackOpenAuction：挂在涨停价的买单（卖单对称：跌停价、没匹配的卖单在卖二）
const a = readAuction(book);
if (!a || !a.atLimitUp || order.priceCents !== book.limitUp) return state;     // 全零、或竞价价格不在涨停：看不到涨停价上排了多少，不动
const total = a.matched + a.unmatchedBuy;                                       // 涨停价上的全部买单
if (state.auction?.aheadShares == null) return { ...state, auction: { aheadShares: total } };   // 挂单后第一次看到
if (clock < "09:20:00") return { ...state, auction: { aheadShares: Math.min(state.auction.aheadShares, total) } };
return state;                                                                    // 09:20 以后谁都撤不了，不再取小
// settleOpenAuction：o = readOpen(book)；没有 o → 不成交、expire、why "没开盘"
//   委托价 > 开盘价：全部按开盘价，"竞价成交"；等于开盘价又不在涨停价：不成交、expire
//   开盘一字、委托价是涨停价：ahead = state.auction?.aheadShares ?? (o.volume + o.sealQty)（一次没看到过涨停价就排在最后）；
//     mine = min(remaining, lotsDown(max(0, o.volume − ahead)))，"竞价排到"；
//     还剩 → carry { aheadShares: max(0, ahead − o.volume), volumeShares: o.volume, quotedMs }，09:30 起按连续竞价接着排
```

- [ ] **Step 1: 写失败的测试：**
  - `排板 一字: ahead is every bid at the limit when first seen, smaller only before 09:20; nothing filled; the rest queues on` — 09:15:03 竞价在涨停、已匹配 2_000_000、没匹配 30_000_000 → 32_000_000；09:16:00 竞价 330 → 不动；09:18:00 共 28_000_000 → 28_000_000；09:21:00 共 20_000_000 → 还是 28_000_000；开盘 338 一字、成交量 3_000_000、买一 18_000_000 → 不成交，`carry.aheadShares` 25_000_000。
  - `排板 gets part when the auction volume passes what is ahead (竞价排到)` — 前面 1_000_000、开盘一字成交量 1_002_000、要 4,500 → 成交 2,000，剩 2,500 接着排，前面 0。
  - `排板 never saw the limit, then opens 一字: it is last in line` — 成交量 3_000_000、买一 15_000_000 → 前面 18_000_000，不成交，`carry.aheadShares` 15_000_000。
  - `排板 kept and the open is not 一字: all of it at the open (竞价成交)` — 开盘 330 → 4,500 @330。
  - `竞价买 above the open fills at the open; at the open, not at a limit, nothing and it expires` — 335 对开盘 330 → 全部 @330；330 对 330 → 不成交、`expire`。
  - `开盘卖 at the limit down fills at an open above it; a 一字 limit-down open queues behind every sell at the limit and goes on` — 卖 4,500 @276：开盘 300 → 全部 @300；开盘 276 一字跌停、跌停价上卖单第一次看到 5_000_000、成交量 1_000_000 → 不成交、`carry.aheadShares` 4_000_000。
  - `a held 开盘买 goes out at 09:30:00 against the last book before 09:30; over the cage it is not placed` — 委托 680：09:29:50 那一眼卖一 660 → 上限 673 → `{ ok: false, why: "超出有效申报范围" }`；卖一 670 → 上限 683 → 可以。
  - `with no readable book before 09:30 the first look after it prices the release`；`a held sell is priced at release, not before`。
  - `the close auction does not fill 凯撒旅业 out of thin air` — 用录像：打板买 4,500 @338 在 145635 那一眼下；145646 封住入队 → `aheadShares` 28_866_600；145657 成交 300 股、买一 28_706_500 → 28_706_500；`freezeForClose`；145708、145719、145836、145953 四眼不改 state（`deepEqual`）；`settleCloseAuction(order, state, 47_797_900, 150004)` → 竞价成交 182,900 股不到前面的 → 没有成交。
  - `the close auction knocks the board open: everything at the close (竞价成交)` — 把 150004 的 `last` 改成 330 → 4,500 @330。
  - `首开股份 closes at 3.72: a buy at 3.73 fills at 3.72, at 3.72 nothing, a sell at 3.71 fills at 3.72` — 单在 145657 那一眼下；14:57 以后四眼不撮合；`volumeBefore` 496_462_300、15:00 以后 507_152_400。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（开盘那段照上面写；收盘：排在涨停价上、收盘还在涨停 → `lotsDown(max(0, 竞价成交量 − 前面))`"竞价排到"，收盘低于涨停 → 全部按收盘价"竞价成交"；没排队的：买严格高于收盘价、卖严格低于收盘价全部按收盘价，等于又不在涨跌停的不算）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the opening and closing auctions, and held orders going out at 09:30`

### Task 8: 卖法 `paper-exits.mjs`

**Files:** Create `frontend/paper-exits.mjs`；Test `frontend/test/paper-exits.test.mjs`

**Interfaces — Consumes:** `holds`、`readContinuous`（Task 3），`sellableOf`（Task 4），`tradingDaysBetween`。
**Produces:**
```js
export const SELL_KINDS = Object.freeze(["open", "auction", "at", "break", "stop", "take", "noSeal", "days"]);
//   开盘卖 / 竞价卖 {when: 条件[1..3]} / 到点卖 {time:"HH:MM", onlyUnsealed} / 炸板卖 {waitMin=0} /
//   跌到就卖 {priceCents|pct} / 涨到就卖 {priceCents|pct} / 收盘没板明天卖 / 最多拿几天 {n}
export const FALLBACK_RULES = Object.freeze([Object.freeze({ kind: "stop", pct: 10 }), Object.freeze({ kind: "days", n: 5 })]);
export function checkRules(rules)                    // 不认识的、数不对的、缺 stop 或缺 days 抛 RangeError
export function lineOf(rule, costCents, qty)         // priceCents 照用；pct：跌到 = 成本×(100−pct)/(100×qty)，涨到 = ×(100+pct)，四舍五入到分
export function openingVenue(clock)                  // < "09:25:00" "auction"；< "09:30:00" "held"；之后 "immediate"
export function exitFor(holding, ctx)
  // → null | { kind, why, venue: "auction"|"held"|"immediate"|"take", lineCents?, fallback?, spend? }
  //   ctx: { date, clock, phase, book, state /*DayState*/, auction, spent: Set, tradingDaysBetween }
  //   spend: true 表示"到点卖那一刻封着"：不卖，这条当天不再看
export function closeDecisions(account, closesCents, limitsUp, expiredSells)   // → [{ symbol, why: "收盘没板" | "没卖掉" }]
```

- [ ] **Step 1: 写失败的测试**（持仓 4,500 股、成本 3_038_289 分、12-21 买的，除非另说）：
  - `nothing fires for shares bought today`（今天买的，跌到线下也是 null）。
  - `开盘卖 goes into the auction from 09:15; missed, it goes held or at once` — 09:15:00 `venue` "auction"；服务 09:26 才起来 → "held"；09:40 → "immediate"。
  - `竞价卖 fires on the first look from 09:20:00 to 09:24:50 whose conditions hold` — 09:19:57 条件成立也是 null；09:20:00 → `{ kind: "auction", venue: "auction" }`；09:24:51 → null。
  - `到点卖 fires at its time; with 只在没封板时卖 a sealed board spends it for the day` — 10:29:59 null；10:30:00 封着 → `{ spend: true }`；`spent` 里有它以后 10:31 也 null。
  - `到点卖 09:30 is decided from 09:25 and goes held`。
  - `炸板卖 after the wait without a reseal` — `waitMin: 3`、10:00:00 炸开：10:02:59 null，10:03:00 卖；10:01 又封上 → null。
  - `跌到就卖 at or below the line, from the cost with the fees` — `pct: 5` → 线 641：现价 641 卖，642 不卖。
  - `涨到就卖 at or above the line, priced at the line` — `pct: 10` → 线 743：`{ venue: "take", lineCents: 743 }`。
  - `最多拿几天 on day N at 14:50, or at the first look after` — 12-14 买、`n: 3`：12-17 14:49:59 null；12-17 14:50:00 卖；12-18 09:31 卖。
  - `the first rule that holds wins, in the order written`。
  - `no registered rules: the fallback, flagged` — 现价 ≤ 成本 −10% 的线 → `fallback: true`。
  - `in the opening auction only 开盘卖, 竞价卖 and 到点卖 09:30 are looked at` — 09:21 现价在跌到就卖的线下 → null。
  - `checkRules refuses an unknown kind, bad numbers, and a list without 跌到就卖 or 最多拿几天`。
  - `closeDecisions: a 收盘没板明天卖 holding not sealed at the close is owed; sealed is not; an expired sell is owed` — 收盘 700、涨停 743 → `{ why: "收盘没板" }`；收盘 743 → 没有；`expiredSells` 里的 → `{ why: "没卖掉" }`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the eight ways to sell, the fallback, and what the close leaves for tomorrow's open`

### Task 9: 带子 `quote-tape.mjs`

**Files:** Create `frontend/quote-tape.mjs`；Test `frontend/test/quote-tape.test.mjs`

**Interfaces — Produces:**
```js
export const TAPE_DAYS = 30;
export function createTape({ dir, fs = nodeFs }) → {
  dir,
  append(date, line),   // line: { v: 1, at, ms, symbols, text } 或失败的 { v: 1, at, ms, symbols, error }；不 fsync
  read(date),           // → { lines, damaged }；先找 YYYY-MM-DD.jsonl，没有找 .jsonl.gz
  close(date),          // 压成 .jsonl.gz、删原文件；已经压过什么都不做
  prune(today),         // 删 today 往前 30 个日历日以前的
}
```

- [ ] **Step 1: 写失败的测试：** `a day's lines come back in order and a half line is counted, not read`；`close gzips the day, it still reads, and closing twice is harmless`；`prune keeps 30 calendar days` — today 2026-12-21：留 `2026-11-21`，删 `2026-11-20`；`files are 0600 in a 0700 folder and nothing is written outside it`；`a date that is not a real YYYY-MM-DD is refused`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（`node:zlib` 的 `gzipSync`、`gunzipSync`；目录、文件的权限照 `workbench-store.mjs:10–11`）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the day's quote tape, gzipped after the close and kept 30 days`

### Task 10: 账户一：每一眼 `paper-account.mjs`

**Files:** Create `frontend/paper-account.mjs`；Test `frontend/test/paper-account.test.mjs`

**Interfaces — Consumes:** Task 2–8 全部。
**Produces:**
```js
export function createPaperAccount({
  store, now = () => new Date(),
  calendar = { isKnownTradingDate, tradingDaysBetween, previousTradingDates },
  pool = null,                                   // { facts(symbols) → Promise<Map<symbol, { brokenCount, inUpPool }>> }；第 18 条
  triggers = { symbols: () => [], intents: () => [] },   // 第二段的预案接这里：intents(ctx) → intent[]；第一段没有
  entryHolds = () => true,                       // 第二段：排板 09:19:45 时这一条的"还要满足""作废"；false 就撤
  stageNow = (date) => marketOn(store, date)?.stage ?? null,
  log = () => {},
}) → {
  start(),                                  // 读账本；空的就开户
  symbols(),                                // → [{ symbol, why: "order"|"holding"|"plan" }]
  rebuildDay(lines),                        // 今天带子的行：只重算当天的封板状态和每只最后处理到的报价时间，不撮合
  onLook(look),                             // look = { at: Date, fetched, ok, stale, books: Map<symbol, Book> }
  noteGap(fromIso, toIso),
  submitBuy(intent, look),                  // 第二段调。intent = { origin: "buy.<planId>.<entryId>", plan: {planId, version, entryId},
                                            //   symbol, name, method, fraction, modes, params } → { order } | { notPlaced }
                                            //   planId、entryId 只许 [a-z0-9-]（委托编号要能放进接口路径）
  registerSellRules(symbol, rules, from),   // checkRules 过了才记
  status(),                                 // → { readable, error, opened }
}
```
每一眼的顺序（设计 §7.5）：更新每只的当天状态（`nextDayState`；09:30 以后才第一次看到的那只先 `seedDayState`）→ 撮合场内的委托（连续竞价 `matchContinuous`；09:15–09:25 `trackOpenAuction`；09:25 以后第一眼 `settleOpenAuction`；09:30:00、13:00:00 `releaseHeld`；14:57 `freezeForClose`；15:00 以后第一眼 `settleCloseAuction` 然后过期）→ 持仓的卖法（`exitFor`，已有场内卖单的不看）→ `triggers.intents` 交给 `submitBuy` → 过闸、下单（`totalAssets`、`lockState` 算一次，买过 `checkBuy`、卖过 `checkSell`，价由 `buyOrder`、`sellOrder` 定）→ 撤到点的单（09:19:45 排板决定、09:30 竞价剩下的、`until`、所有者要撤的、停手）→ 这一眼的记录按顺序追加。`stale` 或没取到的一眼不触发、不撮合，到点的撤单等下一个好的一眼。

- [ ] **Step 1: 写失败的测试**（临时目录的 store；一眼用 `paper-books.mjs` 的 `look()`；卖法、委托直接用 `registerSellRules`、`submitBuy` 造）：
  - `the account opens itself once with 100,000`。
  - `one look goes match → sells → buys → cancels, and its records are appended in that order`。
  - `a stale look neither triggers nor matches; a cancel due in it waits for the next good look, which matches first`。
  - `the quotes come back: a queued buy fills on the volume traded in the gap, a 低吸 fills at its price if the day's low went below it (断档后补记), a sell that was due goes at the new look's prices`。
  - `排板 at 09:19:45: cancelled before 09:20 when the auction is not at the limit, the seal is under minSealWan, entryHolds says no, or the quote is too old (没看清竞价)`。
  - `first up at 09:22 the 排板 stays in and it is noted (没能在 09:20 前决定)`（Review Focus 4）。
  - `from 09:20 to 09:30 nothing is cancelled; a cancel asked then goes at 09:30:00, after the open's fills`。
  - `a held order recalled before 09:30:00 never goes out` — 第二段换版要用的机制（"设计里对不上的地方"第 2 条）。
  - `held orders go out once at 09:30:00, also after a restart at 09:27`（Review Focus 4）。
  - `the opening's leftovers: an unfilled 竞价买 is cancelled at 09:30; a 排板 carried on queues until its until`。
  - `from 14:57 no new orders; the close auction is settled at the first look after 15:00, then what is left expires (过期)`。
  - `stop: a new buy is not placed (gate 1) and the resting buys are cancelled`。
  - `submitBuy runs the gates and places the order its method says; a refusal is one notPlaced a day per gate, not one a look`（第二段的口子）。
  - `two fills of one order pay one 5-yuan minimum`。
  - `restart: the same look again records nothing, and the queue goes on from the recorded ahead and the cumulative volume`。
  - `an older quote of a stock is not processed again`（Review Focus 5）。
  - `a stock lagging a fresh batch by more than 60 s neither triggers nor matches`（Review Focus 2）。
  - `a damaged ledger line: no new orders and status says it cannot be read`。
  - `the quote's limits win over the computed ones, with one note a day; a held stock whose previous close is not its settle close gets one 除权 note`。
  - `the pool is asked at most once in 3 minutes, only with a queued limit order or a 炸板卖 holding; a pool that fails changes nothing`。
  - `an immediate sell that fires cancels a resting 涨到就卖 and goes instead`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。** 账本在内存里折一次，之后每条记录先 `checkAppend` 再 `store.appendLine`、再并进内存；一眼里没有 `await`（所有者的操作在两眼之间同步进来，不会交错）。炸板次数在后台取，不等它。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the account takes each look in order: match, sell, buy, cancel, record`

### Task 11: 账户二：结算、所有者、给页面的数

**Files:** Modify `frontend/paper-account.mjs`；Test `frontend/test/paper-account.test.mjs`

**Interfaces — Produces**（加到 `createPaperAccount` 的返回里）：
```js
settle(at)                                   // onLook 在 15:05 以后自己调；导出给测试
status()                                     // 多给 waitingClose：15:00 以后持仓的收盘价还没齐、还没结算（盯盘据此 15 秒一跳，到 15:30）
stop({ opId, why }), resume({ opId }), cancelOrder(orderId, { opId }), sellNow(symbol, { opId }),
resumeDrawdown({ opId }), reset({ opId, confirm }), saveSettings({ opId, values, why })
  // → { record, duplicate }；不行抛 Object.assign(new Error(原因), { httpStatus: 422, code: "PAPER_REFUSED" })；
  //   同一个 opId 内容不同抛 { httpStatus: 409, code: "OPERATION_CONFLICT" }
view()   // → PaperView：
// { simulated: true, today, asOf, readable, error, capitalCents, totalCents, cashCents, availableCents,
//   positionPct, todayPct, totalPct, closedCount, stopped, locks: { daily, drawdown }, settings,
//   positions: [{ symbol, name, qty, sellableQty, costCents, lastCents, pct, board: "封着"|"炸板"|"跌停"|null,
//                 boughtToday, rules: [{ kind, text }], fallback, from }],
//   orders: [{ id, at, side, symbol, name, qty, priceCents, how, by,
//              status: "压着"|"在竞价里"|"排队中"|"挂着"|"部分成交"|"已成交"|"已撤"|"过期"|"没下单", why, aheadShares, fills }],   // 只列今天的
//   notices: string[] }
```

- [ ] **Step 1: 写失败的测试：**
  - `at 15:05 the day is settled from the first look after 15:00: closes, equity, peak and the owed sells`。
  - `the owed sells go into the next day's 09:15 auction at the limit down`。
  - `a 一字 limit-down open: the opening sell queues on, expires at 15:00 and is owed again`（§12"开盘一字跌停卖不掉顺延"）。
  - `without the closes the settle tries again until 15:30, then settles with what it has and says so`。
  - `a missed settle is caught up at the next start for the latest trading day only`。
  - `the daily lock: at 97% of the last settle the day's new buys stop; the next day it is gone`。
  - `the drawdown lock holds until the owner resumes, and the peak starts again from there`。
  - `the same opId twice records once; another payload under it is a conflict`。
  - `sellNow: not today's shares; into the auction at the limit down before 09:25; held to 09:30:00 or 13:00:00; refused before 09:15, from 14:57 and on a stale quote`。
  - `cancelOrder: at once in continuous trading; from 09:20 to 09:30 and at lunch it waits; a held order is recalled at once`。
  - `reset needs confirm "重开", keeps the old ledger as paper-account-20261221-153000.jsonl and opens a new account`。
  - `saveSettings appends a line with who and why, and the next order uses it`。
  - `the view: simulated, capital, total, cash and available, T+1, the rules or the fallback, today's orders with their status, the closed count, the notices` — 停手、两个闸、账本读不出来、没登记卖法、除权各有一句；不到 30 笔时 `closedCount` 照给（页面写"才 N 笔，说明不了什么"）。
  - `the owner's trades.jsonl is never read or changed` — 数据目录里放一份 `trades.jsonl`，跑一整天（开户、成交、结算、重开），前后字节和修改时间一样。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现。**
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the close's settle, the owner's controls and what the page shows`

### Task 12: 盯盘 `quote-watcher.mjs`；看盘交出涨停池和炸板池

**Files:** Create `frontend/quote-watcher.mjs`；Modify `frontend/market-looks.mjs`、`frontend/cycle-service.mjs`；Test `frontend/test/quote-watcher.test.mjs`、`frontend/test/market-looks.test.mjs`、`frontend/test/cycle-service.test.mjs`

**Interfaces — Consumes:** `createPaperAccount`（`symbols`、`onLook`、`rebuildDay`、`noteGap`、`settle`）、`createTape`、`fetchQuoteText`、`parseTencentBooks`、`phaseAt`、`beijing`。
**Produces:**
```js
export const WATCH_MAX = 40;
export function cadenceAt(at)            // → null（这一刻不问）| { stepMs, staleMs: number|null, from: "HH:MM:SS" }
export function nextTickAt(at, stepMs)   // 落在从段首起的网格上；不在段里就到下一段的段首（交易日 09:10:00 那一跳建名单）
export function tapeListOf({ previousUp, cores, max = 40, reserve = 10 })   // → 代码，见"我替所有者定的"第 8 条
export function createQuoteWatcher({ account, fetchText, tape, now = () => new Date(), timers = globalThis,
  recordOnly = false, previousUp = (date) => [], cores = () => [], log = () => {} })
  → { start(), stop(), tick(), status(), addToTape(symbols) }
// status() = { state: "idle"|"watching"|"slow"|"down"|"no-calendar", since, stepMs, symbols, recordOnly, tapeSymbols, gaps: [{ from, to }], text }
```
`market-looks.mjs` 多一个选项 `seen = () => {}`：每次到点看盘（board）写完以后调 `seen(record, { members, brokenMembers })`，出错不影响看盘。`cycle-service.mjs` 的 `look()` 多回 `brokenMembers`：炸板池这一轮新鲜时是它的代码，否则 null。

- [ ] **Step 1: 写失败的测试**（定时器、时钟、`fetchText` 都是桩）：
  - `the cadence` — 09:15:00 `{ stepMs: 3000, staleMs: 20000 }`；09:24:59 3000；09:25:00 `{ 10000, null }`；09:30:00 `{ 1000, 10000 }`；09:31:00 `{ 3000, 10000 }`；11:30:00 null；13:00:00 3000；14:57:00 `{ 3000, 20000 }`；15:00:10、15:05:00 各一眼；15:06 null。
  - `the ticks fall on 09:19:45 and 09:30:00` — `nextTickAt(09:19:42, 3000)` 是 09:19:45；`nextTickAt(09:29:55, 10000)` 是 09:30:00；11:29:58 之后是 13:00:00；14:59:59 之后是 15:00:10，再之后 15:05:00；周五 15:05 之后是周一 09:10:00。
  - `a failed or slow reply backs off 3 → 6 → 15 s, 1 → 3 → 6 → 15 in the opening minute, and one success comes back` — 回得比 2 秒慢也退；`status().text` 是"盯盘变慢了"。
  - `three bad looks in a row: 盯盘断了，从 09:41:03 起`。
  - `a look is stale when its newest quote is over 10 s old (20 s in the auctions); 09:25–09:30 and after 15:00 are not judged`。
  - `at most 40 codes in one request: orders, then holdings, then the tape list`。
  - `nothing to watch: no request, yet the account still gets its ticks and its 15:05 settle`。
  - `while the account waits for the closes it looks every 15 s until 15:30, then stops` — `account.status().waitingClose` 为真时。
  - `a tick while a request is out is skipped`（Review Focus 5）。
  - `every look and every failure goes on the day's tape; after the 15:05 settle the day is gzipped and old tapes pruned`。
  - `a gap of over 60 s inside the session, or a start in it, is noted from–to`。
  - `the tape list: yesterday's limit-ups by streak then the cores, 30 before the open, filled to 40 at the key looks, nothing dropped`；`recordOnly off: no tape list`。
  - `a restart rebuilds the day's states and the tape list from today's tape`。
  - `the watcher wakes for Monday's auction on Sunday evening in New York` — `now` 是 `2026-12-20T20:14:59-05:00`，下一跳是北京 2026-12-21 09:15:00（Review Focus 3）。
  - `past the calendar it does not look and says why` — 日历外的交易日：不发请求，`state` "no-calendar"，`text` "交易日历缺失，盯盘停了"。
  - market-looks：`a key board look hands its limit-up and 炸板 members to seen`；`a seen that throws does not stop the look`。
  - cycle-service：`look() gives the 炸板 pool's codes when that pool is fresh, else null`。
- [ ] **Step 2:** 单跑三个文件，失败。
- [ ] **Step 3: 实现。** 定时器每次最多睡 60 秒再看钟（机器睡醒、时钟跳了都能接上）；一眼：问 `account.symbols()` 和带子名单 → 取原文 → 写带子 → `parseTencentBooks` → 判太旧 → `account.onLook`。上一个交易日的涨停股照 `market-looks.mjs:60` 从看盘记录读，不另问。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(paper): the quote watch: cadence, backoff, staleness, forty codes, the tape and its list`

### Task 13: 接到服务上

**Files:** Modify `frontend/server.mjs`、`frontend/README.md`；Test `frontend/test/paper-route.test.mjs`（新）

**Interfaces — Consumes:** Task 10–12。
**Produces:** `createWorkbenchServer` 多几个选项：`paper`、`quoteWatcher`、`paperWatch = false`、`tapeAdditions = null`、`tapeAdditionsEveryMs = 600_000`（Task 15 的副本用：每隔这么久调一次 `tapeAdditions()` 拿代码加进带子名单）。用到才建：`createPaperAccount({ store: workbenchStore(), now, pool: { facts: 经 strongestService().snapshot({ maxAgeMs: 180_000 }) 取 brokenCount 和在不在涨停池 } })`；`createQuoteWatcher({ account, fetchText: fetchQuoteText, tape: createTape({ dir: join(cacheStore().dir, "tape") }), now, recordOnly: process.env.LUNHUI_PAPER_TAPE === "on", previousUp, cores: 题材名单的核心 })`；`marketLooks` 传 `seen`（只在录带子开着时把代码交给 `addToTape`）。`paperWatch` 为真时 `listening` 起、`close` 停；`:1634` 线上入口加 `paperWatch: true`。

| 接口 | 带什么 | 做什么 |
|---|---|---|
| `GET /api/paper` | — | `{ ...account.view(), watch: watcher.status() }` |
| `POST /api/paper/stop` | `{ opId, why? }` | 停手 |
| `POST /api/paper/resume` | `{ opId }` | 恢复 |
| `POST /api/paper/orders/:id/cancel` | `{ opId }` | 撤单；`id` 要合 `^\d{4}-\d{2}-\d{2}:[a-z0-9.-]+:\d+$` |
| `POST /api/paper/positions/:symbol/sell` | `{ opId }` | 现在卖掉；`symbol` 要合 `^(sh60|sz00)\d{4}$` |
| `POST /api/paper/gates/drawdown/resume` | `{ opId }` | 回撤闸恢复 |
| `POST /api/paper/reset` | `{ opId, confirm }` | 重开 |
| `POST /api/paper/settings` | `{ opId, values, why }` | 改上限和闸的数 |

- [ ] **Step 1: 写失败的测试**（照 `test/holdings-route.test.mjs` 起服务的写法）：`GET /api/paper answers the view with the watch status`；`every paper write needs the token and the same origin`（每条写接口缺令牌、错源、`Sec-Fetch-Site: cross-site` 都是 403）；`a body with other keys is a 400, a refusal a 422 with its reason, an opId conflict a 409`；`reset needs confirm 重开`；`the watcher starts and stops with the server only with paperWatch`；`LUNHUI_PAPER_TAPE=on turns the tape list on, unset it is off`；`tapeAdditions adds codes to the tape list every tapeAdditionsEveryMs`；`the static allowlist is unchanged`；`trades.jsonl is the same bytes after every paper route`（临时数据目录、真的账户服务）。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**；README：一级栏表里"持仓"那行；"工作台不下单，只记成交"一节改成"模拟账户"（不连券商、不下真单；成交都是模拟的；手工记成交在"我自己的成交"）；数据目录表加 `paper-account.jsonl`、`paper-settings.jsonl`，缓存目录加 `tape/`；接口表加上面 8 条；环境变量 `LUNHUI_PAPER_TAPE`；文件表加新模块；"盯盘"一小节写节奏、40 只、退避、断了页面怎么说。
- [ ] **Step 4:** `npm test`、`npm run check` 全过。
- [ ] **Step 5: Commit** — `feat(paper): the paper account's routes and the watch on the server`

### Task 14: 回放脚本 `scripts/replay-tape.mjs`

**Files:** Create `frontend/scripts/replay-tape.mjs`；Test `frontend/test/replay-tape.test.mjs`

**Interfaces — Consumes:** `createTape` 或直接读文件、`parseTencentBooks`、`paper-book.mjs`、`paper-match.mjs`。
**Produces:**
```js
export function replayFirstTouch(lines, { qtyFor = (limitUp) => lotsDown(Math.floor(3_000_000 / limitUp)) } = {})
  // 每只：连续竞价里第一次"现价=涨停价或卖一=涨停价"的那一眼下一张打板单，用 matchContinuous 跑到 14:50 撤
  // → { touched, results: [{ symbol, name, firstTouchAt, stateAtTouch: "封住"|"触板", ahead, filledAt, qty, how, breaks: [时刻], why }] }
export function showRows(lines, symbol, from, to)   // → 每眼一行：报价时间、现价、成交量、买一到买三、卖一到卖三（照 parse-auction.mjs 的样子）
// 命令行：node scripts/replay-tape.mjs --tape <file.jsonl|.jsonl.gz> [--out <file.json>]
//         node scripts/replay-tape.mjs --tape <file> --show <symbol> [--from HH:MM:SS] [--to HH:MM:SS]
```

- [ ] **Step 1: 写失败的测试**（用 `paper-books.mjs` 的 `quoteLine()` 造一天的小带子）：`a stock sealed at first touch that never opens is not filled`；`a stock that touches, seals, then opens is filled at the limit when it opens`；`a stock that never touches is left out and touched counts the rest`；`the order is 3 tenths of 100,000 at the limit, in lots`；`--show prints the asked looks`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3: 实现**（命令行入口照 `server.mjs:1627` 的写法判断是不是直接跑的）。
- [ ] **Step 4:** 单跑全过；`npm test`、`npm run check`（加进 `check`）过。
- [ ] **Step 5: Commit** — `feat(paper): replay a tape: the next 打板 order at each stock's first touch`

### Task 15: 隔离副本录带子、回放验收（要所有者先答"要所有者定的"第 1 条）

按下面"带子回放的验收办法"做。写进 `docs/superpowers/plans/2026-12-18-trading-loop-stage1-acceptance.md`。

- [ ] **Commit** — `docs(paper): the tape acceptance`

### Task 16: 画布稿（停下给所有者看）

- [ ] **Step 1:** 读记忆 `workbench-design-canvas.md`；用 claude-artifacts 的 `list_files`、`read_file` 先读画布现状（所有者可能手改过），在 `Holdings` 旁边加一块（画板名建议 `HoldingsPaper`），内容用 Task 11 测试里那一天造的数（标明是造的）。
- [ ] **Step 2:** 画什么（只定放哪、说什么，排版画布上定），照设计 §7.10 持仓栏，去掉第三段的两块：
  - 顶上一直带"模拟账户"：本金、总资产、现金（括号里可用）、仓位、今天、累计（不到 30 笔写"才 N 笔，说明不了什么"）；下面一行"这是系统的模拟账户，成交是模拟的。"
  - 提示行：盯盘变慢了 / 盯盘断了，从几点几分起 / 这段时间没盯盘；日亏损闸锁了；回撤闸锁了 +"恢复"；停手开着；账本读不出来；交易日历缺失。
  - 手里的：每只数量、成本、现价、涨跌、封着/炸板/跌停、"今天买的，明天才能卖"；"怎么卖"一行和"来自哪份预案"（没登记的写走兜底）；每只一个"卖掉"（点两次）。
  - 今天的委托和成交：时刻、买卖、股票、数量 @价、状态（压着、在竞价里、排队中前面还有多少、挂着、部分成交、已成交和怎么成交的、已撤、过期、没下单和原因）；场内的每张一个"撤单"。
  - 右上"停手"（开着时是"恢复"）；不显眼的地方"重开账户"（点了要再确认一次）；"我自己的成交"入口，进去是原来整页。
  - 原来顶上的模式提示（`modeUI.holdingsNote()`，讲进化引擎预算的）画在"我自己的成交"里，不放在模拟账户页。
- [ ] **Step 3:** 停下，把画布地址给所有者看。他点头前不写 Task 17。

### Task 17: 持仓栏

**Files:** Modify `frontend/holdings-page.js`、`frontend/app.js`；Test `frontend/test/holdings-page.test.mjs`

**Interfaces — Consumes:** `GET /api/paper`、`POST /api/paper/*`（Task 13）。
**Produces:** `createHoldingsPage` 的 `render(sub)`、`setActive(active, sub)`：`sub` 为 `"mine"` 时是原来整页（照旧读 `/api/holdings`），否则是模拟账户（每 5 秒读 `/api/paper`，页面藏起来时停）；`app.js` 的 `pageHtml`、`activate` 给持仓栏传 `sub`，`holdingsNote()` 只在 `mine` 里显示。

- [ ] **Step 1: 写失败的测试**（照现有 `holdings-page.test.mjs` 的写法）：`the paper account is the default and says it is simulated`；`under 30 closed trades the cumulative says 才 N 笔，说明不了什么`；`available cash is in brackets after the cash`；`each notice from the view is a line at the top`；`today's orders show their status and why`；`stop, cancel and sell go out with the token and one opId, sell and reset ask twice`；`the old page is at #holdings/mine and every old test still passes there`。
- [ ] **Step 2:** 单跑，失败。
- [ ] **Step 3:** 照画布定稿实现。不加新的浏览器文件。
- [ ] **Step 4:** `npm test`、`npm run check` 全过；在隔离副本（"带子回放的验收办法"第 2 步那样起，不开录带子）里截持仓栏浅色、深色各一张，放进 `docs/superpowers/plans/2026-12-18-trading-loop-stage1-acceptance/`。
- [ ] **Step 5: Commit** — `feat(holdings): the paper account by default; my own trades one level down`

### Task 18: 收尾

- [ ] `npm --prefix frontend run check`、`npm --prefix frontend test` 全过，贴结果和测试数。
- [ ] 对一遍设计 §14 第一段的七条，每条写在哪个测试或验收文件里看得到。
- [ ] 停下汇报：分支、提交、测试数、验收结论、新增浏览器文件（应为"没有"）、新的写接口、录带子那天腾讯请求了多少次、有没有被拦过。不推送、不开 PR、不重启。合并和上线后要重启常驻服务（新接口），由所有者开口。

---

## 带子回放的验收办法（Task 15）

1. **挑日子。** 一个完整交易日。所有者答了"要所有者定的"第 1 条才跑。日历外（没做 Task 0 时 2027 年）不跑。
2. **起副本**（北京 09:10 以前，照记忆 `workbench-isolated-verify.md`）：会话 scratchpad 下建 `data/`、`cache/`；只读地拷 `~/.lunhui/workbench/themes.json` 和上一个交易日的 `looks-YYYY-MM-DD.jsonl` 进 `data/`。启动脚本按绝对路径 import 工作副本的 `createWorkbenchServer`，传 `store`、`cache`（都是 scratchpad 的 `createStore`）、`coreSectors` 桩、`readDailyBars` 桩、`paperWatch: true`、`tapeAdditions`（GET `http://127.0.0.1:4174/api/market/strongest`，只读，取当时涨停池的代码；常驻服务没开就回空）；不传 `keyLooks`、`autoReview`、`autoNews`、`autoNewWords`（副本不问涨停池、不问日线）。环境变量：`LUNHUI_WORKBENCH_DATA`、`LUNHUI_WORKBENCH_CACHE` 指 scratchpad，`LUNHUI_PAPER_TAPE=on`，`LUNHUI_LINES_MODEL=off`，`LUNHUI_NEW_WORDS=off`。端口用空闲的（4176 起）。按所有者的答复跑 `caffeinate`。
3. **当天不碰它。** 偶尔 GET 副本的 `/api/paper` 看 `watch`：在录、多少只、慢没慢、断没断。被拦了（连续失败停在 15 秒）照记，不手动重试、不换来源。
4. **15:05 以后**停副本；带子在 `cache/tape/YYYY-MM-DD.jsonl.gz`。
5. **先核开盘集合竞价的显示**（设计 §7.5 最后一段、§13）：`node scripts/replay-tape.mjs --tape … --show <代码> --from 09:14:50 --to 09:31:00`，挑 5 只（1–2 只一字开、1–2 只普通开、1 只开盘跌停或大跌）。回答：09:15–09:25 买一是不是等于卖一、两边的量是不是已匹配；价为 0.00 的买二、卖二是不是没匹配的量；现价、成交量在竞价时动不动；09:15:00 那一眼是不是全零；09:25–09:30 的五档是什么（竞价后剩下的挂单？）；开盘价、成交量哪一眼出现；竞价时报价时间多久一跳。**和 12-18 收盘竞价的读法不一样就停下汇报**，不往下做。
6. **回放**：`node scripts/replay-tape.mjs --tape … --out <scratchpad>/replay.json`。触过板的不到 20 只就再录一天。
7. **抽 10 只对分时**：秒封或一字 3 只、炸过板的 3 只、排到的 4 只。每只在浏览器里打开一个公开行情网页的当天分时（一只看一页，不写脚本去取），对：秒封的要么没成交、要么排队算得出是怎么排到的；炸过的成交了，成交时刻在炸板那一刻或之后；排到的时刻说得通。
8. **写验收文件** `docs/superpowers/plans/2026-12-18-trading-loop-stage1-acceptance.md`：哪天、录了几只、请求多少次、慢过几次、断过没有；第 5 步每个问题的答案；回放的汇总（触板几只、成交几只、各怎么成交的）；10 只的对照表（代码、首次触板、回放说的、分时上看到的、说不说得通）；结论。

## 已知的风险

- 腾讯报价 3 秒一次、开盘那一分钟每秒一次会不会被拦没验证过；副本和常驻服务在同一台机器上，被拦了行情栏的报价也会跟着拿不到一阵。
- 开盘集合竞价的显示没录过，`readAuction` 是照收盘竞价推的；Task 15 第 5 步核出来不一样，开盘那几个函数要返工。
- 交易日历只到 12-31；不做 Task 0，元旦后盯盘、结算都停，页面写"交易日历缺失"。
- 第一段线上没有持仓、没有委托，盯盘只在 15:05 结算那一跳干活；它真正跑起来要等第二段。
- 排队、两眼之间的事只能估：没有逐笔，3 秒一眼。
