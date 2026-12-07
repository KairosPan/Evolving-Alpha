# 模式栏：观察到的市场、周期理解 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 模式栏加"观察到的市场"和"周期理解"两块，盘中每分钟跟着变。

**Architecture:** 服务端新 `cycle-service.mjs` 从东方财富四个池（涨停池走现有 strongest 服务）、实时报价拼出当天观察，纯函数 `cycle-reading.mjs` 按《轮回》判出阶段；`GET /api/cycle` 一次给观察和判读。浏览器端 `cycle-view.js` 画两块，`mode-page.js` 在模式栏打开时读接口，并把判读和账本的模式对照。

**Tech Stack:** 原生 JS（ESM），Node 22.18+，`node:test`。

**Spec:** `docs/superpowers/specs/2026-12-07-mode-observed-and-cycle-design.md`

## Global Constraints

- 大白话、涨红跌绿（`.up` 红、`.down` 绿）；没有数据就直说没有，不拿别的数顶替。
- 只读引擎账本；不改引擎；工作台运行时不读引擎规则。
- GET 不得创建数据目录；不走腾讯日线（`fetchDailyBars`）。
- 不改 `frontend/README.md`。
- 借引擎的线：跌停 20、炸板率 0.4、涨停 60、涨停 100、高潮板高 6；书里的线：发酵/分歧 4 板、退潮结束 4 板以下（P0034）、梯队 5 板（P0237）。

## Review Focus

1. 行情源还没翻到新的一天（池子 `qdate` 早于要的日期）→ 该项"今天还没有数"，不显示昨天的数当今天。
2. 某个池这次失败、同一天上次取到过 → 继续显示并注明"这次没取到，下面是 HH:MM 的"；从没取到 → "没取到"。
3. 回取过去某天得到空池，或和今天同一批股票同样连板数 → 当没取到，不进历史，下一轮再取。
4. 前 4 天板高没取齐，但已取到的某天比今天高 → 仍可判"高标回落"；取齐前不能判"没回落"。
5. 报价是 stale/missing → 指数显示"—"，成交额不算。

---

### Task 1: 三个池的读取（`limit-up-provider.mjs`）

**Files:** Modify `frontend/limit-up-provider.mjs`; Test `frontend/test/cycle-pools.test.mjs`

**Produces:**
- `parseCountPool(payload) -> { total: number, quoteDate: string|null }`（跌停池、炸板池共用；`data: null` → total 0）
- `parseYesterdayPool(payload) -> { total, quoteDate, stocks: [{ symbol, changePercent: number|null, streak: number }] }`（`zdp` 今天涨跌、`ylbc` 昨天连板数，只留 SYMBOL_RE 能报价的）
- `fetchMarketPool(kind: "down"|"broken"|"yesterday", dateYmd, { fetchImpl, timeoutMs }) -> parsed`；URL 分别 `getTopicDTPool`（sort `fund:asc`）、`getTopicZBPool`（`fbt:asc`）、`getYesterdayZTPool`（`zs:desc`），其他参数同涨停池。

- [ ] 测试：两种解析的字段、`data:null`、格式错抛 `PROVIDER_FORMAT`；fetch 用桩核对 URL 路径和 `date` 参数、坏日期抛 RangeError。
- [ ] 跑测试看它红 → 实现 → 跑绿。

### Task 2: 周期判读纯函数（`cycle-reading.mjs`）

**Files:** Create `frontend/cycle-reading.mjs`; Test `frontend/test/cycle-reading.test.mjs`

**Produces:** `CYCLE_LINES`（上面那几个数）、`readCycle(obs) -> { stage: string|null, effect: "赚钱"|"亏钱"|null, signals: [{ id, text, met: boolean|null, ref, borrowed }], notes: string[], missing: string[] }`。
`obs` 为 Task 3 的观察（`limitUp.count/maxHeight`、`limitDown.count`、`broken.rate`、`yesterday.avg`、`history[]`，缺的为 null）。判法照设计文档两步表；亏钱只要一条成立即成立，三条都不成立但有缺 → effect null；回落：已取到的过去某天板高 > 今天 → true；4 天齐且都不高于今天 → false；否则 null。stage 为 null 时 `missing` 写缺哪项。退潮加 notes "板高降到 4 板以下才算退潮结束"（P0034），发酵加"5 板以上成梯队"（P0237）。

