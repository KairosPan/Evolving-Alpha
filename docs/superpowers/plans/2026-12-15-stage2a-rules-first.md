# 第二段·第一步：规则先行（逐日表、事件编号、起爆日候选、消息留够、盘中提醒）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 不调模型，让工作台自己算出"谁是龙头"那份答案里规则能算的一半（逐日上板表、带编号的事件、起爆日候选、盘中提醒），并让服务自己定时拉消息、把快讯标题全部留 45 天，给后面两步（模型出答案、盘前预判）备好证据。

**Architecture:** 全部接在已上线的模块上：同花顺涨停池多读三个字段，存进 `role-days` 的逐日记录；`role-tracks` 的事件加不变的编号；新增三个纯函数模块（哪只算这条线、起爆日候选、逐日表）；`market-board-service` 把它们拼到每个题材上；消息栏服务加一个自己的定时器和一份快讯全量存档。没有新的模型调用，没有新的行情源。

**Tech Stack:** Node ≥ 22.18 ES modules，`node:test` + `node:assert/strict`，原生浏览器 JS。目录 `frontend/`。

**Spec:**
- `docs/superpowers/specs/2026-12-15-who-leads-answer-design.md`（"分两步交付"的第 1 步；"规则这一半""消息要先够"两节）
- `docs/superpowers/specs/2026-12-13-lines-and-forecast-pipeline-design.md`（第二段"证据要先够"；身份一节顶上的说明）

**这份计划不做的（后面两份计划）：**
- 2B 模型出答案：起爆日和驱动、身份和依据、结论、宿主校验、提议和采纳。
- 2C 盘前预判：每条线的特征、08:50 预判、09:26 竞价结论、收盘后的当天解释。

## Global Constraints

- 行情源的闸不能绕。同花顺的问询只经 `thsGate`（一分钟最多 3 次）；这份计划新增的同花顺问询只有"给旧日子补三个字段"，走 `role-days` 现成的补法，一次回补最多补 `topUpsPerFill`（5）天。
- 不调模型。不改 `line-model.mjs`、`line-naming.mjs`、`harness/`。
- 持仓、成交、现金不进任何新存的文件。快讯存档只存标题、时间、链接。
- 题材名单容量不变（16 个题材、128 个日线序列）；不给名单外的股票拉日线。
- 逐日记录的存法不变：`up[symbol] = { s, b, f, l, t, n, r }`，`r` 是同花顺写的整串原因（字符串或 null）。新字段只追加，旧记录照读。
- 时间按北京时间；本机是纽约时区。交易日历只到 2026-12-31。
- 测试不碰真实网络；`npm test` 和 `npm run check` 都要过。新增的 `.mjs` 要加进 `package.json` 的 `check`。
- 页面文字用大白话，不出现英文键名。页面排版（Task 10）要先在 Claude Design 画布上出稿给所有者看过才做。
- 提交按任务一个一个来；合并、推送、重启常驻服务都要所有者开口。
- 身份的词和所有者定的一致："龙头"只留给所有者定的；规则标的叫"领涨"。

## Review Focus

1. **同花顺某天没给换手或封单**（字段缺或不是数字）：那一格只是不显示这两项，整天的记录照存，不反复去补。Task 2 的测试。
2. **题材没有起爆日、也没有关键词和标签**：没有候选日、没有名单外的比较，表从这一轮第一天起；不报错。Task 5、Task 8 的测试。
3. **一条线连着几天都只有 1、2 家涨停**：永远不出候选日，页面写"还没有满 3 家的日子"，不拿 K 线涨幅凑。Task 5 的测试。
4. **服务重启后定时拉消息**：不因重启立刻把每个来源都问一遍（各来源原有的间隔照算）；周末也拉。Task 7 的测试。
5. **盘中和上一个收盘相反**（带"龙"的身份今天跌停、涨幅第一换人）：提醒只在今天的行情是当天的才出；行情源日期还停在昨天时不出。Task 9 的测试。

---

## File Structure

| 文件 | 做什么 |
|---|---|
| `ths-pool-provider.mjs`（改） | 涨停池多读换手、封单额、流通市值 |
| `role-days.mjs`（改） | 逐日记录每只多存 `o`（换手 %）、`a`（封单额，元）、`c`（流通市值，元）；记录带 `facts: true`；旧日子补一次 |
| `role-tracks.mjs`（改） | 每个事件带 `kind` 和 `id`；一天的格子带换手和封单 |
| `line-days.mjs`（新，纯函数） | 哪只涨停算这条线的；逐日数家数；哪些线算活着 |
| `line-ignition.mjs`（新，纯函数） | 起爆日的候选日 |
| `line-table.mjs`（新，纯函数） | 逐日上板表、表的列（前排）怎么挑、盘中提醒 |
| `flash-archive.mjs`（新） | 快讯标题全量存档，按天一个文件，留 45 天 |
| `news-service.mjs`（改） | 快讯先进存档再筛；`pull()`；自己的定时器 `start()/stop()` |
| `market-board-service.mjs`（改） | 每个题材带上表、候选日、提醒、规则认的领涨 |
| `server.mjs`（改） | 接线；`autoNews` 开关；跟踪词加上活着的线 |
| `market-page.js`（改） | 题材展开后显示表、候选日、提醒 |
| `scripts/replay-ignition.mjs`（新） | 拿本机逐日记录重放候选日，验收用 |

---

### Task 1: 涨停池多读三个字段

**Files:**
- Modify: `frontend/ths-pool-provider.mjs`（`parseThsLimitUpPool`）
- Modify: `frontend/limit-up-provider.mjs`（东方财富那份给同样的三个键，值为 null）
- Test: `frontend/test/source-fallback.test.mjs`

**Interfaces:**
- Produces: 涨停池每只股票多三个键：`turnoverPercent: number|null`（同花顺 `turnover_rate`，百分数，13.9996 就是 13.9996%）、`sealAmount: number|null`（`order_amount`，元）、`floatCap: number|null`（`currency_value`，元）。只收有限的、不小于 0 的数字，别的都是 null。

- [ ] **Step 1: 写失败的测试**（加在 `source-fallback.test.mjs` 现有"the limit-up pool keeps quotable…"那个测试后面）

```js
test("the limit-up pool reads turnover, seal amount and float cap, and nulls what is not a number", () => {
  const row = (extra) => ({ code: "600173", name: "卧龙新能", change_rate: 10.01, high_days: "首板", open_num: 0,
    first_limit_up_time: "1796972067", last_limit_up_time: "1796972067", limit_up_type: "换手板", reason_type: "电网设备", ...extra });
  const pool = parseThsLimitUpPool({ status_code: 0, data: { info: [
    row({ turnover_rate: 13.9996, order_amount: 8775885.0, currency_value: 3294629100.0 }),
    row({ code: "300215", turnover_rate: "13.9", order_amount: -1, currency_value: null }),
  ], page: { total: 2 } } });
  assert.deepEqual(pool.stocks.map((s) => [s.turnoverPercent, s.sealAmount, s.floatCap]),
    [[13.9996, 8775885, 3294629100], [null, null, null]]);
});
```

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/source-fallback.test.mjs`
Expected: FAIL（`turnoverPercent` 是 undefined）

- [ ] **Step 3: 实现。** 在 `parseThsLimitUpPool` 的每只股票里加三个键，用一个本文件内的 `amountOf(value)`（有限且 `>= 0` 的 number 才收）。`limit-up-provider.mjs` 的 `parseLimitUpPool` 给同名三个键，值都是 null。把同文件里受影响的 `deepEqual` 期望值补上这三个键。

- [ ] **Step 4: 跑全部测试**

Run: `cd frontend && npm test 2>&1 | grep -E '^# (tests|pass|fail)'`
Expected: `fail 0`。`strongest-service.mjs` 和 `daily-review-service.mjs` 对涨停池股票有白名单式的拷贝（各自文件里 `reasons: stock.reasons ? [...]` 那一行），三个新键不用穿过它们。

- [ ] **Step 5: Commit**

```bash
git add frontend/ths-pool-provider.mjs frontend/limit-up-provider.mjs frontend/test/source-fallback.test.mjs
git commit -m "feat(pool): read turnover, seal amount and float cap off Tonghuashun's limit-up pool"
```

---

### Task 2: 逐日记录存下这三项，旧日子补一次

**Files:**
- Modify: `frontend/role-days.mjs`
- Test: `frontend/test/role-days.test.mjs`

**Interfaces:**
- Consumes: Task 1 的三个键。
- Produces:
  - `up[symbol]` 多三个键：`o`（换手 %）、`a`（封单额）、`c`（流通市值）；没有就是 null。
  - 记录多一个标记 `facts: true`：这天的涨停池是带着这三项存的（空池子也算）。判断只看"问到的池子里至少有一只带了 `turnoverPercent`"，不要求每只都有。
  - 补法并进现有的 `topUp`：`wantsTopUp(record)` 改成"`reasons !== true` 或 `facts !== true`，而且 `rt < MAX_TOP_UPS`"。一次问询同时补原因、名字和这三项。问来的池子三项全空时，`rt` 加一，照现有的"问了 3 次不再补"收尾。
  - `createDayBook(...).keep` 不变（40 天）。

- [ ] **Step 1: 写失败的测试**

```js
test("a day record keeps turnover, seal amount and float cap, and says so", () => {
  const record = dayRecordOf({ up: { total: 1, stocks: [{ symbol: "sh600797", name: "浙大网新", streak: 3, reason: "华为昇腾",
    turnoverPercent: 19.2, sealAmount: 8775885, floatCap: 3294629100 }] }, broken: {}, down: {} });
  assert.deepEqual([record.up.sh600797.o, record.up.sh600797.a, record.up.sh600797.c], [19.2, 8775885, 3294629100]);
  assert.equal(record.facts, true);
  const bare = dayRecordOf({ up: { total: 1, stocks: [{ symbol: "sh600797", streak: 1, reason: "x" }] }, broken: {}, down: {} });
  assert.deepEqual([bare.up.sh600797.o, bare.up.sh600797.a, bare.up.sh600797.c], [null, null, null]);
  assert.equal(bare.facts, undefined, "a pool that gave none of the three is not marked");
  assert.equal(dayRecordOf({ up: { total: 0, stocks: [] }, broken: {}, down: {} }).facts, true, "an empty pool is complete");
});

