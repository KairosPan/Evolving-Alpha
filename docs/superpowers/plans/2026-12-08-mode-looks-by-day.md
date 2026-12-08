# 看盘记录：模式和判断按交易日存、到点看盘、手动刷新 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每一次看盘（到点的、补看的、手动的）按交易日写进文件；没有账本时模式从这些记录推出来；工作台只在 9:25、10:00、11:30、14:30、15:00 自己看盘，其余时间所有者点"刷新"；模式栏能按日期翻。

**Architecture:** 三个新的服务端模块：`look-log.mjs` 管按天的文件和从文件推出来的东西（收盘模式、开盘沿用、清单），`look-schedule.mjs` 是纯函数（现在该看哪一次），`market-looks.mjs` 负责看盘（竞价用报价、盘面用周期服务）、定时器和手动刷新。`cycle-service.mjs` 加一个"现在就取、说清看没看全"的 `look()`；`mode-service.mjs` 拿掉 `follow`，加 `judge(record)`；`server.mjs` 用定时器换掉 3 分钟的跟随，加三个接口；模式栏改读某一天的看盘记录，不再轮询 `/api/cycle`。

**Tech Stack:** 原生 JS（ESM），Node ≥ 22.18，`node:test`，不加依赖。浏览器文件是白名单里的普通 ES 模块。

**Spec:** `docs/superpowers/specs/2026-12-08-mode-looks-by-day-design.md`

**工作副本：** 用 superpowers:using-git-worktrees 从 `main`（`b5da29d`）开 `.claude/worktrees/mode-looks`，分支 `claude/mode-looks-by-day`。主目录现在在另一个会话的分支上、有它没提交的改动，**一律不碰主目录**。设计和计划两份文档从主目录挪进工作副本，随 Task 1 一起提交。所有命令在工作副本的 `frontend/` 下跑。

## Global Constraints

- 时间一律按北京时间，经 `market-calendar.mjs`（`getMarketSession`、`getWorkbenchPhase`、`previousTradingDates`）；不用本机时区。测试里的时刻都写成 `+08:00`。
- 到点看盘：`09:25`（9:25:30 看，竞价，不切模式）、`10:00`（10:00:00）、`11:30`（11:30:30）、`14:30`（14:30:00）、`15:00`（15:05:00，当天最后的模式）。
- 只有**看全**的到点盘面看盘（10:00、11:30、14:30、15:00）能改市场的模式；手动的、没看全的、竞价的都不改。
- 看全 = 用到的每一项都是这次看盘开始前 60 秒（`freshMs = 60_000`）以内取到的。没看全的到点看盘每 10 分钟（`retryMs = 600_000`）再看一次；15:00 那次的重试到 17:05:00 为止；15:00 那次的补看（一次都没看过，或者上次是在服务重启/电脑醒来之前）一直可以到下一交易日 09:15。
- 手动刷新：只在交易日 9:15–15:00；60 秒内看过就给那一次；服务最多等 20 秒（`waitMs = 20_000`），页面的写请求超时放宽到 25 秒。
- 文件：工作台数据目录里的 `looks-YYYY-MM-DD.jsonl`，只追加不改写；读不出的行跳过并计数。
- 不加新的浏览器文件（常驻服务的静态白名单在内存里，新文件要重启才发得出去）。
- 不改：行情栏、"今天最强的"的取数窗口、自动复盘、`cycle-reading.mjs` 的规则、东方财富闸本身、对账算法。
- 东方财富请求一律走现有的闸；闸的任何拒绝（冷却中，或新闸的"这一分钟问够了"）都当作"这一项这次没取到"。
- 页面文字是大白话，所有来自数据的文字过 `esc`。
- 每个新 `.mjs` 加进 `package.json` 的 `check`；测试 `npm test`，检查 `npm run check`。
- 不推送、不合进 main、不重启常驻服务；这些等所有者开口。

## Review Focus

1. **服务盘中重启**（12-08 12:16 那种）：当天的模式和已看全的到点看盘都从文件读回来，页面不会回到"还没判定"，也不会把看全的那次再看一遍。→ Task 5、Task 6 各一个"新开一个服务读同一份文件"的测试。
2. **东方财富在到点时不回应，内存里还有上一次的池子**：这一次必须算没看全、不切模式、10 分钟后补。→ Task 3、Task 5 的测试。
3. **电脑睡过了几个时间点、跨周末**：醒来只补最近那一次盘面；周五 15:00 那次能补到周一 9:15；周末不会每 10 分钟去问。→ Task 2 的测试。
4. **连点刷新**：一分钟内只看一次，同时点的共用一次。→ Task 5 的测试。
5. **前一天一次也没判出来**：第二天开盘沿用更早那天判出的模式，写明是哪天几点。→ Task 1 的测试。

## 数据形状（各任务共用）

```js
// 一行看盘记录（LookRecord）
{ v: 1, id: "uuid", date: "YYYY-MM-DD" /* 数据日 */, at: "ISO" /* 开始看的时刻 */,
  kind: "auction" | "board", trigger: "key" | "manual",
  keyTime: "09:25" | "10:00" | "11:30" | "14:30" | "15:00" | null, attempt: 1,
  complete: true | false, missing: ["跌停池", ...], notes: ["...", ...],
  auction: AuctionFigures | null,      // kind auction
  snapshot: CycleSnapshot | null,      // kind board：cycle 快照整份（含 reading）
  judged: { stage, mode, because } | null,  // 只在 complete 且 reading.stage 非空时有
  members: [{ symbol, name, streak, industry }] | null }  // 只在 keyTime "15:00" 的记录里

// 判定（Judgment）
{ mode, stage, because, at, keyTime, date }

// 清单里的一行（Item）：同一个到点的多次补看折成一行，手动的每次一行
{ id, keyTime, trigger, kind, at /* 第一次 */, doneAt /* 看全那次，否则最后一次 */, attempts,
  complete, missing, stage, because, mode, changed /* 只对到点盘面：模式和它之前在用的不同 */, auction }

// 某一天（DayView）
{ date, isToday, market: (Judgment & { carried }) | null, opening: Judgment | null,
  items: Item[], board: LookRecord | null /* 最近一次盘面 */, auction: LookRecord | null,
  previous: LookRecord | null /* 今天还没有盘面时：开盘沿用那天最后一次盘面 */,
  refresh: { can, why, running, lastAt }, damaged }
```

