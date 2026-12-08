# 模式改由市场判定、高低切、请求量 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (this session implements it). Steps use checkbox (`- [ ]`) syntax.

**Goal:** 先把东方财富的请求量降下来并上线；再让模式由市场判定（手动只剩"放弃计划"），并加上高低切。

**Architecture:** 一个进程内共用的东方财富冷却闸（`eastmoney-gate.mjs`）包住所有池子请求。模式服务加一个"跟随"：服务器每 3 分钟把周期判读交给它，它按规则决定切不切，并记进 `corrections.jsonl`（`by: "market"`）。周期服务多算一份高低切要的数，周期判读多给一条高低切。

**Tech Stack:** 原生 JS（ESM），Node 22.18+，`node:test`。

**Spec:** `docs/superpowers/specs/2026-12-08-mode-by-market-and-high-low-design.md`

## Global Constraints

- 只读引擎账本，不改引擎；市场判定只记在工作台的 `corrections.jsonl`。
- GET 不得创建数据目录；跟随器写文件只在定时器里。
- 不走腾讯日线；测试和验证副本里东方财富一律用桩，不手动连着 curl。
- 大白话、涨红跌绿、没数据直说没有；不给买卖建议。
- 不改 `frontend/README.md`。
- 数值：池子盘中 180 秒一轮、盘外 300 秒；冷却 600 秒；过去几天重试间隔 600 秒；跟随 180 秒一看，10:00 前不切，连着两次才切，切后停 1800 秒；高位 = 前一交易日连板 ≥ 3；低位扎堆 = 一个行业首板 ≥ 3。

## Review Focus

1. 冷却期间页面每 30 秒还在读：不能发出任何东方财富请求，页面写明几点再试。
2. 服务在 9:15–9:30 重启：三个新池子不去问，写"9:30 开盘后才有今天的数"。
3. 放弃计划之后到收盘：跟随器不再切换，即使判读变了。
4. 没有账本时：跟随器不写文件，模式只在内存里，重启后从下一次判读重来。
5. 旧的手动 `switch`/`restore` 记录：照常读、照常对账，显示成"你切到…"。

---

## 第一部分：请求量（先上线）

### Task 1: 东方财富共用冷却闸

**Files:** Create `frontend/eastmoney-gate.mjs`; Test `frontend/test/eastmoney-gate.test.mjs`; Modify `frontend/package.json`（check 列表）

**Produces:** `createPoolGate({ now = () => new Date(), coolMs = 600_000 } = {}) -> { run(task: () => Promise<T>): Promise<T>, coolingUntil(): Date | null }`。冷却中 `run` 立即以 `Object.assign(new Error("东方财富没回应，先停一会儿。"), { code: "POOL_COOLING" })` 拒绝、不调用 `task`；`task` 失败就把冷却设到 `now + coolMs` 并原样抛出；成功不改冷却。

- [ ] 测试 `the gate refuses without asking while cooling, and opens again after ten minutes`：第一次 task 抛错 → 之后 599 秒内 `run` 拒绝（`code === "POOL_COOLING"`）且 task 调用次数不变；600 秒后再调用。`coolingUntil()` 冷却中是那个时刻，过后是 `null`。
- [ ] 测试 `a task that succeeds leaves the gate open`。
- [ ] 红 → 实现 → 绿。

### Task 2: 所有池子请求走同一个闸，周期服务降频

**Files:** Modify `frontend/server.mjs`、`frontend/cycle-service.mjs`; Test `frontend/test/cycle-service.test.mjs`、`frontend/test/cycle-route.test.mjs`

**Consumes:** Task 1。

**Produces:**
- `createWorkbenchServer({ …, poolFetchers })`：`poolFetchers = { up: fetchLimitUpPool, market: fetchMarketPool }`（测试可换）。服务器建一个闸，把 `(ymd) => gate.run(() => up(ymd))` 交给 strongest、daily review、cycle 的 `fetchUpPoolImpl`，把 `(kind, ymd) => gate.run(() => market(kind, ymd))` 交给 cycle 的 `fetchPoolImpl`，并把 `gate` 交给 cycle。
- `createCycleService({ …, gate = null, openTtlMs = 180_000, closedTtlMs = 300_000, pastRetryMs = 600_000 })`。`gate?.coolingUntil()` 不为空时，notes 加"东方财富没回应，HH:MM 后再试。"。过去某天取失败后，`pastRetryMs` 内不再试那一天。