test("a day kept with reasons but without the three facts is topped up once, and keeps its streaks", async () => {
  const old = { up: { sh600797: { s: 3, b: 0, f: 92500, l: 92500, t: "一字板", n: "浙大网新", r: "华为昇腾" } },
    broken: [], down: [], totals: { up: 1, broken: 0, down: 0 }, truncated: false, reasons: true };
  const store = memoryStore({ v: 1, asked: 3, days: { "2026-12-11": old } });
  const asked = [];
  const book = createDayBook({ getStore: () => store, now: () => new Date(0), sleep: async () => {}, retryMs: 0,
    fetchDay: async (kind, ymd) => { asked.push(`${ymd} ${kind}`);
      return { total: 1, stocks: [{ symbol: "sh600797", name: "浙大网新", streak: 2, reason: "华为昇腾", turnoverPercent: 4.5, sealAmount: 100, floatCap: 200 }] }; } });
  await book.fill(["2026-12-11"]);
  assert.deepEqual(asked, ["20261211 up"]);
  const kept = book.days().get("2026-12-11");
  assert.deepEqual([kept.up.sh600797.s, kept.up.sh600797.o, kept.up.sh600797.a, kept.up.sh600797.c, kept.facts], [3, 4.5, 100, 200, true]);
  await book.fill(["2026-12-11"]);
  assert.equal(asked.length, 1, "not asked again");
});
```

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/role-days.test.mjs`
Expected: 两个新测试 FAIL。

- [ ] **Step 3: 实现。** `dayRecordOf` 每只加 `o/a/c`（有限且 `>= 0` 的 number，否则 null），池子空或有一只带了 `turnoverPercent` 时 `record.facts = true`。`topUp` 里合并时：`o/a/c` 用新问来的，新问来是 null 时留旧值；这次问来的池子有一只带 `turnoverPercent` 就标 `facts = true`。"这次算没补上"的条件改成：补之后 `reasons` 和 `facts` 仍有一个不是 true。现有测试里对整条记录做 `deepEqual` 的期望值补上 `o/a/c: null`（它们的样例没给这三项，所以也没有 `facts`）。

- [ ] **Step 4: 跑**

Run: `cd frontend && node --test test/role-days.test.mjs && npm test 2>&1 | grep -E '^# (pass|fail)'`
Expected: 全过。

- [ ] **Step 5: Commit**

```bash
git add frontend/role-days.mjs frontend/test/role-days.test.mjs
git commit -m "feat(days): a day's record keeps each limit-up's turnover, seal amount and float cap"
```

---

### Task 3: 事件带不变的编号

**Files:**
- Modify: `frontend/role-tracks.mjs`（`eventsOf`、`daysOf`）
- Test: `frontend/test/role-tracks.test.mjs`

**Interfaces:**
- Produces:
  - `eventsOf` 返回的每个事件多两个键：`kind`（下面清单里的一个）和 `id = "<date>|<symbol>|<kind>"`。`name`、`date`、`fact`、`para` 不变。
  - `EVENT_KINDS`（导出，冻结的对象）：事件的中文名到 `kind` 的对应。

    | 中文名 | kind |
    |---|---|
    | 涨幅第一 | `gainTop` |
    | 身位最高 | `highest` |
    | 同身位最早 | `sameHeightFirst` |
    | 最先上板 | `firstUp` |
    | 首板 | `firstBoard` |
    | 大跌还能板 | `sealedInDrop` |
    | 换手回封 | `turnover` |
    | 弱转强 | `weakToStrong` |
    | 活口 | `survivor` |
    | 卡位 | `cutIn` |
    | 被卡位 | `cutOut` |
    | 助攻 | `assist` |
    | 有助攻 | `assisted` |
    | 被淘汰 | `weeded` |
    | 断板 | `broke` |
    | 跌停 | `limitDown` |
    | 盘中跌停 | `limitDownIntraday` |
    | 分离 | `apart` |

    "断板"不管当天判的是回踩还是退潮，`kind` 都是 `broke`（段落号照旧分两种）。
  - `daysOf` 的每一天多两个键：`turnover`（当天记录里那只的 `o`，今天取涨停池的 `turnoverPercent`；没有是 null）和 `seal`（`a` / `sealAmount`）。

- [ ] **Step 1: 写失败的测试**

```js
test("every event carries its kind and an id of date, code and kind; a stock has one of a kind a day", () => {
  // 用本文件已有的量子科技样例（"the events of the quantum theme…"那个测试里的 members、records）。
  const events = eventsOf(MEMBERS, { records: RECORDS, stages: STAGES });
  const all = [...events].flatMap(([symbol, list]) => list.map((event) => ({ symbol, ...event })));
  assert.ok(all.length > 0);
  for (const event of all) {
    assert.equal(EVENT_KINDS[event.name], event.kind, event.name);
    assert.equal(event.id, `${event.date}|${event.symbol}|${event.kind}`);
  }
  assert.equal(new Set(all.map((event) => event.id)).size, all.length, "ids are unique");
});

test("a day carries the turnover and the seal amount its record has", () => {
  const records = new Map([["2026-12-14", record({ sz002268: { s: 1, b: 0, f: 93000, l: 93000, t: "换手板", o: 19.2, a: 8775885 } })]]);
  const day = daysOf("sz002268", { dates: DATES, bars: bars([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, "U"]), records }).at(-1);
  assert.deepEqual([day.turnover, day.seal], [19.2, 8775885]);
});
```