---

### Task 1: 看盘记录的文件（`workbench-store` 的 `names`、`look-log.mjs`）

**Files:**
- Modify: `frontend/workbench-store.mjs`（加 `names`）
- Create: `frontend/look-log.mjs`
- Test: `frontend/test/look-log.test.mjs`，`frontend/test/workbench-store.test.mjs`（加一条）
- Modify: `frontend/package.json`（`check` 加 `look-log.mjs`）
- 挪入并提交：`docs/superpowers/specs/2026-12-08-mode-looks-by-day-design.md`、`docs/superpowers/plans/2026-12-08-mode-looks-by-day.md`

**Interfaces — Produces:**
- `store.names(prefix: string): string[]`：目录里符合存储文件名规则、以 `prefix` 开头的文件名，升序；目录不存在给 `[]`，不建目录。
- `KEY_BOARD = ["10:00", "11:30", "14:30", "15:00"]`
- `lookFile(date) -> "looks-YYYY-MM-DD.jsonl"`
- `appendLook(store, record): void`：`v !== 1`、日期不是真日子、`kind`/`trigger` 不在允许值里 → `RangeError`。
- `readLooks(store, date) -> { records: LookRecord[], damaged: number }`：只收 `v` 为 1、`date` 相同、`kind`/`trigger` 合法、`id`/`at` 是字符串的行，其余计入 `damaged`；保持文件顺序。
- `lookDates(store, limit = 20) -> string[]`：有记录的日子，新的在前。
- `closingOf(records) -> Judgment | null`：文件顺序里最后一条"盘面、到点、`keyTime` 在 `KEY_BOARD`、`complete`、`judged` 非空"的记录。
- `openingOf(store, date, { maxDays = 20 } = {}) -> Judgment | null`：按 `previousTradingDates(date, maxDays)` 由近到远，第一个 `closingOf` 非空的那天的判定。
- `marketOn(store, date) -> (Judgment & { carried: boolean }) | null`：当天 `closingOf` 非空就是它（`carried: false`），否则 `openingOf`（`carried: true`）。
- `foldLooks(records, opening) -> Item[]`：见上面"数据形状"；按第一次的 `at` 排序；`changed` 从 `opening?.mode` 起，依次和每个看全的到点盘面比。

- [ ] **Step 1: 建工作副本，挪入两份文档**（superpowers:using-git-worktrees；确认 `npm test` 在新副本里全绿后再往下）

- [ ] **Step 2: 写失败的测试**（`look-log.test.mjs`，用临时目录的真 `createStore`；`rec(over)` 造一条合法记录）

```js
test("a day's looks go to its own file and read back in order; a damaged line is counted", ...)
// appendLook 两条 2026-12-07、一条 2026-12-08 → readLooks(store, "2026-12-07").records.map(r => r.id) 是前两条；
// 文件里手写一行 "{oops" 和一行 v:2 → damaged === 2；appendLook(store, { ...rec(), v: 2 }) 抛 RangeError
test("the days with looks, newest first, at most 20; reading creates nothing", ...)
// 空目录 lookDates → [] 且目录不存在；写 22 天 → 长度 20、第一个是最新那天
test("the closing mode is the last complete key board look that judged a stage", ...)
// 10:00 看全退潮、13:12 手动修复、14:30 没看全修复、09:25 竞价 → closingOf 是 10:00 那条（mode RETREAT, keyTime "10:00"）
test("a day without a judged look carries the mode from an earlier day, labeled with that day", ...)
// 12-03 15:00 判修复；12-04 只有没看全的；12-07 无文件 → openingOf(store,"2026-12-08") 是 { mode:"REPAIR", date:"2026-12-03", keyTime:"15:00" }；
// 20 个交易日内都没有 → null
test("the market's mode on a day: today's last judged key look, else the carried opening", ...)
test("attempts of one key time fold into one row; manual looks are each a row; changed marks a new mode", ...)
// 11:30 两次（第一次 complete:false，第二次 11:40 看全）→ 一行 { attempts:2, at:11:30, doneAt:11:40, complete:true }；
// opening 修复、10:00 修复、11:30 退潮 → changed [false, true]；手动那行 changed:false
```

`workbench-store.test.mjs` 加：`test("names lists the files with a prefix, sorted, and never creates the directory", ...)`

- [ ] **Step 3: 跑测试确认失败**：`npm test -- --test-name-pattern="looks|names"` → FAIL（模块不存在）
- [ ] **Step 4: 实现** `workbench-store.mjs` 的 `names`（`readdirSync` + 名字规则 + ENOENT 给 `[]`）和 `look-log.mjs`。
- [ ] **Step 5: 跑测试确认通过**：同上 → PASS；`npm run check` → 无输出
- [ ] **Step 6: 提交**：`git add -A docs frontend/look-log.mjs frontend/workbench-store.mjs frontend/test/look-log.test.mjs frontend/test/workbench-store.test.mjs frontend/package.json && git commit -m "feat(looks): the look log, one file per trading day"`