- [ ] 周期服务测试：盘中 179 秒内三个池子只问一次，181 秒后再问；某个过去的日子取失败，下一个窗口不重试，600 秒后才重试；给一个冷却中的 `gate`，notes 里有"东方财富没回应，10:40 后再试。"。
- [ ] 路由测试 `one failing pool request cools every Eastmoney pool`：`poolFetchers.up` 抛错；先 GET `/api/market/strongest`，再 GET `/api/cycle`；`poolFetchers.market` 一次没被调用，`/api/cycle` 的 notes 里有"东方财富没回应"。
- [ ] 红 → 实现 → 绿。

### Task 3: 上线第一部分

- [ ] `cd frontend && npm run check && npm test` 全绿。
- [ ] 提交；主检出快进合并（主目录里所有者的未提交文件不动）；主目录再跑一遍测试。
- [ ] 不在 15:00–15:15 时，`launchctl kickstart -k gui/$(id -u)/com.lunhui.workbench`；确认 4174 只有一个进程、`/api/cycle`、`/api/mode`、`/api/review` 都 200；不手动去问东方财富。

## 第二部分：模式由市场判定、高低切（设计已批准；合并上线等所有者开口）

### Task 4: 数据日和高低切要的数（`cycle-service.mjs`、`limit-up-provider.mjs`）

**Produces:**
- `parseCountPool` 改为 `{ total, quoteDate, symbols: string[] }`（只收能报价的代码）。
- 数据日 D：盘前（phase `pre`）和 9:15–9:30（`session.status` 为 `auction`，或 `preopen` 且 `expectedQuoteDate === date`）用 `previousTradingDates(date, 1)[0]`，否则 `expectedQuoteDate`。snapshot 加 `basis: "live" | "close"` 和 `waitingOpen: boolean`（9:15–9:30 为 true）。
- D 不是今天时，涨停池用 `fetchUpPoolImpl(D)` 自己取（结果按日期留在内存），不走 strongest。9:15–9:30 不问三个新池子，只用内存里同一 D 的值，没有就为 `null` 并加 note"9:30 开盘后才有今天的数。"。
- 前一交易日（D−1）的涨停池整份留在内存。
- snapshot 加 `highLow: { high: [{ symbol, name, streak, industry, change: number|null, sealed: boolean, limitDown: boolean }] | null, firstBoards: [{ industry, count, isNew: boolean }] | null }`：high 来自 D−1 涨停池 `streak >= 3`，change 来自 D 的昨日涨停池，sealed 看 D 的涨停池，limitDown 看 D 的跌停池 symbols；firstBoards 是 D 涨停池 `streak === 1` 按行业计数、降序，`isNew` = D−1 涨停池里没有这个行业。

- [ ] 测试：9:21 的 snapshot `date` 是上一交易日、`waitingOpen` 为 true、三个新池子桩没被调用、notes 有"9:30 开盘后才有今天的数"；9:21 而内存里有 9:10 为同一天取到的跌停数，就用它；highLow 的四个字段对一个造好的前后两天样本算对；D−1 没有 3 板以上 → `high` 为 `[]`。

### Task 5: 高低切判读（`cycle-reading.mjs`）

**Produces:** `readHighLow(highLow) -> { status: "switching" | "none" | "unknown", text: string, where: [{ industry, count, isNew }], within: string[], refs: string[] }`，并作为 `readCycle(obs).highLow` 返回；`HIGH_LOW_LINES = { highStreak: 3, cluster: 3 }`。

规则照设计"高低切"一节：高位在亏 = 平均不红或有跌停；低位扎堆 = 行业首板 ≥ 3；两者都成立 → `switching`，`where` 是扎堆行业（新的在前），`within` 是高位股所在且扎堆的行业；高位没亏或低位没扎堆 → `none`；`high` 为 `[]` → `unknown`，text"昨天没有 3 板以上的，看不了高低切"；缺数 → `unknown`，说缺哪项。