样例的名字（`MEMBERS`、`RECORDS`、`STAGES`）照测试文件里已有的那一组取；没有现成常量时，把那个测试里的局部变量提成文件级常量再用。

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/role-tracks.test.mjs`
Expected: FAIL（`EVENT_KINDS` 没导出）。

- [ ] **Step 3: 实现。** `add(symbol, date, name, fact, key)` 里由 `EVENT_KINDS[name]` 得到 `kind`，拼出 `id`；`EVENT_KINDS` 里没有的名字直接抛错（写错名字在测试里就暴露）。同一只同一天同一种事件已经有了就不再加。`daysOf` 加 `turnover`、`seal`。

- [ ] **Step 4: 跑全部测试**

Run: `cd frontend && npm test 2>&1 | grep -E '^# (pass|fail)'`
Expected: `fail 0`。对事件做整体 `deepEqual` 的旧期望值要补上 `kind` 和 `id`。

- [ ] **Step 5: Commit**

```bash
git add frontend/role-tracks.mjs frontend/test/role-tracks.test.mjs
git commit -m "feat(tracks): every event carries a kind and a stable id"
```

---

### Task 4: 哪只涨停算这条线的，逐日数家数

**Files:**
- Create: `frontend/line-days.mjs`
- Test: `frontend/test/line-days.test.mjs`
- Modify: `frontend/package.json`（`check` 加 `node --check line-days.mjs`）

**Interfaces:**
- Consumes: `reasonTags(text)`（`ths-pool-provider.mjs`）、`tagKey(tag)`（`line-ledger.mjs`）、逐日记录。
- Produces（都是纯函数）：
  - `belongsTo({ tagKeys: Set<string>, words: string[] }) => (entry) => boolean`：一只涨停股的记录项算不算这条线的。它的原因拆出的标签里有一个的 `tagKey` 在 `tagKeys` 里，或者原因整串里含 `words` 中的一个，就算。`tagKeys` 空且 `words` 空时永远是 false。
  - `countsOf({ dates: string[], records: Map, belongs }) => [{ date, read: boolean, lineUp, firstBoards, marketUp, marketDown, symbols: string[] }]`：`read` 是这天有记录而且 `reasons === true`；没读到的那天四个数都是 null、`symbols` 是空的。`firstBoards` 是其中 `s === 1` 的家数。`marketUp`/`marketDown` 取 `record.totals`。
  - `roundStart(counts, { quietDays = 5 }) => string|null`：这一轮的第一天。从最后一天往回找，遇到连续 `quietDays` 个读到的交易日 `lineUp === 0` 就停；返回那之后第一个 `lineUp > 0` 的日子；整段都没有涨停返回 null。没读到的日子不算安静也不打断。
  - `isLive(counts, { leaderStreakOf }) => boolean`：最近 5 个读到的交易日里有一天够主线（`lineUp >= 5`，或 `lineUp >= 3` 且那天这条线身位最高的至少 3 板），或者最后一个读到的交易日 `lineUp >= 3`。`leaderStreakOf(date)` 由调用方给（那天这条线涨停股里最大的 `s`）。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { belongsTo, countsOf, isLive, roundStart } from "../line-days.mjs";
import { tagKey } from "../line-ledger.mjs";

const up = (reason, s = 1) => ({ s, b: 0, f: 93000, l: 93000, t: "换手板", n: "x", r: reason });
const day = (ups, totals = { up: 60, broken: 10, down: 5 }, reasons = true) => ({ up: ups, broken: [], down: [], totals, truncated: false, ...(reasons ? { reasons: true } : {}) });

test("a limit-up is the line's by a bound tag or by one of the theme's words", () => {
  const belongs = belongsTo({ tagKeys: new Set([tagKey("华为昇腾")]), words: ["量子"] });
  assert.equal(belongs(up("DeepSeek概念+华为昇腾")), true);
  assert.equal(belongs(up("抗量子密码+央企")), true, "a word inside a tag");
  assert.equal(belongs(up("华为 昇腾")), true, "the tag as the ledger keys it");
  assert.equal(belongs(up("白酒")), false);
  assert.equal(belongs({ ...up("x"), r: null }), false);
  assert.equal(belongsTo({ tagKeys: new Set(), words: [] })(up("华为昇腾")), false);
});

test("the days are counted: the line's limit-ups, its first boards, the market's", () => {
  const records = new Map([
    ["2026-11-27", day({ a: up("量子通信"), b: up("白酒"), c: up("稳市") }, { up: 413, broken: 30, down: 0 })],
    ["2026-11-30", day({ a: up("抗量子密码"), b: up("抗量子密码"), c: up("量子科技", 2), d: up("商业航天") }, { up: 221, broken: 20, down: 0 })],
    ["2026-12-01", day({ a: up("抗量子密码") }, { up: 64, broken: 9, down: 16 }, false)],
  ]);
  const counts = countsOf({ dates: ["2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01"], records, belongs: belongsTo({ tagKeys: new Set(), words: ["量子"] }) });
  assert.deepEqual(counts.map((c) => [c.date, c.read, c.lineUp, c.firstBoards, c.marketUp]), [
    ["2026-11-26", false, null, null, null],
    ["2026-11-27", true, 1, 1, 413],
    ["2026-11-30", true, 3, 2, 221],
    ["2026-12-01", false, null, null, null],
  ]);
  assert.deepEqual(counts[2].symbols, ["a", "b", "c"]);
});

test("a round starts after five quiet trading days", () => {
  const c = (lineUp, i) => ({ date: `d${String(i).padStart(2, "0")}`, read: lineUp !== null, lineUp });
  assert.equal(roundStart([3, 0, 0, 0, 0, 0, 1, 4, 0, 2].map(c)), "d06");
  assert.equal(roundStart([3, 0, 0, null, 0, 0, 0, 2].map(c)), "d07", "an unread day is neither quiet nor a break");
  assert.equal(roundStart([2, 0, 0, 1].map(c)), "d00");
  assert.equal(roundStart([0, 0, 0].map(c)), null);
});

test("a line is live when it was a main line in the last five read days or had three limit-ups on the last", () => {
  const c = (lineUp, i) => ({ date: `d${i}`, read: true, lineUp });
  assert.equal(isLive([5, 0, 0, 0, 0].map(c), { leaderStreakOf: () => 1 }), true);
  assert.equal(isLive([5, 0, 0, 0, 0, 0].map(c), { leaderStreakOf: () => 1 }), false, "six days ago");
  assert.equal(isLive([3, 0, 0].map(c), { leaderStreakOf: (d) => (d === "d0" ? 3 : 0) }), true, "three with a three-board leader");
  assert.equal(isLive([3, 0, 0].map(c), { leaderStreakOf: () => 2 }), false);
  assert.equal(isLive([0, 0, 3].map(c), { leaderStreakOf: () => 1 }), true, "three on the last day");
});
```

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/line-days.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `line-days.mjs`** 上面四个函数。`belongsTo` 里对原因先 `reasonTags` 再逐个 `tagKey` 查，查不到再做整串 `includes`。

- [ ] **Step 4: 跑**

Run: `cd frontend && node --test test/line-days.test.mjs && npm run check >/dev/null && echo OK`
Expected: 全过，`OK`。

- [ ] **Step 5: Commit**

```bash
git add frontend/line-days.mjs frontend/test/line-days.test.mjs frontend/package.json
git commit -m "feat(lines): which limit-ups are a line's, counted day by day"
```

---

### Task 5: 起爆日的候选日

**Files:**
- Create: `frontend/line-ignition.mjs`
- Test: `frontend/test/line-ignition.test.mjs`
- Modify: `frontend/package.json`（`check`）

**Interfaces:**
- Consumes: `countsOf` 的结果、`roundStart`（Task 4）。
- Produces:
  - `IGNITION_RULES = Object.freeze({ minUp: 3, jump: 2, max: 3, broadTimes: 2, broadShare: 0.01 })`。这些是起步值，Task 11 重放后可以调，调了要在提交说明里写原因。
  - `ignitionCandidates(counts, rules = IGNITION_RULES) => [{ date, lineUp, firstBoards, marketUp, broad: boolean, why: "first"|"jump" }]`：
    1. 只看这一轮（`roundStart` 起）读到的日子。
    2. 这一轮里第一个 `lineUp >= minUp` 的日子，`why: "first"`。
    3. 之后每个 `lineUp >= minUp` 且 `lineUp > jump × 前一个读到的交易日的 lineUp` 的日子，`why: "jump"`。
    4. 按日期从早到晚，最多 `max` 个。
    5. `broad`：这天 `marketUp >= broadTimes × 这一轮读到的日子 marketUp 的中位数`，而且 `lineUp / marketUp < broadShare`。只是标记，不因此去掉候选。
    6. `broadShare` 起步取 1%：量子科技 11-30 那天全场 221 家，本身就是很热的一天，这条线 4 家占 1.8%，不该被标成普涨；11-27 全场 413 家、这条线 1 家，占 0.24%。
    7. 不看任何价格。没有满 `minUp` 的日子时返回空数组。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { ignitionCandidates } from "../line-ignition.mjs";

const c = ([date, lineUp, marketUp, firstBoards = lineUp]) => ({ date, read: lineUp !== null, lineUp, firstBoards, marketUp, marketDown: 0, symbols: [] });

test("quantum: 11-30 is a candidate, 11-27 (one limit-up on a broad day) is not", () => {
  const counts = [["2026-11-25", 0, 60], ["2026-11-26", 0, 70], ["2026-11-27", 1, 413], ["2026-11-30", 4, 221], ["2026-12-01", 1, 64],
    ["2026-12-02", 0, 50], ["2026-12-03", 14, 90], ["2026-12-04", 6, 40], ["2026-12-07", 7, 55]].map(c);
  assert.deepEqual(ignitionCandidates(counts).map((x) => [x.date, x.lineUp, x.why, x.broad]),
    [["2026-11-30", 4, "first", false], ["2026-12-03", 14, "jump", false]]);
});