---

### Task 2: 什么时候该看（`look-schedule.mjs`）

**Files:** Create `frontend/look-schedule.mjs`；Test `frontend/test/look-schedule.test.mjs`；Modify `frontend/package.json`

**Interfaces — Produces:**
- `KEY_LOOKS`（冻结）：

| keyTime | fireAt | kind | until |
|---|---|---|---|
| `09:25` | `09:25:30` | auction | `15:00:00` |
| `10:00` | `10:00:00` | board | `11:30:30` |
| `11:30` | `11:30:30` | board | `14:30:00` |
| `14:30` | `14:30:00` | board | `15:05:00` |
| `15:00` | `15:05:00` | board | `17:05:00`（重试截止；补看到下一交易日 `09:15:00`） |

- `RETRY_MS = 600_000`
- `dueLooks({ at: Date, records: (date) => LookRecord[], resumedAt: Date, retryMs = RETRY_MS }) -> Array<{ date, keyTime, kind, attempt }>`：最多一次竞价、一次盘面，竞价在前。

规则：
- 竞价：交易日 D、北京时间在 [09:25:30, 15:00:00)、D 没有看全的 `09:25`，并且（一次没看过｜上一次 ≤ at − retryMs｜上一次 < resumedAt）。
- 盘面：只看"当前窗口"那一个——当天 10:00/11:30/14:30 各自的 [fireAt, until)；15:00 的窗口从 D 的 15:05:00 到下一交易日 09:15:00（覆盖夜里、周末、假日）；09:15:00–10:00:00 没有。该看 = 没有看全的，并且（一次没看过｜（在重试截止前且上一次 ≤ at − retryMs）｜上一次 < resumedAt）。10:00/11:30/14:30 的重试截止就是窗口末尾。
- `attempt` = 这一天这个 keyTime 已有记录数 + 1。

- [ ] **Step 1: 写失败的测试**（`bj("2026-12-07", "10:00:00")` 造时刻；`records` 用一个 Map 桩）

```js
test("nothing is due before 9:25:30, from 9:15 to 10:00, or on a weekend with Friday's close done", ...)
// 12-07 09:25:29（12-04 15:00 已看全）→ []；09:40 且 09:25 已看全 → []；12-05 周六 10:00 → []
test("at 9:25:30 the auction look is due, at 10:00 the board look, each once", ...)
// 10:00:05 → [{date:"2026-12-07",keyTime:"09:25",kind:"auction",attempt:1},{...keyTime:"10:00",kind:"board",attempt:1}]（09:25 还没看）
test("after a gap only the latest board look is due: waking at 14:40 takes 14:30", ...)
// 当天什么都没看过、09:25 已看全 → 14:40 只有 [{keyTime:"14:30",kind:"board",attempt:1}]
test("an incomplete key look is retried every ten minutes inside its window, and not after it", ...)
// 10:00 没看全于 10:00:10 → 10:05 不该看；10:10:10 该看（attempt 2）；11:31 起是 11:30 的，不再补 10:00
test("the 15:00 look retries until 17:05, then only a first attempt or a restart takes it, until the next trading day's 9:15", ...)
// 周五 12-04：15:05 没看全 → 17:00 该看；17:10 不该看；周六 10:00 不该看；
// resumedAt 设成周六 10:00 → 周六 10:00:30 该看；周一 12-07 09:14:59 仍可补、09:15 起不再
test("Friday's close never looked at is caught up on Saturday", ...)
```

- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现** `dueLooks`：北京时间用 `Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour12: false, ... })` 得 `HH:MM:SS`；交易日用 `getMarketSession(at)`（`status` 不是 weekend/holiday/unknown）；"上一个交易日"用 `previousTradingDates(date, 1)`。
- [ ] **Step 4: 跑测试确认通过** → PASS；`npm run check`
- [ ] **Step 5: 提交**：`git commit -m "feat(looks): which key look is due"`

---

### Task 3: 现在就取，说清看没看全（`strongest-service`、`cycle-service.look`）

**Files:** Modify `frontend/strongest-service.mjs`、`frontend/cycle-service.mjs`；Test `frontend/test/strongest.test.mjs`、`frontend/test/cycle-service.test.mjs`

**Interfaces — Produces:**
- `strongest.snapshot({ maxAgeMs } = {})`：`maxAgeMs` 是正数时，上一次请求开始已满 `maxAgeMs` 就发新请求（代替 60 秒/300 秒的窗口）；不给时行为不变。
- `cycle.look({ maxAgeMs = 60_000 } = {}) -> Promise<{ snapshot, complete: boolean, missing: string[], members: Member[] | null }>`
  - `snapshot` 和 `snapshot()` 同形（含 `reading`）。
  - 三个池子：数据日的值不是 `maxAgeMs` 内取到的就重取；涨停池走 `strongest.snapshot({ maxAgeMs })`；前几天的池子**等它取完**（不放后台）。
  - `complete` 当且仅当：涨停池是数据日的、`receivedAt` ≥ 开始 − maxAgeMs；跌停、炸板、昨日涨停三个都是数据日的、取到时刻 ≥ 开始 − maxAgeMs、不是"行情源还没到今天"；三只指数都有涨跌；`history` 4 天都不缺。
  - `missing` 按固定顺序取其中缺的：`"涨停池"`、`"跌停池"`、`"炸板池"`、`"昨日涨停池"`、`"指数"`、`"前几天的最高板"`。
  - `members`：涨停池新鲜时，数据日涨停池的 `{ symbol, name, streak, industry }` 全部；否则 `null`。
  - 9:15–9:30（`waitingOpen`）照旧不问三个池子。