- [ ] 测试：四种情况各一例；`within` 只在同行业时出现；refs 分别为 `["P0662","P0297"]`、加 `"P0349"`。

### Task 6: 高低切和竞价段的显示（`cycle-view.js`）

- [ ] 测试：观察里"高低切"一行（例："高位（昨天 3 板以上 4 只）今天平均 −4.2%，1 只还封着，2 只跌停；低位首板扎堆：通信 5 家（新）、电网设备 3 家"）；周期理解里一条，带段落号；"按行业分，跨行业的概念认不出"；`waitingOpen` 时时点写"上一交易日 MM-DD 收盘"并有"9:30 开盘后才有今天的数"。

### Task 7: 模式跟随市场（`mode-service.mjs`）

**Produces:**
- `STAGE_TO_MODE = { 混沌: "CHAOS", 启动: "IGNITION", 发酵: "EXPANSION", 高潮: "CLIMAX", 退潮: "RETREAT", 修复: "REPAIR", 分歧: "UNKNOWN" }`。
- `follow({ stage, because, at: Date }) -> Promise<{ switched: boolean, to: string|null }>`：只在 `phase === "mid"`、北京时间 ≥ 10:00、连续竞价时段、未放弃时起作用；同一映射结果连着两次（两次调用）且不同于当前，且距上次切换 ≥ 1800 秒，才切。有账本：记 `{ id, opId, date, at, action: "switch", by: "market", from, to, stage, because, base, frozenOn, versionId }`（演练记在内存）。没账本：只更新内存里的 `market` 状态。
- `checkInput` 只收 `{ opId, action: "abandon" }`；`switch`、`restore` 抛 `INVALID_CORRECTION`。
- view 加 `market: { mode, stage, because, since: string|null } | null`；`plan.status` 取值 `preview | on-plan | market | corrected | abandoned`（`corrected` 只给旧的手动记录用）；每条 correction 带 `by`（旧记录为 `"owner"`）。

- [ ] 测试：9:50 两次"退潮"不切；10:03、10:06 两次"退潮"切到 RETREAT 并记一行 `by: "market"`；10:20 两次"修复"不切（未满 30 分钟）；10:40、10:43 再两次才切；"看不出"（stage null）不计数也不打断计数；放弃后不切；没账本时不写文件但 `market.mode` 变；POST switch/restore 被拒；旧的手动 switch 记录照常读出、`by` 为 `"owner"`。

### Task 8: 服务器跟随循环（`server.mjs`）

- [ ] `createWorkbenchServer({ followMarket = false })`：打开时 listening 后每 180 秒：连续竞价时段内调 `cycleService().snapshot()`，把 `reading.stage`、`reading.because` 交给 `modeService().follow`；close 时停。常驻启动（文件末尾）加 `followMarket: true`。
- [ ] 测试：注入的 cycle 和 mode 桩，`followMarket: true` 时 listening 后调一次 follow；默认不调。

### Task 9: 模式栏、顶栏、演练横条（`mode-page.js`、`workbench.css`）

- [ ] 测试：七格没有 `<button`、没有 `data-plan="pick"`；当前格和盘前格的样式类；"分歧"时大字写"分歧"、"未知"格有"分歧时用这一行"；"放弃计划"点一次变成"确认放弃？今天不能撤回"和"取消"，再点才 POST `{ action: "abandon" }`；没有"回到盘前预案"、没有"结束预演"；顶栏胶囊打开只有说明和放弃；没账本时有大字（市场判定）、无预算、无放弃按钮；演练横条新文字；"今天的变化"一行。

### Task 10: 行情栏提醒、进化栏文字（`market-page.js`、`mode-service.mjs` 的 `driftAlert`、`evolution-service.mjs`）

- [ ] 测试：提醒在 `on-plan` 和 `market` 都出现、放弃后不出现，文字"模式由市场判定，现在是 Y"，按钮"放弃计划"（`data-plan="chip"`）；对账文字"照盘中纠错（10:12 市场判定退潮，13:40 你放弃了计划）"，旧手动记录写"你切到…"。

### Task 11: 收尾

- [ ] 全量 check 和测试；隔离副本（东方财富桩、日线桩、`evolution: null` 和演练两种）截图；提交；合并、重启等所有者开口。