test("a line that never has three limit-ups a day has no candidate", () => {
  assert.deepEqual(ignitionCandidates([["d1", 1, 50], ["d2", 2, 50], ["d3", 2, 50]].map(c)), []);
});

test("a first day on a broad market day is marked, not dropped; at most three; unread days are skipped", () => {
  const counts = [["d1", 3, 400], ["d2", null, null], ["d3", 1, 50], ["d4", 4, 50], ["d5", 1, 50], ["d6", 5, 50], ["d7", 1, 50], ["d8", 6, 50]].map(c);
  const got = ignitionCandidates(counts);
  assert.deepEqual(got.map((x) => [x.date, x.why, x.broad]), [["d1", "first", true], ["d4", "jump", false], ["d6", "jump", false]]);
});

test("only this round counts: a burst before five quiet days is not offered", () => {
  const counts = [["d1", 8, 50], ["d2", 0, 50], ["d3", 0, 50], ["d4", 0, 50], ["d5", 0, 50], ["d6", 0, 50], ["d7", 3, 50]].map(c);
  assert.deepEqual(ignitionCandidates(counts).map((x) => x.date), ["d7"]);
});
```

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/line-ignition.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 `line-ignition.mjs`。** 中位数取这一轮读到的日子的 `marketUp`（偶数个取中间两个的平均）。

- [ ] **Step 4: 跑**

Run: `cd frontend && node --test test/line-ignition.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/line-ignition.mjs frontend/test/line-ignition.test.mjs frontend/package.json
git commit -m "feat(lines): candidate ignition days, by the line's own limit-ups and never by price"
```

---

### Task 6: 快讯标题全量存档

**Files:**
- Create: `frontend/flash-archive.mjs`
- Test: `frontend/test/flash-archive.test.mjs`
- Modify: `frontend/package.json`（`check`）

**Interfaces:**
- Produces:
  - `createFlashArchive({ getStore, now = () => new Date(), keepDays = 45 })`，`getStore()` 给缓存目录的存储（`readJson`、`writeJson`、`names`）。
  - `add(entries) => number`：`entries` 是 `fetchFlash` 给的快讯（`{ id, time, title, summary?, url? }`，`time` 是北京时间 `"YYYY-MM-DD HH:MM"`）。每条只留 `{ id, time, title, url }`，标题截到 200 字；按 `time` 的日期落进 `flash-<日期>.json`（`{ v: 1, items: [...] }`，同一个 `id` 只留一条）；返回新加了几条。写不成不抛错。每次 `add` 之后删掉 `keepDays` 天以前的文件：删不了就留着，因为存储没有删除的方法，所以"删"是写成 `{ v: 1, items: [] }`。
  - `find({ dates: string[], words: string[], max = 40 }) => [{ id, time, title, url }]`：这些日期里标题含任何一个词的，按时间从早到晚，最多 `max` 条。`words` 里不是字符串、短于 2 个字的忽略；没有词时返回空。
  - `status() => { days: number, items: number, oldest: string|null }`。
- 这份存档不进消息栏的页面，不含任何"提到了谁"的标注。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createFlashArchive } from "../flash-archive.mjs";

function memoryStore() {
  const files = new Map();
  return { files, readJson: (name, fallback) => (files.has(name) ? structuredClone(files.get(name)) : fallback),
    writeJson: (name, value) => { files.set(name, structuredClone(value)); },
    names: (prefix) => [...files.keys()].filter((name) => name.startsWith(prefix)).sort() };
}
// 真的快讯编号是 "flash:123" 这样的；时间是北京时间到分钟。
const flash = (id, time, title) => ({ id, time, title, summary: "摘要不存", url: `https://example.test/${id}`, text: "正文不存", about: [{ symbol: "sh600000" }] });

test("every flash is kept by its day, once, with its title, time and link only", () => {
  const store = memoryStore();
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z") });
  assert.equal(archive.add([flash("a", "2026-12-14 09:31", "量子大会开幕"), flash("b", "2026-12-15 10:02", "华为昇腾新品发布")]), 2);
  assert.equal(archive.add([flash("a", "2026-12-14 09:31", "量子大会开幕")]), 0);
  assert.deepEqual(store.files.get("flash-2026-12-14.json"), { v: 1, items: [{ id: "a", time: "2026-12-14 09:31", title: "量子大会开幕", url: "https://example.test/a" }] });
  assert.deepEqual(archive.status(), { days: 2, items: 2, oldest: "2026-12-14" });
});

test("find gives the day's titles that name a word, oldest first, capped", () => {
  const store = memoryStore();
  const archive = createFlashArchive({ getStore: () => store, now: () => new Date("2026-12-15T03:00:00Z") });
  archive.add([flash("a", "2026-12-14 14:00", "量子科技午后走强"), flash("b", "2026-12-14 09:31", "量子大会开幕"), flash("c", "2026-12-14 10:00", "白酒走弱"), flash("d", "2026-12-13 20:00", "国盾量子发布操作系统")]);
  assert.deepEqual(archive.find({ dates: ["2026-12-14"], words: ["量子", "x"] }).map((item) => item.id), ["b", "a"]);
  assert.deepEqual(archive.find({ dates: ["2026-12-13", "2026-12-14"], words: ["量子"], max: 2 }).map((item) => item.id), ["d", "b"]);
  assert.deepEqual(archive.find({ dates: ["2026-12-14"], words: [] }), []);
});