- `cycle.coolingUntil() -> Date | null`：闸的；没有闸给 `null`。

- [ ] **Step 1: 写失败的测试**（沿用 `cycle-service.test.mjs` 的 `setup()`；`strongest` 桩记录收到的参数）

```js
// strongest.test.mjs
test("a caller that needs fresh figures gets a new request once the last is a minute old, even while closed", ...)
// 午休 12:00（closedTtl 300 秒）：snapshot() 一次；+61 秒 snapshot({ maxAgeMs: 60000 }) → 请求数 2；+61 秒 snapshot() → 仍 2
// cycle-service.test.mjs
test("a look asks every pool once and says it got everything", ...)
// look() → complete true、missing []、calls.down/broken/yesterday 各 1、strongest 收到 { maxAgeMs: 60000 }、members 长度 = 桩里涨停成员数
test("a look within a minute of the last asks nothing again", ...)
test("a pool that failed this time leaves the look incomplete though an older figure is shown", ...)
// 第一次全成功；tick 3 分钟；跌停池改成抛错 → look().complete false、missing ["跌停池"]、snapshot.limitDown 仍是旧值、notes 里有"用的是"
test("a look waits for the past days and says when one is missing", ...)
// 12-03 的过去池子抛错 → missing 含 "前几天的最高板"
test("coolingUntil is the gate's", ...)
```

- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现**：`strongest` 的窗口取 `maxAgeMs ?? (isOpen ? openTtlMs : closedTtlMs)`；`cycle-service` 把 `snapshot()` 的主体抽成内部 `observe({ fresh })`，`look()` 和 `snapshot()` 共用；`pools` 里已有的取到时刻（`at`）用来判新鲜。
- [ ] **Step 4: 跑测试确认通过**（含原有的 cycle、strongest 测试不变）→ PASS
- [ ] **Step 5: 提交**：`git commit -m "feat(cycle): a look reads fresh and says whether it got everything"`

---

### Task 4: 竞价那次的数（`auction-look.mjs`）

**Files:** Create `frontend/auction-look.mjs`；Test `frontend/test/auction-look.test.mjs`；Modify `frontend/package.json`

**Interfaces — Produces:**
- `AUCTION_INDICES = [["sh000001", "上证指数"], ["sz399001", "深证成指"], ["sz399006", "创业板指"]]`
- `limitUpPrice(symbol, name, previousClose) -> number | null`：`sz300`/`sz301`/`sh688`/`sh689` 开头 20%；名字含 `ST` 5%；其余 10%；`previousClose × (1 + 比例)` 四舍五入到分；`previousClose` 不是正数给 `null`。
- `readAuction({ quotes, members, date }) -> Promise<{ auction, complete, missing }>`
  - `quotes(symbols)` 是 `market.quotes`；指数一次，成员每次最多 100 只。
  - 价：`open` 是正数用 `open`（已定）；否则用 `last`（竞价中，未定）。只有 `quality` 是 `current` 或 `close` 的报价算数。
  - `auction = { indices: [{ symbol, name, changePercent, settled }], yesterday: { date, count, quoted, avg, up, down, flat, sealed, settled } | null }`；`changePercent = (价 / previousClose − 1) × 100`；`sealed` 是已定且开盘价等于 `limitUpPrice`（差 < 0.005）的只数，未定时 `null`；`members` 为 `null` 时 `yesterday` 为 `null`。
  - `complete` 当且仅当三只指数都已定，且 `yesterday` 非空、`quoted === count`、`settled`。
  - `missing`：`"指数的竞价"`（有指数没定或没报价）、`"上一交易日的涨停池"`（没有成员）、`"N 只没有报价"`。

- [ ] **Step 1: 写失败的测试**

```js
test("the limit-up price by board and ST, rounded to the cent", ...)
// limitUpPrice("sh600001","甲",10.01) === 11.01；("sz300001","乙",10) === 12；("sz000001","*ST丙",3.33) === 3.5；(…,0) === null
test("after 9:25 the auction is read from opening prices: average, up, down, flat and 一字", ...)
// 四只：开盘价 = 涨停价（一字）、+2%、−1%、平 → { count:4, quoted:4, up:2, down:1, flat:1, sealed:1, settled:true }，avg 精确到 1e-9
test("before 9:25 the live price stands in and the figures say they are not settled", ...)
// open:null、last 有值 → 指数 settled false、yesterday.settled false、sealed null、complete false、missing 含 "指数的竞价"
test("a stock without a quote of today is left out and said; no members, no yesterday block", ...)
// 一只 quality "stale" → quoted = count − 1、missing 含 "1 只没有报价"；members null → yesterday null、missing 含 "上一交易日的涨停池"
test("more than 100 members are quoted in requests of at most 100", ...)
// 130 只 → quotes 桩收到三次：指数 3 只、成员 100 只、成员 30 只
```

- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现** `auction-look.mjs`（不连网，只调传入的 `quotes`）。
- [ ] **Step 4: 跑测试确认通过** → PASS；`npm run check`
- [ ] **Step 5: 提交**：`git commit -m "feat(looks): the auction's figures from opening prices"`

---

### Task 5: 看盘、定时、手动刷新（`market-looks.mjs`）

**Files:** Create `frontend/market-looks.mjs`；Test `frontend/test/market-looks.test.mjs`；Modify `frontend/package.json`