- [ ] 测试：八格各一例（退潮/分歧/混沌×2/修复/高潮/发酵/启动）；缺跌停但炸板率 45% → 亏钱；三条都缺 → 看不出；历史缺 1 天但另一天更高 → 回落；历史缺 1 天且都不高 → 看不出；`CYCLE_LINES` 与 `(await loadEngine()).STATE_RULES_V1` 的 retreat.limitDownMin、retreat.brokenRateMin、ignition.limitUpMin、climax.limitUpMin、climax.heightMin 相等。
- [ ] 红 → 实现 → 绿。

### Task 3: 取数服务和接口（`cycle-service.mjs`、`server.mjs`、`market-calendar.mjs`）

**Files:** Create `frontend/cycle-service.mjs`; Modify `frontend/market-calendar.mjs`（导出 `previousTradingDates(date, n) -> string[]`，从近到远，出日历返回已有的）、`frontend/server.mjs`（`cycle` 依赖注入，`GET /api/cycle`）、`frontend/package.json`（check 列表）; Test `frontend/test/cycle-service.test.mjs`、`frontend/test/cycle-route.test.mjs`

**Consumes:** Task 1、2；`strongest.snapshot()`；`market.quotes(symbols)`；`fetchLimitUpPool`。

**Produces:** `createCycleService({ strongest, market, fetchPoolImpl = fetchMarketPool, fetchUpPoolImpl = fetchLimitUpPool, getMarketSessionImpl, now, openTtlMs = 60000, closedTtlMs = 300000 })` → `{ snapshot() }`，永不抛：
`{ date, phase: "pre"|"mid"|"post"|"unknown", servedAt, limitUp: {count, maxHeight, ladder:[{height,count}], top:[{industry,count,leader,leaderStreak}]}|null, limitDown:{count}|null, broken:{count, rate}|null, yesterday:{count, avg, red, ladder:{count, avg, red}}|null, indices:[{symbol,name,changePercent}], turnover:number|null, history:[{date, limitUp, maxHeight}|{date, missing:true}], notes: string[], reading }`。
三个池各自缓存上次同日成功的值与时间；失败时用上次同日值并加 note。过去 4 天每天成功一次就记住，未取到的每个窗口最多各试一次。

- [ ] 服务测试（桩）：开盘 60 秒内只请求一次；跌停池失败 → 用上次值并有 note；`qdate` 早于今天 → limitDown null、note"今天还没有数"；历史池为空或与今天同批 → missing；报价 stale → 指数 changePercent null、turnover null。
- [ ] 路由测试：`GET /api/cycle` 200 且不建数据目录（`LUNHUI_WORKBENCH_DATA` 指向不存在路径时目录仍不存在），POST 405。
- [ ] 红 → 实现 → 绿。

### Task 4: 模式栏两块（`cycle-view.js`、`mode-page.js`、`workbench.css`）

**Files:** Create `frontend/cycle-view.js`; Modify `frontend/mode-page.js`、`frontend/server.mjs`（静态白名单加 `cycle-view.js`）、`frontend/workbench.css`、`frontend/package.json`; Test `frontend/test/cycle-view.test.mjs`、`frontend/test/mode-page.test.mjs`

**Produces:** `observedHtml(cycle, { failed })`、`cycleHtml(cycle, modeView)`；`modePageHtml(view, { …, cycle, cycleFailed })`；`createModeUI` 在 `setActive(true)` 时读 `/api/cycle`，盘中 30 秒、否则 300 秒。

- [ ] 测试：时点标签（盘中 HH:MM / 收盘 / 上一交易日 MM-DD）；涨跌着色；缺项写"没取到"；结论句"按书看，像「退潮」"；借的线标"线借引擎"；对照：ledger 一致/不一致、drill"造的，不拿来比"、无账本"没有引擎的判断可比"、"分歧"引擎没有对应模式；没有预案时两块在空页之前、有预案时在 hero 与 wb-two 之间。
- [ ] 红 → 实现 → 绿。

### Task 5: 全量检查、浏览器验证、提交

- [ ] `cd frontend && npm run check && npm test` 全绿。
- [ ] scratchpad 隔离副本（自己的 store/cache、coreSectors 桩、`readDailyBars` 抛错、`evolution: null`、空闲端口）起来，看模式栏两种状态（无账本、合成演练），截图。
- [ ] `git add` spec、plan、改动；提交到本分支。