test("days older than the keep are emptied; a store that cannot write is not an error", () => {
  const store = memoryStore();
  let clock = new Date("2026-10-20T03:00:00Z");
  const archive = createFlashArchive({ getStore: () => store, now: () => clock, keepDays: 45 });
  archive.add([flash("old", "2026-10-20 10:00", "旧的")]);
  clock = new Date("2026-12-15T03:00:00Z");
  archive.add([flash("new", "2026-12-15 10:00", "新的")]);
  assert.deepEqual(store.files.get("flash-2026-10-20.json"), { v: 1, items: [] });
  const broken = createFlashArchive({ getStore: () => ({ readJson: () => { throw new Error("x"); }, writeJson: () => { throw new Error("x"); }, names: () => [] }) });
  assert.equal(broken.add([flash("a", "2026-12-15 10:00", "标题")]), 0);
  assert.deepEqual(broken.find({ dates: ["2026-12-15"], words: ["标题"] }), []);
});
```

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/flash-archive.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 `flash-archive.mjs`。** 文件名必须过存储的名字规则（`workbench-store.mjs` 里的 `NAME`），`flash-YYYY-MM-DD.json` 是合规的。`time` 不是 `YYYY-MM-DD HH:MM` 开头的条目丢掉。

- [ ] **Step 4: 跑**

Run: `cd frontend && node --test test/flash-archive.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/flash-archive.mjs frontend/test/flash-archive.test.mjs frontend/package.json
git commit -m "feat(news): every flash headline kept for 45 days, apart from the news tab"
```

---

### Task 7: 消息栏服务自己定时拉

**Files:**
- Modify: `frontend/news-service.mjs`
- Modify: `frontend/server.mjs`（`createWorkbenchServer` 加 `autoNews` 选项；`trackedForNews` 加上活着的线；主入口打开 `autoNews`）
- Test: `frontend/test/news.test.mjs`、`frontend/test/server-news-timer.test.mjs`（新）

**Interfaces:**
- Consumes: `createFlashArchive`（Task 6）；`isLive`、`countsOf`、`belongsTo`（Task 4）。
- Produces:
  - `createNewsService({ ..., archive = null, setTimer = setTimeout, clearTimer = clearTimeout })`：
    - 快讯那个来源读回来之后，先把**全部**条目交给 `archive.add`，再照旧筛出提到跟踪对象的。`archive` 没给就不存。
    - `pull() => Promise<void>`：做 `view()` 开头那两步（读设置和跟踪名单、`startRefreshes`），等它们结束，不返回视图。各来源原有的间隔照算，所以连着调两次第二次什么都不问。从不抛错。
    - `start()`：立刻排一次 `pull()`，之后每次 `pull()` 结束再排下一次：交易时段（`getPhase(now()).phase === "mid"`）隔 5 分钟，其余时间隔 30 分钟。周末不特殊处理（`getPhase` 在周末给的不是 `"mid"`，就是 30 分钟）。重复 `start()` 不叠加。
    - `stop()`：取消排着的那一次。
  - `server.mjs`：`autoNews`（默认 false）为真时，`listening` 后 `newsService().start()`，`close` 时 `stop()`。主入口（文件末尾那个 `createWorkbenchServer({...})`）加 `autoNews: true`。
  - `trackedForNews()` 多做一件事：活着的线（最多 8 条，按最近一个读到的交易日的涨停家数从多到少）各自的名字、绑着的标签、最近 3 个读到的交易日里涨停过的股票名（每条线最多 20 个名字）加进 `words`；这些股票的代码加进 `symbols`（`why: "线"`），供公告查询用。读线、读逐日记录出错时整块跳过，不影响原有的名单。

- [ ] **Step 1: 写失败的测试**（加在 `news.test.mjs` 里。下面为了看得清把依赖直接写开了；文件里现成的 `serviceWith({ fetchers, at, phase, files })` 和 `storeOf` 能用就用，`serviceWith` 不收的参数（`archive`、`setTimer`、`clearTimer`、`tracked`）给它加上）

```js
test("every flash read goes to the archive, kept or not", async () => {
  const added = [];
  const service = createNewsService({ cache: memoryCache(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => ({ symbols: [], words: ["量子"], themes: [] }),
    archive: { add: (entries) => { added.push(...entries.map((e) => e.id)); return entries.length; } },
    fetchers: { flash: async () => [{ id: "f1", time: "2026-12-15 10:00", title: "量子大会开幕", summary: "" }, { id: "f2", time: "2026-12-15 10:01", title: "白酒走弱", summary: "" }], announcements: async () => [] } });
  await service.pull();
  assert.deepEqual(added, ["f1", "f2"]);
  assert.deepEqual(service.kept().map((item) => item.id), ["f1"]);
});

test("pull asks nothing a second time inside a source's interval, and never throws", async () => {
  let asks = 0;
  const service = createNewsService({ cache: memoryCache(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => { throw new Error("名单读不了"); },
    fetchers: { flash: async () => { asks += 1; throw new Error("没回应"); }, announcements: async () => [] } });
  await service.pull();
  await service.pull();
  assert.equal(asks, 1);
});

test("the timer pulls at once, then every 5 minutes in the session and every 30 outside it; stop cancels", async () => {
  const delays = [];
  let run = null, phase = "mid", pulls = 0;
  const service = createNewsService({ cache: memoryCache(), store: null, now: () => new Date("2026-12-15T02:00:00Z"),
    tracked: async () => ({ symbols: [], words: [], themes: [] }), getPhase: () => ({ phase }),
    fetchers: { flash: async () => { pulls += 1; return []; }, announcements: async () => [] },
    setTimer: (fn, ms) => { delays.push(ms); run = fn; return delays.length; }, clearTimer: () => { run = null; } });
  service.start();
  service.start();
  assert.deepEqual(delays, [0], "started once");
  await run();
  assert.deepEqual(delays, [0, 300_000]);
  phase = "post";
  await run();
  assert.deepEqual(delays, [0, 300_000, 1_800_000]);
  service.stop();
  assert.equal(run, null);
});
```

`memoryCache()` 指文件里现成的假缓存（`storeOf()`）。

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/news.test.mjs`
Expected: 三个新测试 FAIL。

- [ ] **Step 3: 实现 `news-service.mjs` 的改动。** 定时器回调里 `await pull()` 之后才排下一次，回调自己不抛错。

- [ ] **Step 4: 写服务接线的测试**（`test/server-news-timer.test.mjs`）

```js
test("autoNews starts the news timer when the server listens and stops it when it closes", async () => {
  const calls = [];
  const server = createWorkbenchServer({ autoNews: true, news: { start: () => calls.push("start"), stop: () => calls.push("stop"), view: async () => ({}) } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  assert.deepEqual(calls, ["start"]);
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(calls, ["start", "stop"]);
});

test("without autoNews no timer is started", async () => {
  const calls = [];
  const server = createWorkbenchServer({ news: { start: () => calls.push("start"), stop: () => {}, view: async () => ({}) } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(calls, []);
});
```

`createWorkbenchServer` 已经能从参数收 `news`（和 `themes`、`memory` 一样是注入口）。`trackedForNews` 加线的那一块，测试写在 `server-news-timer.test.mjs` 里：注入假的 `themes`、假的线账本状态和假的逐日记录，经 `GET /api/news` 的 `tracked` 字段核对 `symbols` 里出现了 `why` 含 `"线"` 的那只，而且一条线超过 20 只时只进 20 只。

- [ ] **Step 5: 实现 `server.mjs` 的改动，跑全部测试**

Run: `cd frontend && npm test 2>&1 | grep -E '^# (pass|fail)' && npm run check >/dev/null && echo OK`
Expected: `fail 0`，`OK`。

- [ ] **Step 6: Commit**

```bash
git add frontend/news-service.mjs frontend/server.mjs frontend/test/news.test.mjs frontend/test/server-news-timer.test.mjs
git commit -m "feat(news): the service pulls on its own timer, archives every flash, and follows the live lines"
```

---

### Task 8: 逐日上板表

**Files:**
- Create: `frontend/line-table.mjs`
- Test: `frontend/test/line-table.test.mjs`
- Modify: `frontend/package.json`（`check`）

**Interfaces:**
- Consumes: `daysOf`、`isIdentity`、`roleTone`（`role-tracks.mjs`）；Task 3 的事件（带 `kind`）。
- Produces（纯函数）：
  - `MAX_COLUMNS = 8`、`MAX_ROWS = 40`。
  - `columnsOf(members, events) => member[]`：表的列。`members` 是 `[{ symbol, name, short, days }]`（题材名单的顺序），`events` 是 `eventsOf` 的结果。带身份的（`isIdentity(short)`，或 `short` 是"龙头""领涨"）都进；这一段里有过 `highest` 或 `gainTop` 事件的也进；按名单顺序，最多 8 只。一只都没有时取名单前 3 只。
  - `cellOfTable(day) => { k, ... }`：一格。四种：
    - `{ k: "up", streak, first, last, broken, type: "一字"|"T字"|"换手"|null, turnover, seal }`（`first`/`last` 是 HHMMSS 数字或 null）
    - `{ k: "touch", change }`（碰过板没封住）
    - `{ k: "down", change }`（收在跌停）
    - `{ k: "none", change, volumeTimes }`（没碰板；`volumeTimes` 是当天量除以前一天量，保留一位小数，缺任何一个就是 null）
    - `{ k: "gap" }`（这天什么都不知道）
  - `tableOf({ columns, records, from, dates }) => { from, rows: [{ date, marketUp, marketDown, cells }], gains: [{ symbol, percent }|null] }`：`dates` 是从早到晚的交易日（最后一个是今天）；行从 `from`（没给就是 `dates[0]`）到今天，超过 40 行只留最后 40 行；每行的 `marketUp`/`marketDown` 取那天记录的 `totals`（没有记录是 null）；`cells` 和 `columns` 一一对应，从各列的 `days` 里按日期取，那只没有这一天就是 `{ k: "gap" }`。`gains` 取每列在表的最后一行那天的 `gain`（那只没有这一天，或者没有涨幅，是 null）。
  - `alertsOf({ members, live, fresh }) => [{ kind: "dragonBroke"|"dragonDown"|"gainTopChanged"|"highestChanged", text }]`：盘中提醒。`fresh` 为 false（今天的行情不是当天的）时返回空。
    - `dragonBroke`：`roleTone(short) !== "plain"` 的成员昨天封板、今天没封。文字：`"<名字>（<身份>）昨天 <n> 板，今天还没封板。"`（`live` 为 false 时是"今天断板。"）
    - `dragonDown`：同样的成员今天收在跌停或盘中到过跌停。文字：`"<名字>（<身份>）今天跌停。"` / `"…今天盘中跌停过。"`
    - `gainTopChanged`：今天 `gain` 最大的成员和昨天 `gain` 最大的不是同一只（两天都要至少两只有 `gain`，且第一名严格大于第二名）。文字：`"起爆以来涨幅第一从<甲>换成了<乙>。"`
    - `highestChanged`：今天封板的成员里板数最高的那只（并列时不出）和昨天的不是同一只，而且昨天那只今天没封板。文字：`"身位最高从<甲>换成了<乙>。"`
    - 同一只的 `dragonDown` 出了就不再出它的 `dragonBroke`。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { alertsOf, cellOfTable, columnsOf, tableOf } from "../line-table.mjs";

const day = (date, over = {}) => ({ date, known: true, sealed: false, one: false, touched: false, down: false, downIntraday: false,
  first: null, last: null, broken: null, streak: 0, previousStreak: 0, change: 0, volume: 1000, previousVolume: 1000, gain: null, turnover: null, seal: null, ...over });
const sealed = (date, streak, over = {}) => day(date, { sealed: true, streak, previousStreak: streak - 1, first: 93000, last: 93000, broken: 0, change: 10, ...over });

test("a cell says what the day was", () => {
  assert.deepEqual(cellOfTable(sealed("d", 3, { first: 93400, last: 134300, broken: 6, turnover: 19.2, seal: 8.7e6 })),
    { k: "up", streak: 3, first: 93400, last: 134300, broken: 6, type: null, turnover: 19.2, seal: 8.7e6 });
  assert.equal(cellOfTable(sealed("d", 2, { one: true })).type, "一字");
  assert.deepEqual(cellOfTable(day("d", { touched: true, change: 3.1 })), { k: "touch", change: 3.1 });
  assert.deepEqual(cellOfTable(day("d", { down: true, change: -10 })), { k: "down", change: -10 });
  assert.deepEqual(cellOfTable(day("d", { change: -1.3, volume: 2500, previousVolume: 1000 })), { k: "none", change: -1.3, volumeTimes: 2.5 });
  assert.equal(cellOfTable(day("d", { change: 1, previousVolume: null })).volumeTimes, null);
  assert.deepEqual(cellOfTable(day("d", { known: false })), { k: "gap" });
});

test("the columns are the stocks with an identity and those that were highest or first by gain, eight at most", () => {
  const m = (symbol, short) => ({ symbol, name: symbol, short, days: [] });
  const members = [m("a", "总龙"), m("b", ""), m("c", "跟风"), m("d", ""), m("e", "")];
  const events = new Map([["b", [{ kind: "highest" }]], ["d", [{ kind: "firstBoard" }]], ["e", [{ kind: "gainTop" }]]]);
  assert.deepEqual(columnsOf(members, events).map((x) => x.symbol), ["a", "b", "c", "e"]);
  assert.deepEqual(columnsOf([m("x", ""), m("y", ""), m("z", ""), m("w", "")], new Map()).map((x) => x.symbol), ["x", "y", "z"]);
  const many = Array.from({ length: 12 }, (_, i) => m(`s${i}`, "跟风"));
  assert.equal(columnsOf(many, new Map()).length, 8);
});

test("the table runs from the ignition day to today, with the market's counts, forty rows at most", () => {
  const dates = ["2026-11-27", "2026-11-30", "2026-12-01"];
  const columns = [{ symbol: "a", name: "电科网安", short: "总龙", days: [day(dates[0], { change: 9.2 }), sealed(dates[1], 1, { gain: 10 }), day(dates[2], { change: -1.3, gain: 8.6 })] },
    { symbol: "b", name: "格尔软件", short: "", days: [sealed(dates[1], 1, { gain: 10 })] }];
  const records = new Map([[dates[1], { totals: { up: 221, broken: 20, down: 0 } }], [dates[2], { totals: { up: 64, broken: 9, down: 16 } }]]);
  const table = tableOf({ columns, records, from: "2026-11-30", dates });
  assert.equal(table.from, "2026-11-30");
  assert.deepEqual(table.rows.map((row) => [row.date, row.marketUp, row.marketDown, row.cells.map((cell) => cell.k)]),
    [["2026-11-30", 221, 0, ["up", "up"]], ["2026-12-01", 64, 16, ["none", "gap"]]]);
  assert.deepEqual(table.gains, [{ symbol: "a", percent: 8.6 }, null]);
  const long = Array.from({ length: 50 }, (_, i) => `d${String(i).padStart(2, "0")}`);
  assert.equal(tableOf({ columns: [], records: new Map(), dates: long }).rows.length, 40);
  assert.equal(tableOf({ columns: [], records: new Map(), dates: long }).rows[0].date, "d10");
});

test("alerts: a dragon that did not seal or hit the limit-down, and a change at the top; none on a stale day", () => {
  const dragon = { symbol: "a", name: "电科网安", short: "总龙", days: [sealed("d1", 5, { gain: 110 }), day("d2", { down: true, change: -10, gain: 89 })] };
  const other = { symbol: "b", name: "东信和平", short: "补涨龙", days: [sealed("d1", 3, { gain: 60 }), sealed("d2", 4, { gain: 95 })] };
  const got = alertsOf({ members: [dragon, other], live: false, fresh: true });
  assert.deepEqual(got.map((x) => x.kind), ["dragonDown", "gainTopChanged", "highestChanged"]);
  assert.equal(got[0].text, "电科网安（总龙）今天跌停。");
  assert.equal(got[1].text, "起爆以来涨幅第一从电科网安换成了东信和平。");
  assert.deepEqual(alertsOf({ members: [dragon, other], live: false, fresh: false }), []);
  const waiting = { ...dragon, days: [sealed("d1", 5), day("d2", { change: 2 })] };
  assert.equal(alertsOf({ members: [waiting], live: true, fresh: true })[0].text, "电科网安（总龙）昨天 5 板，今天还没封板。");
  const plain = { symbol: "c", name: "某股", short: "跟风", days: [sealed("d1", 2), day("d2", { down: true })] };
  assert.deepEqual(alertsOf({ members: [plain], live: false, fresh: true }), []);
});
```

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/line-table.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 `line-table.mjs`。** `type`：`day.one` 是"一字"；否则看 `day.boardType`（Task 3 没加这个键的话，在 `daysOf` 里一并加 `boardType`：记录的 `t` 或涨停池的 `boardType`），"T字板"给"T字"，"换手板"给"换手"，别的 null。

- [ ] **Step 4: 跑**

Run: `cd frontend && node --test test/line-table.test.mjs test/role-tracks.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/line-table.mjs frontend/test/line-table.test.mjs frontend/role-tracks.mjs frontend/test/role-tracks.test.mjs frontend/package.json
git commit -m "feat(lines): the day-by-day board table, its columns, and the session's alerts"
```

---

### Task 9: 行情栏的数据带上表、候选日、提醒

**Files:**
- Modify: `frontend/market-board-service.mjs`
- Modify: `frontend/server.mjs`（给 `createMarketBoardService` 传 `lineOf` 和 `headlines`）
- Test: `frontend/test/market-board.test.mjs`

**Interfaces:**
- Consumes: Task 3、4、5、6、8 的全部产出；线的账本状态（`lineService().state()`：`state.themes` 是题材编号到 `{ lineId, owner }`，`state.tags` 的值是 `{ tag, lineId }`；`lineOf(state, lineId)` 跟着并线走到留下的那条）。
- Produces:
  - `createMarketBoardService({ ..., lineOf = null, headlines = null, tableDays = 40 })`：
    - `lineOf(themeId) => { id, name, tagKeys: Set<string>, tags: string[] } | null`：这个题材挂的线和它的标签。`server.mjs` 用账本状态实现；读不了返回 null。
    - `headlines({ dates, words, max }) => [{ time, title, url }]`：`server.mjs` 接到快讯存档的 `find`。
  - 逐日记录的回补范围从 11 天加到 `tableDays` 天：`readDays` 里 `dayBook.fill` 的日期改成 `previousTradingDates(today, tableDays - 1)` 加今天（今天没收完不问）。轨迹那 11 格照旧只画 11 天。
  - "名单外同题材涨停"的词：`outsideOf` 的 `words` 改成题材的 `reasonWords` 加上线的 `tags`（去重）。
  - 每个题材（`snapshot().themes[i]`）多这些键。没有交易日历（`window` 是 null）时都是 null 或空：
    - `line: { id, name } | null`
    - `leadBy: "owner" | "rule" | null`：规则里用到"谁是总龙"时取的是谁定的。名单里有 `short === "总龙"` 的是 `"owner"`；没有就用今天（盘中）或最近一个收盘日这条题材涨停股里身位最高的、并列取起爆以来涨幅大的，是 `"rule"`；都取不到是 null。（"模型上一份答案提的"留给 2B，届时插在两者之间。）`lead: { symbol, name } | null` 是取到的那只。
    - `table`：`tableOf` 的结果，`from` 是题材的起爆日；没有起爆日就用这条题材这一轮的第一天（`roundStart`）；再没有就用 11 天窗口的第一天。列是 `columnsOf`，每列给 `{ symbol, name, short }`。表里用到的 `days` 要按 `tableDays` 天的窗口另算一遍 `daysOf`（轨迹那份只有 11 天）。
    - `candidates`：题材**没有**起爆日时是 `ignitionCandidates` 的结果，每个候选日再带 `headlines`（那天和之前 3 个自然日里，标题含线名、线的标签、题材关键词、当天这条线涨停股名字之一的快讯，最多 5 条，每条 `{ time, title, url }`）；题材有起爆日时是 `[]`。`candidatesNote`：没有候选时的一句话，三种："这个题材还没有关键词和标签，数不出它自己的涨停。"/"逐日记录还在回补，已补到 <最早的日期>。"/"这一轮还没有哪天涨停满 3 家。"；有候选或已有起爆日时是 null。
    - `alerts`：`alertsOf` 的结果。`fresh` 取"今天的涨停池是今天的，或者至少一只成员的今天报价是当天的"。原来的 `alert` 键留着不动（页面还在用）。
  - 成员的 `events` 已经带 `kind` 和 `id`（Task 3），这里不用再动。

- [ ] **Step 1: 写失败的测试**（`market-board.test.mjs`。文件里造服务的帮手叫 `build(overrides)`；下面的 `setup({ themes, records, now, headlines, lineOf, onFill })` 是在它上面包一层的新帮手，写在测试文件里：把 `records` 包成假 `dayBook`（`days()` 返回它，`fill(dates)` 调 `onFill`），`now` 定住时钟，其余原样传给 `build`）

```js
test("a theme without an ignition day is given candidate days with the day's headlines, and a table from its round's first day", async () => {
  // 题材"量子科技"：reasonWords ["量子"]，没有 ignition；逐日记录 11-27（1 家带量子、全场 413）、11-30（4 家）、12-01（1 家）…到 12-14。
  const asked = [];
  const { service } = setup({ themes: [QUANTUM_NO_IGNITION], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z",
    headlines: (query) => { asked.push(query); return [{ time: "2026-11-29 20:00", title: "抗量子密码研究组成立", url: "https://example.test/1" }]; } });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates.map((c) => [c.date, c.lineUp, c.why]), [["2026-11-30", 4, "first"], ["2026-12-03", 14, "jump"]]);
  assert.equal(theme.candidates[0].headlines[0].title, "抗量子密码研究组成立");
  assert.deepEqual(asked[0].dates, ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]);
  assert.ok(asked[0].words.includes("量子"));
  assert.equal(theme.candidatesNote, null);
  assert.equal(theme.table.from, "2026-11-27", "the round's first day: the first limit-up after five quiet days");
});