**Interfaces:**
- Consumes：Task 1 的 `appendLook`、`readLooks`、`lookDates`、`marketOn`、`openingOf`、`foldLooks`；Task 2 的 `dueLooks`；Task 3 的 `cycle.look`、`cycle.coolingUntil`；Task 4 的 `readAuction`；`STAGE_TO_MODE`（`mode-words.js`）。
- Produces：`createMarketLooks({ store, cycle, market, fetchUpPool, judge = async () => {}, now = () => new Date(), getPhase = getWorkbenchPhase, timers = globalThis, tickMs = 30_000, freshMs = 60_000, retryMs = 600_000, waitMs = 20_000 })`，返回：
  - `tick(): Promise<void>`：`dueLooks` 给的逐个看（所有看盘排一个队）；`cycle.coolingUntil()` 在将来时这一轮跳过盘面（竞价照看）；到点盘面的 `record.date` 用 `due.date`，快照的数据日不同就记 `complete: false`、`missing` 加 `"数据日不对"`；看全的到点盘面写完再调 `judge(record)`（它出错吞掉）。
  - `start()` / `stop()`：开始时马上 tick 一次，之后每 `tickMs`；`resumedAt` = 开始时刻；某次 tick 离上一次超过 5 分钟（电脑睡过）也把 `resumedAt` 设成这次。
  - `refresh(): Promise<{ status: "saved" | "recent" | "running" | "nothing", look: LookRecord | null, message: string | null }>`
    - 不在交易日 9:15–15:00：抛 `Object.assign(new Error(why), { httpStatus: 422, code: "REFRESH_REFUSED" })`，`why` 依次是 `"今天休市。"`、`"交易日历缺失，不能刷新。"`、`"9:15 开始可以刷新。"`、`"已经收盘，收盘那次 15:05 自己会记。"`。
    - 9:15–9:30 看竞价，之后看盘面；`trigger: "manual"`、`keyTime: null`；永远不调 `judge`。
    - 今天同一种看盘在 `freshMs` 内有过 → `status: "recent"`，给那一条。正在看 → 等同一次。`waitMs` 到了还没看完 → `status: "running"`、`look: null`（那次照常写完）。
    - 什么都没拿到（盘面：`missing` 含四个池子；竞价：一只报价也没有）→ 不写，`status: "nothing"`，`message` 是 `"东方财富没回应，HH:MM 后再试。"`（闸在冷却时）或 `"这次什么都没拿到。"`。
  - `days(): string[]`：今天是交易日就放第一个，再接 `lookDates`（去重），共最多 20 个。
  - `dayView(date): DayView`：`date` 不是真日子抛 `RangeError`；`refresh` 字段的 `can`/`why` 和 `refresh()` 的规则一致（过去的日子 `can: false`、`why: null`），`running` 是有看盘在进行，`lastAt` 是今天最后一条记录的 `at`。
- 记录：`id` 用 `randomUUID()`；`members` 只写进 `keyTime: "15:00"` 的记录（`cycle.look().members`）；`judged` 在 `complete && reading.stage` 时是 `{ stage, mode: STAGE_TO_MODE[stage], because }`。
- 竞价的成员：上一交易日记录里最后一条带 `members` 的；没有就 `fetchUpPool(YYYYMMDD)`（走闸），取 `stocks` 的 `{ symbol, name, streak }`；都没有就 `null`。

- [ ] **Step 1: 写失败的测试**（临时目录真 store；`cycle` 桩的 `look()` 可编排返回；`market.quotes` 桩；`timers` 桩同 mode-page 测试；`now` 可调）

```js
test("at a key time the look is taken, written to the day's file, and a complete board look is handed to the mode", ...)
// now = 12-07 10:00:05 → tick() → readLooks(...).records 一条 { kind:"board", trigger:"key", keyTime:"10:00", attempt:1, complete:true, judged:{stage:"退潮",mode:"RETREAT"} }；judge 被调一次，参数就是这条
test("an incomplete key look is written, not handed to the mode, and taken again ten minutes later", ...)
// 10:00:05 look 桩给 complete:false、missing ["跌停池"] → 一条 complete:false、judge 0 次；10:05 tick 不看；10:10:10 tick → 第二条 attempt 2
test("a fresh service over the same files does not take a complete key look again", ...)
// 第一个服务 10:00 看全；第二个服务（同一目录、resumedAt 新）10:01 tick → cycle.look 0 次
test("while Eastmoney cools a due board look waits; the auction look does not", ...)
// coolingUntil 返回 10:08 → 10:00:05 tick 只看竞价；10:08:30 tick 看盘面
test("the 15:00 look keeps the day's limit-up members, and the next morning's auction reads them without asking Eastmoney", ...)
// fetchUpPool 调用次数 0
test("the auction look asks the previous day's pool by date when no record has it", ...)
// fetchUpPool 收到 "20261204"（12-07 的上一交易日）
test("refresh is refused outside 9:15–15:00 with the reason, and 9:15–9:30 takes an auction look", ...)
// 09:00 → 拒绝 {httpStatus:422, code:"REFRESH_REFUSED", message:"9:15 开始可以刷新。"}；15:01 → "已经收盘，收盘那次 15:05 自己会记。"；
// 12-05 周六 → "今天休市。"；09:20 → 记一条 kind "auction"、trigger "manual"、keyTime null
test("clicks within a minute share one look; a look still going after 20 seconds answers running", ...)
// 两次 refresh() 同时 → cycle.look 调一次；再过 30 秒 refresh() → "recent"；look 桩挂住 + waitMs 设 50 → "running"，放开后文件里有一条
test("a refresh that got nothing writes nothing and says why", ...)
// look 桩 missing 含四个池子、coolingUntil 10:40 → {status:"nothing", message:"东方财富没回应，10:40 后再试。"}，文件不存在
test("a manual look is never handed to the mode", ...)
test("the day view: the market's mode, the opening carried from an earlier day, folded rows, the latest looks, the previous close before 10:00", ...)
// 12-04 15:00 判修复；12-07 09:40 只有竞价 → dayView("2026-12-07")：market {mode:"REPAIR",carried:true,date:"2026-12-04"}、
// board null、auction 是那条、previous 是 12-04 15:00 那条、refresh {can:true, lastAt:竞价那条的 at}
test("started, it ticks at once and every 30 s; stopped, it stops; a tick after a long gap counts as a restart", ...)
// timers 桩：start() 后有一个 30000 的定时；stop() 后清空；两次 tick 间隔 6 分钟 → 下一次 dueLooks 收到的 resumedAt 是这次 tick 的时刻
```

- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现** `market-looks.mjs`。
- [ ] **Step 4: 跑测试确认通过** → PASS；`npm run check`
- [ ] **Step 5: 提交**：`git commit -m "feat(looks): key-time looks, catch-ups, retries and the manual refresh"`

---

### Task 6: 模式从记录来（`mode-service.mjs`）

**Files:** Modify `frontend/mode-service.mjs`；Test `frontend/test/mode-service.test.mjs`、`frontend/test/evolution-service.test.mjs`、`frontend/test/mode-page.test.mjs`（只改辅助函数，页面测试在 Task 8）

**Interfaces:**
- Consumes：Task 1 的 `marketOn(store, date)`。
- Produces：
  - `judge(record): Promise<{ switched: boolean, to: string | null }>`：和纠错排同一个队（`tail`）。只在下面都成立时写一笔：`kind` board、`trigger` key、`complete`、`judged.mode` 非空、有预案、`record.date === plan.date`、`isToday`、`canCorrect`、没放弃、`judged.mode !== current`。写入 `{ id, opId, at: record.at, date, action: "switch", by: "market", from, to, stage, because, lookId: record.id, base, frozenOn, versionId }`（演练时进演练的内存）。没有预案不写。
  - `view()` 没有预案时 `market` = `marketOn(store, today)` 映射成 `{ mode, stage, because, since: at, date, keyTime, carried }`，**任何时段**都给（不再只在盘中）；有预案时不变。
  - 拿掉：`follow`、内存里的 `pending`/`unplanned`、`FOLLOW_FROM`、`HOLD_MS`、`CONTINUOUS`。
  - 纠错记录可以带字符串 `lookId`，其余校验不变。

- [ ] **Step 1: 改测试**：`mode-service.test.mjs` 加辅助 `keyLook({ clock, stage, keyTime = "10:00", complete = true, trigger = "key", day = "2026-12-07" })`；把 `look`/`marketTo` 换成 `service.judge(keyLook(...))`；删掉五条跟随测试（"followed from 10:00…"、"holds thirty minutes…"、"分歧 uses…"、"kept in memory only"、"the same data looked at twice…"），加：

```js
test("a complete key look that judges another mode switches the plan at once, recorded as the market's with the look's id", ...)
// judge(keyLook({clock:"10:00",stage:"退潮"})) → {switched:true,to:"RETREAT"}；corrections.jsonl 那行 lookId === 记录 id、by "market"、stage "退潮"
test("a manual, an incomplete, an auction or another day's look switches nothing", ...)
test("the 11:30 look switches in the lunch break; after the close and once given up nothing switches", ...)
test("分歧 uses the engine's UNKNOWN row", ...)
test("without a plan the market's mode is read from the day's looks, survives a new service, and carries into the next day", ...)
// 用 appendLook 往同一数据目录写 12-07 14:30 退潮 → view().market {mode:"RETREAT",carried:false}；新开一个服务同样；
// setTime 到 12-08 09:00 → market {mode:"RETREAT",date:"2026-12-07",carried:true}
```

```js
// 补充断言
// 第二条：trigger "manual"、complete false、kind "auction"、day "2026-12-04" 各一条 → 都是 {switched:false,to:null}，corrections.jsonl 不存在
// 第三条：keyLook({clock:"11:30",stage:"退潮"}) 在 11:30:30 → switched；15:05 的 keyLook({keyTime:"15:00"}) → 不切；放弃后 14:30 → 不切
// 第四条：stage "分歧" → plan.current "UNKNOWN"、view.market.stage "分歧"
```

把 "the market switches the mode, the owner can only give up the plan…" 和 `evolution-service.test.mjs` 的 "a switch by the market is named as the market's in 纠错对不对" 里的 `follow` 换成 `judge`（期望的时刻改成看盘的时刻）。`mode-page.test.mjs`：`marketTo` 辅助换成 `judge`；"没有预案时模式只在内存里"那几处改成先往同一数据目录写看盘记录，断言改成新服务给的 `view.market`（旧页面代码照样画得出），**这一步结束时整套测试是绿的**；页面的新断言留给 Task 8。

- [ ] **Step 2: 跑测试确认失败** → FAIL（`judge` 不存在）
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 跑测试确认通过**：`npm test -- --test-name-pattern="mode|evolution|纠错"` → PASS
- [ ] **Step 5: 提交**：`git commit -m "feat(mode): the market's mode comes from the looks; key looks switch the plan"`

---

### Task 7: 服务器（`server.mjs`）

**Files:** Modify `frontend/server.mjs`；Test `frontend/test/looks-route.test.mjs`（新）、`frontend/test/cycle-route.test.mjs`（换掉 followMarket 那条）