test("a theme with an ignition day has no candidates, and its table starts on that day", async () => {
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, ignition: { date: "2026-11-30", driver: "抗量子密码" } }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates, []);
  assert.equal(theme.table.from, "2026-11-30");
  assert.equal(theme.table.rows.at(-1).date, "2026-12-14");
  assert.deepEqual(theme.table.columns[0], { symbol: "sz002268", name: "电科网安", short: "总龙" });
  assert.deepEqual([theme.leadBy, theme.lead.name], ["owner", "电科网安"]);
});

test("a theme with no words and no line tags cannot count its own limit-ups, and says so", async () => {
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, reasonWords: undefined }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.candidates, []);
  assert.equal(theme.candidatesNote, "这个题材还没有关键词和标签，数不出它自己的涨停。");
});

test("the line's tags count as the theme's words; the days are filled forty back", async () => {
  const filled = [];
  const { service } = setup({ themes: [{ ...QUANTUM_NO_IGNITION, reasonWords: undefined }], records: QUANTUM_RECORDS, now: "2026-12-14T07:30:00Z",
    lineOf: () => ({ id: "L1", name: "量子科技", tagKeys: new Set(["抗量子密码"]), tags: ["抗量子密码"] }), onFill: (dates) => filled.push(dates) });
  const theme = (await service.snapshot()).themes[0];
  assert.deepEqual(theme.line, { id: "L1", name: "量子科技" });
  assert.equal(theme.candidates[0].date, "2026-11-30");
  assert.equal(filled[0].length, 40);
});