**Interfaces:**
- 选项：`looks`（可注入，同 `cycle`）；`keyLooks = false` 代替 `followMarket`。懒建：`createMarketLooks({ store: workbenchStore(), cycle: cycleService(), market, fetchUpPool: gatedUpPool, judge: (record) => modeService().judge(record), now, getPhase })`。
- `keyLooks` 时：`listening` 后 `start()`，`close` 时 `stop()`。
- 接口（都在 `apiRoutes` 里，不带查询参数）：
  - `GET /api/mode/days` → 200 `{ days }`
  - `GET /api/mode/looks/(\d{4}-\d{2}-\d{2})` → 200 `dayView(date)`；不是真日子 → 400
  - `POST /api/mode/looks` → 带 `{}`（多一个键就 400）；`saved` 201、`recent` 200、`running` 202、`nothing` 200；`REFRESH_REFUSED` 经 `httpStatus` 给 422
- 直接运行时：`createWorkbenchServer({ autoReview: true, watchSignals: true, keyLooks: true })`。
- 拿掉 `FOLLOW_MS`、`CONTINUOUS`、`followMarket` 那一段和它的注释。

- [ ] **Step 1: 写失败的测试**（`looks-route.test.mjs` 用 `mode-route.test.mjs` 的 `start()` 写法，`looks` 注入桩）

```js
test("the days and a day's looks are plain reads; a bad date is refused; nothing is created", ...)
// /api/mode/looks/2026-02-30 → 400；/api/mode/looks/2026-12-07?x=1 → 400；POST /api/mode/days → 405；数据目录不存在
test("a refresh is a guarded write: 201 saved, 200 recent, 202 still looking, 422 refused with the reason", ...)
// 无令牌 → 403 且桩没被调；body {a:1} → 400
test("with keyLooks the schedule starts when the server listens and stops when it closes; by default it does not", ...)
```

- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 跑全部测试** `npm test` → 全绿
- [ ] **Step 5: 提交**：`git commit -m "feat(server): key-time looks replace the three-minute follow; looks routes"`

---

### Task 8: 模式栏（`mode-page.js`、`cycle-view.js`、`workbench.css`）

**Files:** Modify `frontend/mode-page.js`、`frontend/cycle-view.js`、`frontend/workbench.css`；Test `frontend/test/mode-page.test.mjs`、`frontend/test/cycle-view.test.mjs`

**Interfaces:**
- Consumes：`GET /api/mode`、`GET /api/mode/days`、`GET /api/mode/looks/:date`（DayView）、`POST /api/mode/looks`。
- `cycle-view.js` 新增：
  - `auctionHtml(record)`：标题"竞价"、旁注"MM-DD HH:MM 看的"；指数一行；"昨天涨停"一行：`N 只，平均高开 +x.x%，一字 a 只，高开 b 只，低开 c 只`（低开为负号同其他地方的 `−`）；未定加"竞价中，还没定"；有没报价的加"k 只没有报价"。
  - `lookListHtml(day, { planned })`：标题"今天看了 N 次"/"MM-DD 看了 N 次"；每行：时刻（补过的写 `11:30 到点 … 11:40 补齐`）、来由（竞价｜到点｜你刷新｜收盘）、内容（`退潮：亏钱效应，高标回落。`｜`没看全：缺跌停池`｜手动的 `现在看像修复；模式到 14:30 再定`，最后一个到点之后写 `模式到明天再定`）、`changed && !planned` 时加"切到退潮"。
  - `observedHtml`、`cycleHtml` 不变：存下来的快照自带 `servedAt`/`phase`，标题自然写成"盘中 10:00"或"MM-DD 收盘"。
- `mode-page.js`：
  - `modePageHtml(view, { quotes, sending, failed, confirming, day, days, selected, looksFailed, refreshing })`：`day` 是 DayView（代替原来的 `cycle`/`cycleFailed`）。
  - `dayStripHtml(days, selected, today)`：每天一个 `<button type="button" data-plan="day" data-day="YYYY-MM-DD" aria-pressed>`；今天写"今天 MM-DD"，其余"MM-DD"。
  - `refreshHtml(day, { refreshing })`：`<button type="button" class="wb-btn" data-plan="refresh">刷新</button>`，`!day.refresh.can`、正在刷新、`day.refresh.running` 时 `disabled`；旁注"上次看 HH:MM"，不能刷新时写 `why`。
  - 页面顺序（今天）：日期条 → 大字 → 刷新 → 两块（最近一次盘面；10:00 前没有盘面时放竞价块，再放 `previous` 的两块并写"上一交易日 MM-DD 收盘"）→ 看盘清单 → 预案各部分（有账本时，原样）。
  - 过去的一天：日期条 → "MM-DD 的记录" → 大字（那天收盘的模式）→ 两块（那天最后一次盘面）→ 清单；不放预案、预算、信号、放弃计划、刷新。
  - 没有预案时的大字（今天）：判定过 → `HH:MM 市场判定是X：because。没有进化账本，所以没有预算。`；沿用 → `沿用 MM-DD HH:MM 的判定：X。10:00、11:30、14:30 到点再看。没有进化账本，所以没有预算。`；都没有 → 大字"还没判定"，`还没有判定过的模式。9:25 看竞价，10:00 起到点判。`
  - `say()` 盘中那句改成 `按盘前预案在跑。10:00、11:30、14:30 到点看一次市场，判出别的模式就切换。`
  - `chipHtml` 没有预案时：沿用的小字写"沿用 MM-DD"，否则"市场判定"。
  - 和设计的一处出入：设计说"模式里带上今天的看盘记录"。这里改成模式栏开着时另读那一天（顶栏胶囊用不到清单，不必每个页面都带），效果一样：看盘落地最晚 20 秒出现在页面上。
  - `createModeUI`：`setActive(true)` 读一次 `/api/mode/days` 和选中那天；选中的是今天时每 20 秒读一次那天（离开模式栏就停）；点日期读那天；刷新用 `writeJson("POST", "/api/mode/looks", {}, { getToken, timeoutMs: 25_000 })`，201/200 直接用答案里的记录再读一次那天，202 每 5 秒读那天直到 `refresh.running` 为假，422 或 `nothing` 的 `message` 进 toast；**任何地方都不再读 `/api/cycle`**。