test("with no identity set the lead is the rule's: the highest board, and it is said to be the rule's", async () => {
  const { service } = setup({ themes: [AUTO_THEME], records: AUTO_RECORDS, now: "2026-12-14T07:30:00Z" });
  const theme = (await service.snapshot()).themes[0];
  assert.equal(theme.leadBy, "rule");
});

test("alerts are given only when today's facts are today's", async () => {
  const fresh = await snapshotOf({ poolDate: "2026-12-15", now: "2026-12-15T03:00:00Z" });   // 盘中，总龙今天没封板
  assert.equal(fresh.themes[0].alerts[0].kind, "dragonBroke");
  const stale = await snapshotOf({ poolDate: "2026-12-14", quotesStale: true, now: "2026-12-15T01:20:00Z" });
  assert.deepEqual(stale.themes[0].alerts, []);
});
```

样例常量（`QUANTUM_NO_IGNITION`、`QUANTUM_RECORDS`、`AUTO_THEME`、`AUTO_RECORDS`、`snapshotOf`）写在测试文件里：量子科技的逐日记录照 Task 5 测试里那几天的家数造（每天几只带"量子"的涨停、全场家数），成员至少有电科网安（`role: "总龙"`）、格尔软件、吉大正元。`snapshotOf({ poolDate, quotesStale, now })` 同样是新帮手：造一个总龙昨天封板、今天没封的题材，`poolDate` 定假涨停池的日期，`quotesStale` 为真时报价的 `quality` 给 `"stale"`。

- [ ] **Step 2: 跑，确认失败**

Run: `cd frontend && node --test test/market-board.test.mjs`
Expected: 新测试 FAIL。

- [ ] **Step 3: 实现。** 要点：
  - `tableDays` 天的日期只算一次；`countsOf` 用 `belongsTo({ tagKeys: line?.tagKeys ?? new Set(), words: reasonWords })`。
  - 候选日的 `headlines` 查询：`dates` 是候选日和它之前 3 个自然日（不是交易日，周末的消息也要）；`words` 去重后传。`headlines` 没注入或抛错时，候选日的 `headlines` 是 `[]`。
  - 快照不能因为这几样变慢到超时：都是内存里的计算，不新增任何等待；`headlines` 是同步的。
  - `server.mjs` 里 `lineOf` 的实现：`state.themes.get(themeId)` → `lineOf(state, link.lineId)` → 收集 `state.tags` 里归这条线的标签（`tagKey` 作键）。整个包在 try 里，出错返回 null。

- [ ] **Step 4: 跑全部测试**

Run: `cd frontend && npm test 2>&1 | grep -E '^# (pass|fail)' && npm run check >/dev/null && echo OK`
Expected: `fail 0`，`OK`。

- [ ] **Step 5: Commit**

```bash
git add frontend/market-board-service.mjs frontend/server.mjs frontend/test/market-board.test.mjs
git commit -m "feat(market): each theme carries its board table, candidate ignition days, the rule's lead and the session's alerts"
```

---

### Task 10: 页面（先出画布稿，所有者看过再做）

**前置：** 这一步开工前，先在 Claude Design 画布上出一稿（题材展开后：提醒、起爆那两行或候选日、逐日表、每只一行），给所有者看过。画布地址和做法见记忆 `workbench-design-canvas`。没看过不做这一步；前九个任务不受影响，数据已经在接口里。

**Files:**
- Modify: `frontend/market-page.js`（`themeBlock`、`ignitionLines` 附近）
- Modify: `frontend/workbench.css`（表的样式）
- Test: `frontend/test/market-page.test.mjs`

**Interfaces:**
- Consumes: Task 9 的 `table`、`candidates`、`candidatesNote`、`alerts`、`lead`、`leadBy`；现有的 `PUT /api/themes/<id>`（带 `ignition: { date, driver }`，其余键省略即保留）。
- Produces（页面行为，文字以画布定稿为准，下面是必须有的内容）：
  - 提醒：`alerts` 每条一行，放在题材名下面、起爆那两行上面。
  - 起爆：有起爆日时照旧显示。没有时显示"起爆日还没定"，下面每个候选日一行：`"11-30　这条线涨停 4 家（首板 3 家），全场 221 家"`，`broad` 为真时加"（这天全场普涨）"；点开一个候选日，显示它的快讯标题（最多 5 条，带原链接）、一个填"当天的驱动"的输入框和"定为起爆日"按钮。驱动没填不能提交。提交走 `PUT /api/themes/<id>`，成功后重新取数。
  - 没有候选时显示 `candidatesNote`。
  - 逐日表：日期一行、股票一列，第一列是"全场涨停/跌停"。格子的文字：
    - 涨停：`"3板 09:34 炸6 13:43"`（没炸过是 `"首板 09:32 一次封死"`；一字是 `"2板 一字"`）；有换手时第二行小字 `"换手 19.2%"`。
    - 碰板没封住：`"炸板 +3.1%"`；跌停：`"跌停"`；没碰板：`"−1.3%"`，量是前一天 2 倍以上时加 `"量 2.5 倍"`；不知道：空。
    - 最后一行"起爆以来"，各列的涨幅；没有的列空着。
  - `leadBy === "rule"` 时，表头那只的名字旁标"领涨（规则认的）"。
  - 表超出宽度时横向滚动，不撑破页面。
  - 页面上不出现英文键名和"null"。

- [ ] **Step 1: 画布出稿，所有者确认。** 把确认时的原话记进提交说明。

- [ ] **Step 2: 写失败的测试**（`market-page.test.mjs`。文件里现成的是 `fixture(t, handler)`、`rolesBoard()` 和 `member(...)`；下面的 `pageWith({ themes })`、`themeWith(extra)` 是新帮手：`themeWith` 在 `rolesBoard()` 的那个题材上盖 `extra`，`pageWith` 用 `fixture` 起一页并等它取完数，返回 `{ page, click }`）

```js
test("a theme without an ignition day lists its candidate days; one opens to its headlines and a driver box", () => {
  const g = pageWith({ themes: [themeWith({ ignition: null, candidates: [{ date: "2026-11-30", lineUp: 4, firstBoards: 3, marketUp: 221, broad: false, why: "first",
    headlines: [{ time: "2026-11-29 20:00", title: "抗量子密码研究组成立", url: "https://example.test/1" }] }] })] });
  const html = g.page.render();
  assert.match(html, /起爆日还没定/);
  assert.match(html, /11-30　这条线涨停 4 家（首板 3 家），全场 221 家/);
  g.click('[data-candidate="2026-11-30"]');
  const open = g.page.render();
  assert.match(open, /抗量子密码研究组成立/);
  assert.match(open, /<input[^>]+data-driver/);
  assert.match(open, /<button[^>]+disabled[^>]*>定为起爆日<\/button>/);
});