- [ ] **Step 1: 改测试**：删掉 "the two blocks sit under the big mode name…"、"a failed cycle read keeps the last answer…"、"with no answer yet a failed cycle read…"、"without a ledger the big name is only ever a judged mode…"，加：

```js
test("the day strip lists today first and each day with looks; clicking a day reads that day", ...)
// days ["2026-12-07","2026-12-04"] → 两个 data-plan="day" 按钮，第一个"今天 12-07" aria-pressed="true"；点 12-04 → 读 /api/mode/looks/2026-12-04
test("the refresh button: enabled in the session with the last look's time, disabled with the reason outside it and while a look runs", ...)
// refresh {can:true,lastAt:10:00} → 按钮可点、旁注"上次看 10:00"；{can:false,why:"9:15 开始可以刷新。"} → disabled 且写出 why；running:true → disabled
test("a refresh: saved draws at once, running reads the day every 5 s until it lands, refused says why", ...)
// POST 带 {} 和令牌；202 → 有 5000 的定时；422 → toast 是服务给的 message
test("the two blocks are the latest board look's; before 10:00 the auction block and the previous close's blocks, said as that", ...)
test("a past day shows its record only: no plan, no refresh, no 放弃计划", ...)
// 有账本时选 12-04：没有 data-plan="refresh"、没有 data-plan="abandon"、没有"这个模式下做什么"，有"12-04 的记录"
test("without a ledger the big name is the looks' mode: judged today, carried from an earlier day, or none yet", ...)
// 判定：大字"退潮"、"10:00 市场判定是退潮"；沿用：大字"修复"、"沿用 12-04 15:05 的判定：修复。"；都没有：大字"还没判定"
test("the page never reads /api/cycle", ...)
// 开始、激活、跑完所有定时后，请求里没有 /api/cycle
// cycle-view.test.mjs
test("the auction block: indices, yesterday's limit-ups' opening, 一字, and what is not settled", ...)
test("the list folds a key time's retries into one row and marks a change only without a plan", ...)
```

其余页面测试里 `cycle:`/`cycleFailed:` 参数和"10:00 起每 3 分钟"的文字断言跟着改。

- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现** 两个文件和样式（新类名：`mode-days`、`mode-refresh`、`look-list`、`cyc-auction`；沿用现有的 `wb-btn`、`wb-cap`）。
- [ ] **Step 4: 跑全部测试** `npm test` → 全绿；`npm run check` → 无输出
- [ ] **Step 5: 提交**：`git commit -m "feat(mode-page): days, the look list, the refresh button; no more /api/cycle polling"`

---

### Task 9: 隔离副本里走一遍，收尾

**Files:** 只在 scratchpad 里建启动脚本和临时 launch 配置，不进仓库。

- [ ] **Step 1: 全部测试和检查**：`npm run check && npm test` → 全绿，记下用例数。
- [ ] **Step 2: 隔离启动**：scratchpad 里一个脚本 `import { createWorkbenchServer }`，`LUNHUI_WORKBENCH_DATA`/`LUNHUI_WORKBENCH_CACHE` 指到 scratchpad，`LUNHUI_EVOLUTION_STORE` 置空；`poolFetchers`、`market`（报价桩，带 `open`/`previousClose`/`quality`）、`coreSectors`、`readDailyBars` 全用桩；`now` 由一个可调的时钟给（脚本开一个只在本机的小接口改时钟，或按固定脚本推进）；`keyLooks: true`、`tickMs` 调小；端口不用 4173/4174。临时 `.claude/launch.json` 配置只在工作副本里，用完删。**不碰常驻服务，不打东方财富和腾讯日线。**
- [ ] **Step 3: 推时钟走一天**：09:25:30 → 10:00（看全）→ 11:30:30（池子桩失败一次，11:40 补齐）→ 13:12 手动刷新 → 14:30（判出另一阶段）→ 15:05。检查 `looks-*.jsonl` 每行；中途停掉脚本再起，模式不丢、看全的不重看；第二天 09:00 开盘沿用前一天 15:05 的判定。
- [ ] **Step 4: 浏览器里看模式栏**（preview 打开隔离副本）：日期条、大字、刷新按钮各状态、两块、竞价块、清单折行；点过去的日子；截图留证。
- [ ] **Step 5: 涨停价规则核一次**：一次腾讯报价请求（报价接口，不是日线）取主板、创业板、ST 各一只，拿报价自带的涨停价字段对 `limitUpPrice` 的结果；对不上就改规则或改成解析那个字段，补测试。
- [ ] **Step 6: 整个分支请一个新的审阅者看一遍**，按结论修。
- [ ] **Step 7: 汇报**：分支名、提交、测试数、截图；没验证的（真实 9:25 竞价的数要等下一个交易日）点名。合进 main、重启常驻服务等所有者开口；另一个会话的闸分支和这边各合各的，后合的那边对一下 `server.mjs`。