test("the board table words each cell", () => {
  const g = pageWith({ themes: [themeWith({ table: { from: "2026-11-30", columns: [{ symbol: "sz002268", name: "电科网安", short: "总龙" }],
    rows: [{ date: "2026-12-09", marketUp: 62, marketDown: 4, cells: [{ k: "up", streak: 5, first: 93400, last: 134300, broken: 6, type: "换手", turnover: 19.2, seal: 1e8 }] },
           { date: "2026-12-10", marketUp: 40, marketDown: 9, cells: [{ k: "none", change: 1.2, volumeTimes: 2.5 }] }],
    gains: [{ symbol: "sz002268", percent: 110 }] } })] });
  const html = g.page.render();
  assert.match(html, /5板 09:34 炸6 13:43/);
  assert.match(html, /换手 19\.2%/);
  assert.match(html, /\+1\.2%[^<]*量 2\.5 倍/);
  assert.match(html, /62 \/ 4/);
  assert.match(html, /起爆以来[\s\S]*\+110/);
  assert.doesNotMatch(html, /null|undefined/);
});

test("alerts sit above the ignition lines; the rule's lead is marked as the rule's", () => {
  const g = pageWith({ themes: [themeWith({ alerts: [{ kind: "dragonDown", text: "电科网安（总龙）今天跌停。" }], leadBy: "rule", lead: { symbol: "sz002268", name: "电科网安" } })] });
  const html = g.page.render();
  assert.ok(html.indexOf("电科网安（总龙）今天跌停。") < html.indexOf("起爆"));
  assert.match(html, /领涨（规则认的）/);
});
```

- [ ] **Step 3: 跑，确认失败；实现；再跑通过**

Run: `cd frontend && node --test test/market-page.test.mjs`
Expected: 先 FAIL，实现后 PASS。

- [ ] **Step 4: 隔离副本里开起来看**（做法见记忆 `workbench-isolated-verify`：自己的数据目录、`coreSectors` 和 `readDailyBars` 打桩、不碰 4174、不打腾讯日线）。看三样：有起爆日的题材出表；没起爆日的题材出候选日，点开能填驱动；窄窗口下表横向滚动。截图留给所有者。

- [ ] **Step 5: Commit**

```bash
git add frontend/market-page.js frontend/workbench.css frontend/test/market-page.test.mjs
git commit -m "feat(market): the board table, candidate ignition days and the session's alerts on the theme"
```

---

### Task 11: 拿本机的逐日记录重放候选日（验收）

**Files:**
- Create: `frontend/scripts/replay-ignition.mjs`
- Test: `frontend/test/replay-ignition.test.mjs`
- Modify: `frontend/package.json`（`check`）

**Interfaces:**
- Consumes: `countsOf`、`belongsTo`、`roundStart`（Task 4）、`ignitionCandidates`（Task 5）。
- Produces:
  - `replay({ records: Map, dates: string[], words: string[], tagKeys?: Set }) => { counts, candidates, roundStart }`（导出，给测试用）。
  - 命令行：`node scripts/replay-ignition.mjs --days <role-days.json 的路径> --words 量子,抗量子密码 [--from 2026-11-20]`。只读文件，不联网，不写任何东西。打印每天一行（日期、这条线涨停几家、首板几家、全场涨停几家）和候选日。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { replay } from "../scripts/replay-ignition.mjs";

test("replay counts a line's days off the kept records and offers its candidates", () => {
  const up = (r) => ({ s: 1, b: 0, f: 93000, l: 93000, t: null, n: "x", r });
  const rec = (ups, marketUp) => ({ up: Object.fromEntries(ups.map((r, i) => [`s${i}`, up(r)])), broken: [], down: [], totals: { up: marketUp, broken: 0, down: 0 }, truncated: false, reasons: true });
  const records = new Map([["2026-11-27", rec(["量子通信", "白酒"], 413)], ["2026-11-30", rec(["抗量子密码", "抗量子密码", "量子科技", "抗量子密码"], 221)]]);
  const out = replay({ records, dates: ["2026-11-27", "2026-11-30"], words: ["量子"] });
  assert.deepEqual(out.counts.map((c) => [c.date, c.lineUp]), [["2026-11-27", 1], ["2026-11-30", 4]]);
  assert.deepEqual(out.candidates.map((c) => c.date), ["2026-11-30"]);
});
```

- [ ] **Step 2: 跑，确认失败；实现；通过**

Run: `cd frontend && node --test test/replay-ignition.test.mjs`
Expected: 先 FAIL，后 PASS。脚本被 `import` 时不能执行命令行那一段（用 `import.meta.url` 和 `process.argv[1]` 比，照 `scripts/replay-lines.mjs` 的写法）。

- [ ] **Step 3: 在真实记录上跑（人工验收，不是自动测试）。** 前提：常驻服务已经带着 Task 2、Task 9 的代码跑过一阵，逐日记录补到了 11-27 以前（40 天）。这一步只读 `~/.lunhui/workbench-cache/role-days.json`，不问任何行情源。

Run: `cd frontend && node scripts/replay-ignition.mjs --days ~/.lunhui/workbench-cache/role-days.json --words 量子`
Expected: 候选日里有 2026-11-30，没有 2026-11-27。

再挑两条别的线各跑一次（词从 `GET /api/lines` 里那条线的标签取）。把三次的输出、记录覆盖了哪些天、有没有哪天没读到，原样写进 `docs/superpowers/plans/2026-12-15-stage2a-replay-result.md`。结果和预期不符时不调门槛凑数：先把输出交给所有者看。记录还没补到 11-27 时，这一步写明"等回补"，不算完成。

- [ ] **Step 4: Commit**

```bash
git add frontend/scripts/replay-ignition.mjs frontend/test/replay-ignition.test.mjs frontend/package.json docs/superpowers/plans/2026-12-15-stage2a-replay-result.md
git commit -m "feat(lines): replay a line's candidate ignition days off the kept records"
```

---

## 做完之后

- `README.md` 的"收盘后自动复盘""消息"两节各补一段：服务自己定时拉消息（间隔、周末也拉）、快讯全量存档在哪和留多久、逐日记录多存了什么、起爆日候选怎么挑。大白话，和周围的写法一致。和最后一个任务一起提交，或者单独一个 `docs:` 提交。
- 上线要重启常驻服务（新的浏览器文件没有；`market-page.js` 是已有文件）。重启后第一轮会把逐日记录从 11 天补到 40 天，并给旧日子补换手和封单：同花顺的闸一分钟 3 次，逐日记录自己隔 30 秒问一次，全部补完大约一个多小时，期间行情栏照常用。
- 这份计划做完，接着写 2B（模型出答案）。2B 要用的东西都在这里定了：事件的 `id`、候选日的形状、快讯存档的 `find`、表的形状、`leadBy` 里留给"模型上一份答案"的位置。
