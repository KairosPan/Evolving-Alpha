# 工作台五栏·第一段（新外壳、行情、持仓）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把工作台换成五个一级栏的新外壳，做出以题材和龙头为主的行情栏和手工记成交的持仓栏，删掉旧的合成演示页，现有的行情、板块龙头、周期研判、AI 分析一个不少。

**Architecture:** 沿用现有做法：`server.mjs` 提供本机同源接口，界面模块是"工厂函数返回 `{render() -> HTML 字符串, setActive(bool)}`、在 document 上按 `data-*` 委托事件"的原生 JS。新增一层本机数据目录（成交记录、自选、题材名单），服务端新增持仓、题材、题材板、涨停榜四个服务；界面新增外壳、行情页、持仓页、进化页四个模块，旧的 `app.js` 外壳、`market-ui.js`、`data.js`、`styles.css` 在最后一个任务里一次换掉。

**Tech Stack:** Node ≥ 22，原生 ES 模块，无构建，无新依赖；`node --test`；行情用现有的腾讯和东方财富适配层，新增东方财富涨停池一个接口。

**Spec:** `docs/superpowers/specs/2026-12-04-workbench-five-tabs-design.md`。本计划实现其 5.11 节的第一段，依据主要是 5.1、5.3、5.6、5.9、5.10 节。视觉以 Claude 设计画布 <https://claude.ai/artifact/4vHShK7eSRGueKCDwH6xmk> 的"行情""持仓"两个画板为准。

**不在本计划内（后两份计划做）：** 模式栏和纠错、进化栏的"今天"和"改动"、合成演练、和引擎分支合并（第二份）；消息栏、公告的"注意"标记（第三份）。因此本段里：顶栏的当前模式显示"模式未接入"；行情栏没有信号股和偏离提醒；持仓全部算"自己买的"，提醒只有"今天买的，明天才能卖"。

**和设计文档不一样的两处：** ① 文档把"搬周期研判和 AI 分析"放在第二段，这里提前到第一段，否则换了外壳之后这两个功能没有入口。② 文档第 0 步要和引擎分支合并，这里挪到第二份计划，因为第一段不依赖引擎。

## Global Constraints

- Node ≥ 22；不引入构建步骤；`package.json` 不新增依赖。
- 服务只监听 `127.0.0.1`；现有的 Host 校验保留。
- 所有新增写接口：只接受同源请求（`Origin` 等于 `http://<host>`，`Sec-Fetch-Site` 不是 `cross-site`），`Content-Type: application/json`，请求头 `X-Workbench-Token` 等于本进程令牌，请求体不超过 4096 字节，带 `opId`（UUID）防重复。
- 数据目录默认 `~/.lunhui/workbench/`，环境变量 `LUNHUI_WORKBENCH_DATA` 可改。目录权限 `0o700`，文件 `0o600`。**任何 GET 请求都不写盘。测试一律用临时目录，绝不碰真实目录。**
- 持仓的数量、成本、成交记录、现金不出现在任何对外请求里，也不进 AI 分析的输入。证券代码可以随行情请求发出。
- 不下单，不连券商，不保存任何账号密码。
- 提醒只来自三处（打法规则、交易所规则、标了"注意"的公告）；本段只有交易所规则这一条。
- 对外行情请求：超时 7000 毫秒，每个缓存窗口最多一次请求，失败后页面上写明，不悄悄少数据。
- 证券代码格式：小写前缀加 6 位数字，如 `sz002242`。可报价的范围是四个指数加 `/^(sh(60|68)\d{4}|sz(00|30)\d{4})$/`；自选和 AI 分析仍然只允许主板 `/^(sh60\d{4}|sz00\d{4})$/`。
- 颜色令牌（浅色）：`--bg:#ffffff; --band:#f1f3f8; --ink:#12151a; --ink2:#5b6472; --ink3:#677080; --line:#e6e9ef; --accent:#2748e0; --on-accent:#ffffff; --on-accent2:#cfd8ff; --up:#d43c3c; --down:#12804c; --warn:#8a5600; --warn-bg:#fdf3dc`。深色：`--bg:#0f1216; --band:#181c24; --ink:#eef1f5; --ink2:#a3acb9; --ink3:#8a93a1; --line:#272d38; --accent:#7d97ff; --on-accent:#0b1020; --on-accent2:#1d2a5c; --up:#ff6b6b; --down:#3ecf8e; --warn:#f0bd5c; --warn-bg:#2b2413`。涨红跌绿。数字用 `"DIN Alternate","Bahnschrift","Roboto Condensed"` 加等宽数字。
- 界面文字用大白话。不出现"模拟研究""合成演示"这类旧外壳的字样。不要米色底、衬线标题、全大写小标签、链接后加箭头。
- 每个任务结束时 `cd frontend && npm run check && npm test` 全绿。

## Review Focus

1. **重复点"记下"或网络重试** → 同一个 `opId` 只记一笔。任务 4、14 各有一条测试。
2. **行情源拿不到（腾讯封过本机 IP）** → 持仓页照样显示数量和成本，盈亏写"行情暂时拿不到，盈亏先不算"，不是整页报错。任务 4、14。
3. **补记过去的卖出、撤销一笔后面卖出依赖的买入** → 拒绝并说明原因，账不能算出负持仓。任务 3。
4. **2027-01-01 以后日历缺失** → 时段显示"日历缺失"并按盘后处理；记成交照常能用，只是不再校验"是不是交易日"。任务 2、3。
5. **涨停池返回空、结构变了、超时** → "今天最强的"显示"涨停池暂时拿不到"，"我关注的"不受影响，页面不报错。任务 9、12。

## 文件结构

| 文件 | 新建/改 | 职责 |
|---|---|---|
| `frontend/workbench-store.mjs` | 新建 | 数据目录解析，JSON 原子写，JSONL 追加和读取 |
| `frontend/market-calendar.mjs` | 改 | 新增 `isKnownTradingDate`、`tradingDaysBetween`、`getWorkbenchPhase`；有公告时补 2027 年 |
| `frontend/trades-ledger.mjs` | 新建 | 纯函数：校验一笔记录，把记录折叠成持仓和现金 |
| `frontend/holdings-service.mjs` | 新建 | 记期初、记成交、撤销（幂等），给出带报价的持仓视图 |
| `frontend/market-service.mjs` | 改 | 新增 `validateQuoteSymbols` 和 `quotes()`，`snapshot()` 不变 |
| `frontend/watchlist-service.mjs` | 新建 | 自选存到数据目录 |
| `frontend/themes-service.mjs` | 新建 | 题材名单存到数据目录，首次用 `CORE_GROUPS` 做种子 |
| `frontend/core-sector-service.mjs` | 改 | `groups` 可以是函数，名单改了之后下一次取数生效 |
| `frontend/streak.mjs` | 新建 | 从收盘价序列推连板数和文字 |
| `frontend/limit-up-provider.mjs` | 新建 | 东方财富涨停池取数和解析 |
| `frontend/strongest-service.mjs` | 新建 | 按行业分组、按涨停家数排，带缓存和失败状态 |
| `frontend/market-board-service.mjs` | 新建 | 把题材、板块日线、实时报价、持仓、自选拼成行情栏要的一份数据 |
| `frontend/server.mjs` | 改 | 写接口校验、新路由、静态白名单 |
| `frontend/workbench.css` | 新建 | 新令牌、外壳、新页面的样式 |
| `frontend/legacy-modules.css` | 新建 | 从旧 `styles.css` 里搬来的板块、周期研判、AI 分析样式，旧变量指到新令牌 |
| `frontend/market-page.js` | 新建 | 行情栏 |
| `frontend/theme-editor.js` | 新建 | 编辑题材的对话框 |
| `frontend/holdings-page.js` | 新建 | 持仓栏 |
| `frontend/evolution-page.js` | 新建 | 进化栏：四个子页，其中周期研判和 AI 分析挂现有模块 |
| `frontend/analysis-ui.js` | 改 | 去掉指向旧演示模式的链接和文字 |
| `frontend/shell-ui.js` | 新建 | 顶栏、路由、占位页的纯渲染函数 |
| `frontend/app.js`、`frontend/index.html` | 重写 | 新外壳的启动代码 |
| `frontend/data.js`、`frontend/market-ui.js`、`frontend/styles.css` | 删除 | 旧外壳和合成演示 |
| `frontend/test/*.test.mjs` | 新建若干 | 每个新模块一份 |

界面测试沿用 `test/core-sector-ui.test.mjs` 的写法：用 `Object.defineProperty` 换掉 `globalThis.document`（只需 `addEventListener`、`querySelector`）和 `globalThis.fetch`，在 `t.after` 里还原，对 `render()` 的字符串做 `assert.match`。路由测试沿用 `test/core-sector-route.test.mjs`：`createWorkbenchServer({...假服务})` 监听临时端口，用真 `fetch` 打 `127.0.0.1`。

---

### Task 0: 基线提交和工作分支

**Files:** 不新建文件。

- [ ] **Step 1: 请所有者确认。** 说明要把 `frontend/` 里现有的未提交改动（16 个改动文件、13 个新文件）原样提交成一个基线提交，再提交设计文档和本计划。没有得到明确同意就停在这里。

- [ ] **Step 2: 记下基线测试数**

Run: `cd frontend && npm run check && npm test 2>&1 | tail -8`
Expected: 全部通过。把 `# pass` 后面的数字记作 N0。

- [ ] **Step 3: 两个提交**

```bash
git add frontend
git commit -m "chore(frontend): baseline before five-tab redesign"
git add docs/superpowers/specs/2026-12-04-workbench-five-tabs-design.md docs/superpowers/specs/assets docs/superpowers/plans/2026-12-05-workbench-phase1-shell-market-holdings.md
git commit -m "docs: five-tab workbench design and phase-1 plan"
```

- [ ] **Step 4: 开工作树。** 用 superpowers:using-git-worktrees 从 `codex/lunhui-agent-design` 建分支 `codex/workbench-five-tabs`。在新工作树里：

Run: `cd frontend && npm install && npm test 2>&1 | tail -8`
Expected: 通过数等于 N0。`npm install` 取不到 `@deepseek-ai/dsh` 时，把主检出的 `frontend/node_modules` 整个复制过来再跑测试。

---

### Task 1: 本机数据目录

**Files:**
- Create: `frontend/workbench-store.mjs`
- Test: `frontend/test/workbench-store.test.mjs`

**Interfaces:**
- Produces:
  - `resolveDataDir(env = process.env, home = os.homedir()) -> string`
  - `createStore({ dir }) -> { dir, readJson(name, fallback), writeJson(name, value), appendLine(name, record), readLines(name) -> { records: object[], damaged: number } }`
  - `name` 必须匹配 `/^[a-z][a-z0-9-]*\.(json|jsonl)$/`，否则抛 `RangeError`。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat, appendFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, resolveDataDir } from "../workbench-store.mjs";

const fresh = async () => join(await mkdtemp(join(tmpdir(), "wb-")), "data");

test("data dir comes from the env var, else ~/.lunhui/workbench", () => {
  assert.equal(resolveDataDir({ LUNHUI_WORKBENCH_DATA: "/x/y" }, "/home/u"), "/x/y");
  assert.equal(resolveDataDir({}, "/home/u"), "/home/u/.lunhui/workbench");
});

test("reading never creates anything", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  assert.deepEqual(store.readJson("watchlist.json", { a: 1 }), { a: 1 });
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [], damaged: 0 });
  assert.equal(existsSync(dir), false);
});

test("json round-trips atomically with private permissions", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.writeJson("themes.json", { v: 1 });
  assert.deepEqual(store.readJson("themes.json", null), { v: 1 });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, "themes.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["themes.json"]); // no temp file left behind
});

test("a half-written last line is skipped and counted, not fatal", async () => {
  const dir = await fresh();
  const store = createStore({ dir });
  store.appendLine("trades.jsonl", { id: "a" });
  store.appendLine("trades.jsonl", { id: "b" });
  await appendFile(join(dir, "trades.jsonl"), '{"id":"c"');
  assert.deepEqual(store.readLines("trades.jsonl"), { records: [{ id: "a" }, { id: "b" }], damaged: 1 });
});

test("file names are restricted", () => {
  const store = createStore({ dir: "/nonexistent" });
  for (const bad of ["../x.json", "a/b.json", "x.txt", "X.json"])
    assert.throws(() => store.readJson(bad, null), RangeError);
});
```

- [ ] **Step 2: 确认失败**

Run: `cd frontend && node --test test/workbench-store.test.mjs`
Expected: FAIL，找不到 `../workbench-store.mjs`。

- [ ] **Step 3: 实现。** 同步的 `node:fs` 接口即可。`writeJson` 先写 `<name>.tmp-<pid>` 再 `renameSync`。`appendLine` 用 `appendFileSync`，一行一个 JSON 加换行。目录在第一次写入时 `mkdirSync(dir, { recursive: true, mode: 0o700 })`。

- [ ] **Step 4: 确认通过**

Run: `cd frontend && node --test test/workbench-store.test.mjs`
Expected: 5 个测试 PASS。

- [ ] **Step 5: 把新文件加进 `package.json` 的 `check` 脚本，然后提交**

```bash
git add frontend/workbench-store.mjs frontend/test/workbench-store.test.mjs frontend/package.json
git commit -m "feat(workbench): local data directory store"
```

之后每个任务新建的 `.mjs`、`.js` 文件都同样加进 `check` 脚本，不再逐条写出。

---

### Task 2: 时段和交易日工具

**Files:**
- Modify: `frontend/market-calendar.mjs`
- Test: `frontend/test/workbench-phase.test.mjs`

**Interfaces:**
- Consumes: 现有的 `getMarketSession(now)`，它的 `status` 取值是 `preopen | auction | morning | lunch | afternoon | closing | postmarket | weekend | holiday | unknown`。
- Produces:
  - `isKnownTradingDate(date: string) -> boolean | null`（日历没覆盖返回 `null`）
  - `tradingDaysBetween(from: string, to: string) -> number | null`（严格晚于 `from`、不晚于 `to` 的交易日个数；任一端没覆盖返回 `null`）
  - `getWorkbenchPhase(now = new Date()) -> { phase: "pre"|"mid"|"post"|"unknown", label: "盘前"|"盘中"|"盘后"|"日历缺失", date: string|null, session }`

映射规则：`unknown` → `unknown`；`weekend`、`holiday`、`postmarket` → `post`；`preopen` 且 `expectedQuoteDate !== date`（9:15 之前）→ `pre`；其余全部 → `mid`（9:15 到 15:00，含 9:25 到 9:30 和午休）。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { getWorkbenchPhase, isKnownTradingDate, tradingDaysBetween } from "../market-calendar.mjs";

const at = (local) => getWorkbenchPhase(new Date(`${local}+08:00`));

test("corrections open at 09:15 and close at 15:00", () => {
  const cases = [
    ["2026-12-04T08:59:00", "pre", "盘前"], ["2026-12-04T09:15:00", "mid", "盘中"],
    ["2026-12-04T09:27:00", "mid", "盘中"], ["2026-12-04T11:45:00", "mid", "盘中"],
    ["2026-12-04T14:58:00", "mid", "盘中"], ["2026-12-04T15:00:00", "post", "盘后"],
    ["2026-12-05T10:00:00", "post", "盘后"], ["2026-10-02T10:00:00", "post", "盘后"],
  ];
  for (const [time, phase, label] of cases) {
    const got = at(time);
    assert.deepEqual([got.phase, got.label], [phase, label], time);
  }
});

test("outside calendar coverage the phase is unknown, never guessed", () => {
  const got = at("2027-01-04T10:00:00");
  assert.deepEqual([got.phase, got.label, got.date], ["unknown", "日历缺失", "2027-01-04"]);
});

test("trading-day helpers", () => {
  assert.equal(isKnownTradingDate("2026-12-04"), true);
  assert.equal(isKnownTradingDate("2026-12-05"), false);
  assert.equal(isKnownTradingDate("2026-10-02"), false);
  assert.equal(isKnownTradingDate("2027-01-04"), null);
  assert.equal(tradingDaysBetween("2026-11-26", "2026-12-04"), 6);
  assert.equal(tradingDaysBetween("2026-11-30", "2026-12-04"), 4);
  assert.equal(tradingDaysBetween("2026-12-04", "2026-12-04"), 0);
  assert.equal(tradingDaysBetween("2026-12-31", "2027-01-04"), null);
});
```

- [ ] **Step 2: 确认失败**

Run: `cd frontend && node --test test/workbench-phase.test.mjs`
Expected: FAIL，`getWorkbenchPhase` 不是导出。

- [ ] **Step 3: 实现三个导出**，复用文件里已有的 `isCovered`、`isTradingDate`、`adjacentTradingDate`。不改 `getMarketSession` 的返回。

- [ ] **Step 4: 确认通过**

Run: `cd frontend && node --test test/workbench-phase.test.mjs test/market-calendar.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 2027 年日历。** 到 <https://www.sse.com.cn/disclosure/announcement/general/> 找上交所 2027 年休市安排的公告。
  - 找到了：照 2026 年的写法加 2027 年的休市表和来源链接，`isCovered` 改成覆盖两年，`calendarCoverage` 改为所查日期的年份（2026 年的日期仍然是 `"2026"`，现有测试不用改），给 2027 年加一条像"National Day"那样的测试，并把上面"outside calendar coverage"的用例日期改成 `2028-01-04`。
  - 还没公布：不加，不猜。在任务汇报里写明"2027 年休市安排尚未公布，2027-01-01 起时段会显示日历缺失"。

- [ ] **Step 6: 提交**

```bash
git add frontend/market-calendar.mjs frontend/test/workbench-phase.test.mjs frontend/test/market-calendar.test.mjs
git commit -m "feat(calendar): workbench phase and trading-day helpers"
```

---

### Task 3: 成交记录的折叠和校验

**Files:**
- Create: `frontend/trades-ledger.mjs`
- Test: `frontend/test/trades-ledger.test.mjs`

**Interfaces:**
- Produces:
  - `SYMBOL_RE = /^(sh(60|68)\d{4}|sz(00|30)\d{4})$/`
  - `class LedgerError extends Error`，构造参数 `(code, message)`，实例上有 `code`；`code` 取 `INVALID_TRADE | INSUFFICIENT_SELLABLE | FUTURE_DATE | NOT_TRADING_DAY | OPENING_NOT_FIRST | VOID_TARGET_MISSING | VOID_BREAKS_LATER | OPERATION_CONFLICT`
  - `normalizeTrade(input, { today }) -> { side, symbol, name, qty, price, fee, tradeDate, warnings: string[] }`
  - `normalizeOpening(input, { today }) -> { cash, positions: [{ symbol, name, qty, cost, asOf }] }`
  - `foldLedger(records, { today }) -> { cash, cashNegative, positions: [{ symbol, name, qty, sellableQty, avgCost, openedOn, boughtTodayQty, boughtTodayCost }], soldToday: [{ symbol, qty, price }], feesToday, realized: [{ symbol, name, closedOn, pnl }], active: object[] }`
  - `assertAppendable(records, next, { today, isKnownTradingDate }) -> void`

记录的三种形状（一行一个）：

```js
{ kind: "opening", id, opId, recordedAt, cash, positions: [{ symbol, name, qty, cost, asOf }] }
{ kind: "trade", id, opId, recordedAt, side: "buy" | "sell", symbol, name, qty, price, fee, tradeDate }
{ kind: "void", id, opId, recordedAt, targetId }
```

规则：

- `qty` 是 1 到 10,000,000 的整数；`price` 是大于 0、不超过 100000 的有限数；`fee` 缺省 0，不能为负；`symbol` 匹配 `SYMBOL_RE`；输入 6 位数字时按首位补前缀（6 → `sh`，0 或 3 → `sz`）；`name` 缺省用代码。
- `tradeDate` 缺省是 `today`，不能晚于 `today`（`FUTURE_DATE`）。`isKnownTradingDate(tradeDate) === false` 时拒绝（`NOT_TRADING_DAY`）；返回 `null` 时放行。
- 买入数量不是 100 的整数倍：放行，`warnings` 里加 `"买入数量不是 100 的整数倍"`。
- 折叠顺序：去掉被作废的记录后，期初在最前，成交按 `(tradeDate, recordedAt)` 排序。返回的 `positions` 按 `(openedOn, symbol)` 排序。
- 期初必须是第一条有效记录（`OPENING_NOT_FIRST`）。期初持仓的 `asOf` 缺省为 `today` 的前一个日历日，按那天买入算。
- 卖出：数量不能超过 `tradeDate` **之前**买入、且还没卖掉的数量（`INSUFFICIENT_SELLABLE`）。当天买的当天不可卖。
- 成本是买入的移动加权平均，不含费用；卖出不改变成本；卖到 0 时移出持仓并记一条 `realized`，`pnl = (卖价 − 成本) × 数量 − 这只票累计的费用`。
- 现金 = 期初现金 − Σ(买入数量 × 价 + 费) + Σ(卖出数量 × 价 − 费)。现金为负不拒绝，`cashNegative: true`。
- `assertAppendable` 把 `next` 接在 `records` 后面整个重放一遍，任何一步违反规则就抛。作废一条后面卖出所依赖的买入，抛 `VOID_BREAKS_LATER`；作废目标不存在或已作废，抛 `VOID_TARGET_MISSING`。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { LedgerError, assertAppendable, foldLedger, normalizeTrade } from "../trades-ledger.mjs";

const today = "2026-12-04";
const known = (d) => (d.startsWith("2026") ? !["2026-12-05", "2026-12-06"].includes(d) : null);
let seq = 0;
const rec = (kind, body) => ({ kind, id: `r${++seq}`, opId: `o${seq}`, recordedAt: new Date(Date.UTC(2026, 11, 4, 0, 0, seq)).toISOString(), ...body });
const buy = (symbol, qty, price, tradeDate) => rec("trade", { side: "buy", symbol, name: symbol, qty, price, fee: 0, tradeDate });
const sell = (symbol, qty, price, tradeDate) => rec("trade", { side: "sell", symbol, name: symbol, qty, price, fee: 0, tradeDate });
const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof LedgerError, String(e)); return e.code; } return null; };
const base = () => [
  rec("opening", { cash: 160000, positions: [] }),
  buy("sz002242", 500, 37.2, "2026-11-26"),
  buy("sz002696", 1200, 15.52, "2026-11-30"),
  buy("sh600261", 2000, 11.98, "2026-12-04"),
];

test("folds cash, average cost and what can be sold today", () => {
  const s = foldLedger(base(), { today });
  assert.equal(s.cash, 98816);
  assert.deepEqual(s.positions.map((p) => [p.symbol, p.qty, p.sellableQty, p.avgCost, p.boughtTodayQty]), [
    ["sz002242", 500, 500, 37.2, 0], ["sz002696", 1200, 1200, 15.52, 0], ["sh600261", 2000, 0, 11.98, 2000],
  ]);
  assert.equal(s.positions[0].openedOn, "2026-11-26");
});

test("moving average on buys, unchanged by sells", () => {
  const s = foldLedger([buy("sz002242", 1000, 10, "2026-12-01"), buy("sz002242", 1000, 12, "2026-12-02"), sell("sz002242", 500, 13, "2026-12-03")], { today });
  assert.deepEqual([s.positions[0].qty, s.positions[0].avgCost, s.cash], [1500, 11, -15500]);
  assert.equal(s.cashNegative, true);
});

test("selling everything closes the position with a realised result", () => {
  const s = foldLedger([buy("sz002696", 800, 9.12, "2026-11-20"), sell("sz002696", 800, 9.4, "2026-11-25")], { today });
  assert.deepEqual(s.positions, []);
  assert.deepEqual(s.realized.map((r) => [r.symbol, r.closedOn, Math.round(r.pnl * 100) / 100]), [["sz002696", "2026-11-25", 224]]);
});

test("rejections", () => {
  const opts = { today, isKnownTradingDate: known };
  assert.equal(code(() => assertAppendable(base(), sell("sh600261", 100, 12, today), opts)), "INSUFFICIENT_SELLABLE"); // bought today
  assert.equal(code(() => assertAppendable(base(), sell("sz002696", 1300, 16, today), opts)), "INSUFFICIENT_SELLABLE");
  assert.equal(code(() => assertAppendable(base(), sell("sz002696", 100, 16, "2026-11-27"), opts)), "INSUFFICIENT_SELLABLE"); // before the buy
  assert.equal(code(() => assertAppendable(base(), buy("sz002242", 100, 37, "2026-12-07"), opts)), "FUTURE_DATE");
  assert.equal(code(() => assertAppendable([], buy("sz002242", 100, 37, "2026-11-29"), { today, isKnownTradingDate: () => false })), "NOT_TRADING_DAY");
  assert.equal(code(() => assertAppendable(base(), rec("opening", { cash: 1, positions: [] }), opts)), "OPENING_NOT_FIRST");
  assert.equal(code(() => assertAppendable(base(), rec("void", { targetId: "nope" }), opts)), "VOID_TARGET_MISSING");
  const withSell = [...base(), sell("sz002696", 1200, 16.48, today)];
  assert.equal(code(() => assertAppendable(withSell, rec("void", { targetId: withSell[2].id }), opts)), "VOID_BREAKS_LATER");
  assert.equal(code(() => assertAppendable(base(), sell("sz002696", 500, 16.48, today), opts)), null);
});

test("unknown calendar does not block recording", () => {
  assert.equal(code(() => assertAppendable([], buy("sz002242", 100, 37, "2027-01-04"), { today: "2027-01-04", isKnownTradingDate: () => null })), null);
});

test("normalizeTrade cleans input and warns about odd lots", () => {
  assert.deepEqual(normalizeTrade({ side: "buy", symbol: "002242", qty: 150, price: 37.2 }, { today }), {
    side: "buy", symbol: "sz002242", name: "sz002242", qty: 150, price: 37.2, fee: 0, tradeDate: today,
    warnings: ["买入数量不是 100 的整数倍"],
  });
  for (const bad of [{ qty: 0 }, { qty: 1.5 }, { qty: "abc" }, { price: 0 }, { symbol: "bj830001" }, { side: "hold" }, { fee: -1 }])
    assert.equal(code(() => normalizeTrade({ side: "buy", symbol: "sz002242", qty: 100, price: 10, ...bad }, { today })), "INVALID_TRADE");
});
```

- [ ] **Step 2: 确认失败**

Run: `cd frontend && node --test test/trades-ledger.test.mjs`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现。** 全部是纯函数，不读盘、不取时间。`LedgerError` 的 `message` 用中文写清楚原因，例如 `"可卖数量不够：sz002696 这一天可卖 1200 股（今天买的明天才能卖）。"`

- [ ] **Step 4: 确认通过**

Run: `cd frontend && node --test test/trades-ledger.test.mjs`
Expected: 6 个测试 PASS。

- [ ] **Step 5: 提交**

```bash
git add frontend/trades-ledger.mjs frontend/test/trades-ledger.test.mjs frontend/package.json
git commit -m "feat(holdings): append-only trade ledger fold and validation"
```

---

### Task 4: 持仓服务

**Files:**
- Create: `frontend/holdings-service.mjs`
- Modify: `frontend/market-service.mjs`（新增 `validateQuoteSymbols`、返回对象新增 `quotes`）
- Test: `frontend/test/holdings-service.test.mjs`；在 `frontend/test/market-service.test.mjs` 末尾加一条

**Interfaces:**
- Consumes: 任务 1 的 store，任务 2 的 `isKnownTradingDate`、`tradingDaysBetween`，任务 3 的全部导出。
- Produces:
  - `market-service.mjs`：`validateQuoteSymbols(input) -> string[]`（四个指数加 `SYMBOL_RE`，去重排序，最多 20 个，否则 `RangeError`）；`createMarketService(...)` 的返回对象新增 `quotes(symbols)`，输出结构和 `snapshot` 一样，只是用 `validateQuoteSymbols` 校验。`snapshot` 和 `validateSymbols` 不变。
  - `createHoldingsService({ store, market, now = () => new Date(), calendar = { isKnownTradingDate, tradingDaysBetween }, newId = () => crypto.randomUUID() }) -> { recordOpening(input), recordTrade(input), voidRecord(id, { opId }), view(), symbols() }`
  - `recordOpening` / `recordTrade` / `voidRecord` 返回 `{ record, duplicate: boolean, warnings: string[] }`；`input.opId` 必须是 UUID，否则抛 `LedgerError`，`code: "INVALID_TRADE"`。同一个 `opId` 且内容相同：返回原记录，`duplicate: true`，不写盘。同一个 `opId` 内容不同：抛 `LedgerError`，`code: "OPERATION_CONFLICT"`。
  - `view() -> Promise<HoldingsView>`：

```js
{
  asOf, today, empty, hasOpening, damagedLines,
  cash, cashNegative,
  quoteState: "fresh" | "cached" | "stale" | "unavailable",
  marketValue, positionRatio, todayPnl, todayPnlPct, floatingPnl, floatingPct,   // 行情不可用时全部为 null
  incomplete,                                                                    // 没有可用报价的持仓只数
  positions: [{ symbol, name, qty, sellableQty, avgCost, last, changePercent, floatingPct, holdDays, boughtToday, source: "自己买的",
                reminders: [{ kind: "t1", text: "今天买的，明天才能卖" }] }],
  records: [{ id, kind, side, symbol, name, qty, price, tradeDate, recordedAt, voided }]   // 新的在前，最多 20 条
}
```

  - `today` 取 `now()` 的北京日期。报价"可用"指 `quality` 为 `current` 或 `close` 且 `last` 是有限数。
  - `todayPnl = Σ[(last − previousClose) × (qty − boughtTodayQty) + last × boughtTodayQty − boughtTodayCost] + Σ今天卖出[(price − previousClose) × qty] − feesToday`。`todayPnlPct = todayPnl / (cash + marketValue − todayPnl)`。`floatingPnl = Σ(last − avgCost) × qty`，`floatingPct = floatingPnl / Σ(avgCost × qty)`。没有可用报价的持仓不计入合计，并计入 `incomplete`。
  - `holdDays = calendar.tradingDaysBetween(openedOn, today)`，可能是 `null`。
  - 持仓的 `name`：报价里有名字就用报价的，否则用记录里的。
  - 报价用 `market.quotes(一组代码)`，每组不超过 20 个。`market.quotes` 抛错时不向上抛：`quoteState: "unavailable"`，持仓照样返回。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../workbench-store.mjs";
import { createHoldingsService } from "../holdings-service.mjs";

const quote = (symbol, last, previousClose) => ({ symbol, name: symbol, last, previousClose, changePercent: (last / previousClose - 1) * 100, quality: "current" });
const QUOTES = [quote("sz002242", 35.6, 37), quote("sz002696", 16.48, 16.3), quote("sh600261", 12.05, 12)];
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function setup(market) {
  const dir = join(await mkdtemp(join(tmpdir(), "wb-")), "data");
  const calls = [];
  const fake = market ?? { quotes: async (symbols) => { calls.push(symbols); return { cache: { state: "fresh" }, quotes: QUOTES.filter((q) => symbols.includes(q.symbol)) }; } };
  let n = 0;
  const service = createHoldingsService({ store: createStore({ dir }), market: fake, now: () => new Date("2026-12-04T10:42:00+08:00"), newId: () => `id-${++n}` });
  service.recordOpening({ opId: uuid(1), cash: 160000, positions: [] });
  service.recordTrade({ opId: uuid(2), side: "buy", symbol: "sz002242", qty: 500, price: 37.2, tradeDate: "2026-11-26" });
  service.recordTrade({ opId: uuid(3), side: "buy", symbol: "sz002696", qty: 1200, price: 15.52, tradeDate: "2026-11-30" });
  service.recordTrade({ opId: uuid(4), side: "buy", symbol: "sh600261", qty: 2000, price: 11.98 });
  return { service, dir, calls };
}
const r2 = (x) => Math.round(x * 100) / 100;

test("view adds up value, today's result and floating result", async () => {
  const { service } = await setup();
  const v = await service.view();
  assert.deepEqual([v.cash, v.marketValue, r2(v.todayPnl), r2(v.floatingPnl), v.incomplete, v.quoteState], [98816, 61676, -344, 492, 0, "fresh"]);
  assert.equal(Math.round(v.positionRatio * 1000), 384);
  assert.deepEqual(v.positions.map((p) => [p.symbol, p.holdDays, p.boughtToday, p.reminders.map((r) => r.text)]), [
    ["sz002242", 6, false, []], ["sz002696", 4, false, []], ["sh600261", 0, true, ["今天买的，明天才能卖"]],
  ]);
  assert.equal(v.records[0].symbol, "sh600261");
});

test("only symbols ever reach the quote provider", async () => {
  const { service, calls } = await setup();
  await service.view();
  assert.ok(calls.length >= 1);
  for (const symbols of calls) assert.ok(symbols.every((s) => /^(sh|sz)\d{6}$/.test(s)));
  assert.doesNotMatch(JSON.stringify(calls), /2000|1200|11\.98|37\.2|160000|98816/);
});

test("quotes down: holdings still listed, results left blank", async () => {
  const { service } = await setup({ quotes: async () => { throw new Error("upstream down"); } });
  const v = await service.view();
  assert.deepEqual([v.quoteState, v.marketValue, v.todayPnl, v.floatingPnl, v.incomplete], ["unavailable", null, null, null, 3]);
  assert.deepEqual(v.positions.map((p) => [p.qty, p.avgCost, p.last]), [[500, 37.2, null], [1200, 15.52, null], [2000, 11.98, null]]);
});

test("the same opId records once; a different payload under it is refused", async () => {
  const { service, dir } = await setup();
  const again = service.recordTrade({ opId: uuid(4), side: "buy", symbol: "sh600261", qty: 2000, price: 11.98 });
  assert.equal(again.duplicate, true);
  assert.equal((await readFile(join(dir, "trades.jsonl"), "utf8")).trim().split("\n").length, 4);
  assert.throws(() => service.recordTrade({ opId: uuid(4), side: "buy", symbol: "sh600261", qty: 100, price: 11.98 }), { code: "OPERATION_CONFLICT" });
  assert.throws(() => service.recordTrade({ opId: "not-a-uuid", side: "buy", symbol: "sh600261", qty: 100, price: 1 }), { code: "INVALID_TRADE" });
});

test("void removes a record from the fold but keeps it in history", async () => {
  const { service } = await setup();
  const target = (await service.view()).records[0].id;
  service.voidRecord(target, { opId: uuid(9) });
  const v = await service.view();
  assert.deepEqual(v.positions.map((p) => p.symbol), ["sz002242", "sz002696"]);
  assert.equal(v.records.find((r) => r.id === target).voided, true);
});
```

在 `test/market-service.test.mjs` 末尾加（沿用该文件已有的假 `fetchQuotesImpl` 写法）：

```js
test("quotes() admits STAR and ChiNext codes while snapshot() stays main-board only", async () => {
  const seen = [];
  const service = createMarketService({ fetchQuotesImpl: async (symbols) => { seen.push(symbols); return []; }, now: () => new Date("2026-12-04T10:00:00+08:00") });
  await service.quotes(["sh688836", "sz300750"]);
  assert.deepEqual(seen[0], ["sh688836", "sz300750"]);
  await assert.rejects(() => service.snapshot(["sh688836"]), RangeError);
  await assert.rejects(() => service.quotes(["bj830001"]), RangeError);
});
```

- [ ] **Step 2: 确认失败**

Run: `cd frontend && node --test test/holdings-service.test.mjs test/market-service.test.mjs`
Expected: FAIL，找不到 `holdings-service.mjs`，`service.quotes` 不是函数。

- [ ] **Step 3: 实现 `validateQuoteSymbols` 和 `quotes()`。** `quotes` 走 `snapshot` 用的同一个读取函数（`market-service.mjs` 第 393 行附近的 `readQuotes`），只换校验函数。

- [ ] **Step 4: 实现 `holdings-service.mjs`。** 数据文件是 `trades.jsonl`。每次写之前 `store.readLines` 读出全部记录，先查 `opId`，再 `assertAppendable`，最后 `appendLine`。`view()` 里 `damagedLines` 取自 `readLines` 的 `damaged`。

- [ ] **Step 5: 确认通过**

Run: `cd frontend && node --test test/holdings-service.test.mjs test/market-service.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add frontend/holdings-service.mjs frontend/market-service.mjs frontend/test/holdings-service.test.mjs frontend/test/market-service.test.mjs frontend/package.json
git commit -m "feat(holdings): idempotent recording and quoted holdings view"
```

---

### Task 5: 写接口校验、时段接口、持仓路由

**Files:**
- Modify: `frontend/server.mjs`
- Test: `frontend/test/holdings-route.test.mjs`

**Interfaces:**
- Consumes: 任务 1、2、4。
- Produces:
  - `createWorkbenchServer` 的参数新增 `store`（缺省 `createStore({ dir: resolveDataDir() })`）、`holdings`（缺省 `createHoldingsService({ store, market })`）、`getPhase`（缺省 `getWorkbenchPhase`）。缺省服务在第一次用到时才创建，构造服务器本身不碰磁盘。
  - `GET /api/session` → `{ requestToken, phase, label, date, sessionLabel, nextTradingDate }`
  - `GET /api/holdings` → `HoldingsView`
  - `POST /api/holdings/opening`、`POST /api/holdings/trades` → 201 `{ record, duplicate, warnings }`
  - `POST /api/holdings/records/:id/void`（请求体 `{ opId }`）→ 201
  - 写接口校验失败 → 403 `{ error: { code: "REQUEST_REJECTED", message: "请求校验失败，请刷新本机工作台后重试。" } }`；`LedgerError` → 422 `{ error: { code, message } }`，其中 `OPERATION_CONFLICT` → 409。
  - 现有 `/api/analysis/*` 的行为和 `X-Analysis-Token` 不变；`GET /api/analysis/status` 仍然返回同一个 `requestToken`。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchServer } from "../server.mjs";
import { LedgerError } from "../trades-ledger.mjs";

async function start(t, holdings) {
  const server = createWorkbenchServer({ market: {}, coreSectors: {}, analysis: {}, holdings, getPhase: () => ({ phase: "mid", label: "盘中", date: "2026-12-04", session: { label: "上午连续竞价", nextTradingDate: "2026-12-07" } }) });
  await new Promise((res, rej) => server.once("error", rej).listen(0, "127.0.0.1", res));
  t.after(() => new Promise((res) => server.close(res)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(`${base}/api/session`)).json();
  const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Workbench-Token": session.requestToken, ...headers }, body: JSON.stringify(body) });
  return { base, session, post };
}
const ok = { recordTrade: (input) => ({ record: { id: "r1", ...input }, duplicate: false, warnings: [] }), view: async () => ({ empty: true, positions: [] }) };

test("session reports the phase and hands out the write token", async (t) => {
  const { session } = await start(t, ok);
  assert.deepEqual([session.phase, session.label, session.date, session.sessionLabel, session.nextTradingDate], ["mid", "盘中", "2026-12-04", "上午连续竞价", "2026-12-07"]);
  assert.match(session.requestToken, /^[a-f0-9]{64}$/);
});

test("a guarded write succeeds, and each missing guard is refused", async (t) => {
  const { base, post } = await start(t, ok);
  const body = { opId: "00000000-0000-4000-8000-000000000001", side: "buy", symbol: "sz002242", qty: 100, price: 37.2 };
  assert.equal((await post("/api/holdings/trades", body)).status, 201);
  assert.equal((await post("/api/holdings/trades", body, { "X-Workbench-Token": "wrong" })).status, 403);
  assert.equal((await post("/api/holdings/trades", body, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post("/api/holdings/trades", body, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("/api/holdings/trades", body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(`${base}/api/holdings`, { method: "PUT" })).status, 405);
  assert.equal((await fetch(`${base}/api/holdings`)).status, 200);
});

test("ledger refusals come back as 422 with the reason, conflicts as 409", async (t) => {
  const refuse = (code) => ({ ...ok, recordTrade: () => { throw new LedgerError(code, "原因写在这里"); } });
  const a = await start(t, refuse("INSUFFICIENT_SELLABLE"));
  const res = await a.post("/api/holdings/trades", {});
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: { code: "INSUFFICIENT_SELLABLE", message: "原因写在这里" } });
  const b = await start(t, refuse("OPERATION_CONFLICT"));
  assert.equal((await b.post("/api/holdings/trades", {})).status, 409);
});
```

（`LedgerError` 的构造参数顺序定为 `(code, message)`；任务 3 的实现要与此一致。）

- [ ] **Step 2: 确认失败**

Run: `cd frontend && node --test test/holdings-route.test.mjs`
Expected: FAIL，`/api/session` 返回 404。

- [ ] **Step 3: 实现。** 把现有分析接口里的校验抽成 `guardWrite(req, headerName)`，分析接口传 `"x-analysis-token"`，新接口传 `"x-workbench-token"`。把"非 GET/HEAD 一律 405"的判断挪到新路由之后。

- [ ] **Step 4: 确认通过，并确认没有碰坏旧路由**

Run: `cd frontend && npm test 2>&1 | tail -8`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add frontend/server.mjs frontend/test/holdings-route.test.mjs
git commit -m "feat(server): guarded writes, session phase and holdings routes"
```

---

### Task 6: 自选搬到数据目录

**Files:**
- Create: `frontend/watchlist-service.mjs`
- Modify: `frontend/server.mjs`
- Test: `frontend/test/watchlist.test.mjs`

**Interfaces:**
- Produces:
  - `createWatchlistService({ store, defaults = DEFAULT_WATCH }) -> { list() -> { symbols: string[], isDefault: boolean }, replace(symbols) -> { symbols, isDefault: false } }`
  - 规则沿用旧外壳：每个代码匹配 `/^(sh60\d{4}|sz00\d{4})$/`，去重，最多 16 个，可以为空；不合规抛 `RangeError`。文件 `watchlist.json`，内容 `{ v: 1, symbols }`。文件不存在时 `list()` 返回 `defaults` 和 `isDefault: true`，不写盘。
  - `GET /api/watchlist` → `{ symbols, isDefault }`；`PUT /api/watchlist`（带校验，请求体 `{ symbols }`）→ 200 同样结构；`RangeError` → 400。
  - `createWorkbenchServer` 参数新增 `watchlist`。

- [ ] **Step 1: 写失败的测试**：`list()` 缺省值和 `isDefault`；`replace(["sz002242","sz002242","sh600261"])` 去重后落盘，`list()` 返回 `isDefault: false`；17 个代码、`"sh688001"`、非数组各抛 `RangeError`；路由 `PUT` 不带令牌 403，带令牌 200，`GET` 读回刚写的内容。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/watchlist.test.mjs`，Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现服务和两条路由。**

- [ ] **Step 4: 确认通过** — Run: `cd frontend && npm test 2>&1 | tail -8`，Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add frontend/watchlist-service.mjs frontend/server.mjs frontend/test/watchlist.test.mjs frontend/package.json
git commit -m "feat(watchlist): persist the watchlist in the data directory"
```

---

### Task 7: 题材名单可以改

**Files:**
- Create: `frontend/themes-service.mjs`
- Modify: `frontend/core-sector-service.mjs`、`frontend/server.mjs`
- Test: `frontend/test/themes.test.mjs`；在 `frontend/test/core-sector-service.test.mjs` 末尾加一条

**Interfaces:**
- Consumes: `CORE_GROUPS`（`core-sector-config.mjs`），任务 3 的 `SYMBOL_RE`，任务 4 的 `market.quotes`。
- Produces:
  - `createThemesService({ store, seed = CORE_GROUPS, resolveNames = async () => new Map() }) -> { list() -> Theme[], upsert(input) -> Promise<Theme>, remove(id) -> void }`
  - `Theme = { id, name, description, index: null | { symbol, name, source: "eastmoney" }, cores: [{ symbol, name, role }], followers: [{ symbol, name, role }], universeNote }`，和 `CORE_GROUPS` 的元素同构。
  - 文件 `themes.json`，内容 `{ v: 1, themes }`。文件不存在时 `list()` 返回种子的深拷贝，不写盘；第一次 `upsert` 或 `remove` 时把当前全部名单写下去。
  - 校验（不合规抛 `RangeError`，中文说明）：`id` 匹配 `/^[a-z0-9][a-z0-9-]{0,31}$/`；`name` 1 到 12 个字符；`index.symbol` 匹配 `/^BK\d{4}$/` 或整个 `index` 为 `null`；`cores` 1 到 4 个，`followers` 0 到 12 个，代码匹配 `SYMBOL_RE`，同一题材内不重复；题材最多 8 个。成员的 `name` 缺省时用 `resolveNames(代码数组)` 补，补不到就用代码；`role` 缺省：龙头 `"龙头"`，其余 `"同题材观察"`。
  - `createCoreSectorService` 的 `groups` 参数可以是数组，也可以是返回数组的函数；每次 `snapshot()` 取一次，名单内容变了缓存就作废。
  - `createWorkbenchServer` 参数新增 `themes`；缺省的 `coreSectors` 改为 `createCoreSectorService({ groups: () => themes.list() })`。
  - `GET /api/themes` → `{ themes }`；`PUT /api/themes/:id`（带校验，请求体是一个 Theme，`id` 以路径为准）→ 200 `{ theme }`；`DELETE /api/themes/:id`（带校验）→ 204；`RangeError` → 400；`:id` 不合规 → 400。
  - `/api/market/yang-quotes` 不动，它仍然用固定的 `CORE_GROUPS`。

- [ ] **Step 1: 写失败的测试**

```js
// test/themes.test.mjs 的核心断言
const themes = createThemesService({ store, resolveNames: async (symbols) => new Map(symbols.map((s) => [s, `名${s.slice(-2)}`])) });
assert.deepEqual(themes.list().map((t) => t.id), ["yang", "robotics", "media", "lighting"]);
assert.equal(existsSync(dir), false);                                   // 读种子不写盘
const saved = await themes.upsert({ id: "nuclear", name: "核电", index: null, cores: [{ symbol: "sh601985" }], followers: [{ symbol: "sz000777" }] });
assert.deepEqual(saved.cores, [{ symbol: "sh601985", name: "名85", role: "龙头" }]);
assert.deepEqual(themes.list().map((t) => t.id), ["yang", "robotics", "media", "lighting", "nuclear"]);
themes.remove("lighting");
assert.equal(themes.list().length, 4);
for (const bad of [{ id: "Bad" }, { name: "" }, { cores: [] }, { cores: [{ symbol: "bj830001" }] }, { index: { symbol: "1090" } },
                   { followers: Array.from({ length: 13 }, (_, i) => ({ symbol: `sz0020${String(i).padStart(2, "0")}` })) }])
  await assert.rejects(() => themes.upsert({ id: "x", name: "题材", index: null, cores: [{ symbol: "sh601985" }], followers: [], ...bad }), RangeError);
```

`core-sector-service.test.mjs` 新增：用一个会变的数组做 `groups: () => current`，第一次 `snapshot()` 后往 `current[0].followers` 里加一只，第二次 `snapshot()` 的结果里出现这只，并且对它发起了日线请求。

路由测试：`PUT /api/themes/nuclear` 不带令牌 403；带令牌 200 且响应里的 `theme.id === "nuclear"`；`PUT /api/themes/Bad!` 400；`DELETE` 204；`GET` 读回。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/themes.test.mjs test/core-sector-service.test.mjs`，Expected: FAIL。

- [ ] **Step 3: 实现服务、`groups` 函数化、三条路由。** 服务端的 `resolveNames` 用 `market.quotes` 分组取名字，取不到时返回空 Map。

- [ ] **Step 4: 确认通过** — Run: `cd frontend && npm test 2>&1 | tail -8`，Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add frontend/themes-service.mjs frontend/core-sector-service.mjs frontend/server.mjs frontend/test/themes.test.mjs frontend/test/core-sector-service.test.mjs frontend/package.json
git commit -m "feat(themes): editable theme list feeding the sector service"
```

---

### Task 8: 连板数

**Files:**
- Create: `frontend/streak.mjs`
- Test: `frontend/test/streak.test.mjs`

**Interfaces:**
- Produces:
  - `limitPercent(symbol, name) -> 5 | 10 | 20`：名字里含 `ST` → 5；`sh68`、`sz30` 开头 → 20；其余 → 10。
  - `limitUpCents(prevClose, pct) -> number`：`Math.round(Math.round(prevClose * 100) * (100 + pct) / 100)`。
  - `streakText(closes: [{ date, close }], { symbol, name }) -> string`

`streakText` 的规则：`closes` 按日期升序。某天"涨停"指当天收盘的分数 ≥ `limitUpCents(前一天收盘, pct) − 1`（留 1 分钱容差，前复权价会有舍入）。设 `s` 为以最后一天结尾的连续涨停天数，`p` 为以倒数第二天结尾的连续涨停天数。

| 条件 | 文字 |
|---|---|
| `s === 1` | `首板` |
| `s ≥ 2` | `${s} 连板` |
| `s === 0`、`p ≥ 2`、最后一天收盘 ≥ 前一天 | `${p} 连板后开板` |
| `s === 0`、`p ≥ 2`、最后一天收盘 < 前一天 | `${p} 连板后断板` |
| 其他，或少于 2 根 | 空字符串 |

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { limitPercent, limitUpCents, streakText } from "../streak.mjs";

const run = (...closes) => closes.map((close, i) => ({ date: `2026-11-${String(i + 10).padStart(2, "0")}`, close }));
const who = { symbol: "sz002242", name: "示例" };

test("limit price rounds like the exchange", () => {
  assert.equal(limitUpCents(9.05, 10), 996);
  assert.equal(limitUpCents(11.98, 10), 1318);
  assert.equal(limitUpCents(13.31, 10), 1464);
  assert.equal(limitUpCents(50, 20), 6000);
});

test("limit size depends on the board and on ST", () => {
  assert.equal(limitPercent("sz002242", "九阳股份"), 10);
  assert.equal(limitPercent("sh688836", "宇树科技"), 20);
  assert.equal(limitPercent("sz300750", "宁德时代"), 20);
  assert.equal(limitPercent("sz002242", "*ST九阳"), 5);
});

test("streak wording", () => {
  assert.equal(streakText(run(9.5, 10, 11, 12.1, 13.31, 14.64), who), "4 连板");
  assert.equal(streakText(run(9.9, 10, 11), who), "首板");
  assert.equal(streakText(run(9.5, 10, 11, 12.1, 13.31, 14.64, 15.09), who), "4 连板后开板");
  assert.equal(streakText(run(9.5, 10, 11, 12.1, 13.31, 12.7), who), "3 连板后断板");
  assert.equal(streakText(run(10, 10.2, 10.1), who), "");
  assert.equal(streakText(run(10, 11, 10.9), who), "");          // 只有一板，不写
  assert.equal(streakText(run(10), who), "");
  assert.equal(streakText(run(9.5, 10, 10.99), who), "首板");     // 差 1 分钱算涨停
});
```

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/streak.test.mjs`，Expected: FAIL，找不到模块。
- [ ] **Step 3: 实现三个函数。**
- [ ] **Step 4: 确认通过** — Expected: 3 个测试 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/streak.mjs frontend/test/streak.test.mjs frontend/package.json
git commit -m "feat(market): limit-up streak wording from daily closes"
```

---

### Task 9: 涨停池和"今天最强的"

**Files:**
- Create: `frontend/limit-up-provider.mjs`、`frontend/strongest-service.mjs`
- Modify: `frontend/server.mjs`
- Test: `frontend/test/strongest.test.mjs`

**Interfaces:**
- Produces:
  - `parseLimitUpPool(payload) -> { total, stocks: [{ symbol, name, changePercent, streak, brokenCount, firstSealTime, industry }] }`。字段对应：`c` 代码、`m` 市场（1 → `sh`，0 → `sz`，其他丢弃）、`n` 名字、`zdp` 涨幅、`lbc` 连板数、`zbc` 炸板次数、`fbt` 首次封板时间、`hybk` 所属行业。`payload.data` 为 `null` → `{ total: 0, stocks: [] }`。`payload.data.pool` 不是数组 → 抛 `Error`，`code: "PROVIDER_FORMAT"`。
  - `fetchLimitUpPool(dateYmd, { fetchImpl = fetch, timeoutMs = 7000 } = {})`。地址 `https://push2ex.eastmoney.com/getTopicZTPool`，查询参数 `ut=7eea3edcaed734bea9cbfc24409ed989`、`dpt=wz.ztzt`、`Pageindex=0`、`pagesize=200`、`sort=fbt:asc`、`date=<YYYYMMDD>`；请求头照 `sector-provider.mjs` 的写法，`Referer` 用 `https://quote.eastmoney.com/ztb/detail`。只请求一次，不重试。
  - `rankIndustries(stocks) -> [{ industry, limitUpCount, leader, members }]`：按行业分组；组内龙头是连板数最高的一只，并列取首次封板时间最早的，再并列取代码最小的；组按涨停家数降序，并列按龙头连板数降序，再按行业名升序。
  - `createStrongestService({ fetchPoolImpl = fetchLimitUpPool, getMarketSessionImpl = getMarketSession, now = () => new Date(), openTtlMs = 60000, closedTtlMs = 300000 }) -> { snapshot() -> Promise<{ date, state: "ok" | "empty" | "stale" | "unavailable", receivedAt, total, groups, message }> }`。`snapshot()` 从不抛错。日期取 `session.expectedQuoteDate`；为 `null` 时 `state: "unavailable"`、`message: "交易日历缺失，不知道该取哪一天。"`。取数失败：有上一次成功的结果就返回它并标 `stale`，否则 `unavailable`、`message: "涨停池暂时拿不到。"`。同一时刻只有一个在途请求。
  - `GET /api/market/strongest` → 上面的对象。`createWorkbenchServer` 参数新增 `strongest`。

- [ ] **Step 1: 写失败的测试**

```js
const payload = { data: { tc: 4, pool: [
  { c: "000555", m: 0, n: "甲", zdp: 9.97, lbc: 2, zbc: 0, fbt: 92500, hybk: "IT服务" },
  { c: "002268", m: 0, n: "乙", zdp: 10.02, lbc: 3, zbc: 1, fbt: 93000, hybk: "IT服务" },
  { c: "603038", m: 1, n: "丙", zdp: 10.03, lbc: 1, zbc: 1, fbt: 100000, hybk: "装修建材" },
  { c: "830001", m: 2, n: "丁", zdp: 30, lbc: 1, zbc: 0, fbt: 93100, hybk: "其他" },
] } };

test("parse keeps Shanghai and Shenzhen stocks only", () => {
  const { total, stocks } = parseLimitUpPool(payload);
  assert.equal(total, 4);
  assert.deepEqual(stocks.map((s) => [s.symbol, s.streak, s.brokenCount, s.industry]), [
    ["sz000555", 2, 0, "IT服务"], ["sz002268", 3, 1, "IT服务"], ["sh603038", 1, 1, "装修建材"]]);
  assert.deepEqual(parseLimitUpPool({ data: null }), { total: 0, stocks: [] });
  assert.throws(() => parseLimitUpPool({ data: { pool: "nope" } }), { code: "PROVIDER_FORMAT" });
});

test("industries rank by limit-up count; the leader has the longest streak", () => {
  const groups = rankIndustries(parseLimitUpPool(payload).stocks);
  assert.deepEqual(groups.map((g) => [g.industry, g.limitUpCount, g.leader.symbol, g.leader.streak]), [
    ["IT服务", 2, "sz002268", 3], ["装修建材", 1, "sh603038", 1]]);
});

test("the service caches, serves stale after a failure, and never throws", async () => {
  let clock = Date.parse("2026-12-04T10:00:00+08:00"), calls = 0, fail = false;
  const service = createStrongestService({
    now: () => new Date(clock),
    fetchPoolImpl: async (date) => { calls++; assert.equal(date, "20261204"); if (fail) throw new Error("timeout"); return parseLimitUpPool(payload); },
  });
  assert.equal((await service.snapshot()).state, "ok");
  await service.snapshot();
  assert.equal(calls, 1);                                   // 60 秒内不重复请求
  clock += 61000; fail = true;
  const stale = await service.snapshot();
  assert.deepEqual([stale.state, stale.groups.length], ["stale", 2]);
});

test("nothing cached and the provider down: unavailable, with a plain message", async () => {
  const service = createStrongestService({ now: () => new Date("2026-12-04T10:00:00+08:00"), fetchPoolImpl: async () => { throw new Error("x"); } });
  assert.deepEqual(await service.snapshot().then((s) => [s.state, s.message, s.groups]), ["unavailable", "涨停池暂时拿不到。", []]);
});

test("no calendar: say so instead of guessing a date", async () => {
  const service = createStrongestService({ now: () => new Date("2027-01-04T10:00:00+08:00"), fetchPoolImpl: async () => { throw new Error("must not be called"); } });
  assert.deepEqual(await service.snapshot().then((s) => [s.state, s.message]), ["unavailable", "交易日历缺失，不知道该取哪一天。"]);
});
```

（如果任务 2 已经补了 2027 年日历，最后一条的日期改成 `2028-01-04`。）另加一条路由测试：注入假 `strongest`，`GET /api/market/strongest` 返回 200 和假数据。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/strongest.test.mjs`，Expected: FAIL，找不到模块。
- [ ] **Step 3: 实现解析、取数、排序、服务和路由。**
- [ ] **Step 4: 确认通过** — Run: `cd frontend && npm test 2>&1 | tail -8`，Expected: 全部 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/limit-up-provider.mjs frontend/strongest-service.mjs frontend/server.mjs frontend/test/strongest.test.mjs frontend/package.json
git commit -m "feat(market): strongest industries from the limit-up pool"
```

---

### Task 10: 行情栏的数据

**Files:**
- Create: `frontend/market-board-service.mjs`
- Modify: `frontend/server.mjs`
- Test: `frontend/test/market-board.test.mjs`

**Interfaces:**
- Consumes: `themes.list()`（任务 7）、`coreSectors.snapshot({})`（现有）、`market.quotes(symbols)`（任务 4）、`holdings.view()`（任务 4）、`watchlist.list()`（任务 6）、`streakText`（任务 8）、`INDICES`（`market-defaults.js`）。
- Produces:
  - `createMarketBoardService({ themes, coreSectors, market, holdings, watchlist }) -> { snapshot() -> Promise<Board> }`

```js
Board = {
  servedAt, session,
  quoteState: "fresh" | "cached" | "stale" | "unavailable",
  sectorState: "fresh" | "cached" | "stale" | "unavailable", sectorDate,
  indices: [{ symbol, name, last, changePercent, qualityLabel }],
  themes: [{
    id, name,
    index: null | { name, changePercent, asOfDate },
    breadth: null | { up, down, flat, total },
    leaders: [{ symbol, name, last, changePercent, qualityLabel, streakText, relativePercent, held }],
    yours: [{ symbol, name, kind: "holding" | "watch", last, changePercent, note }],
    followers: [{ symbol, name, changePercent, status }],
  }],
  others: [{ symbol, name, kind, last, changePercent, note }],
}
```

  - 规则：
    - 报价一次凑齐：四个指数、全部龙头、持仓、自选，去重后每组不超过 20 个调 `market.quotes`。任何一组抛错 → `quoteState: "unavailable"`，`last` 和 `changePercent` 为 `null`，其余照常返回。
    - `coreSectors.snapshot({})` 抛错 → `sectorState: "unavailable"`，每个题材的 `index`、`breadth` 为 `null`，`followers` 为空，`streakText` 为空，`relativePercent` 为 `null`；龙头行仍然有报价。
    - `streakText` 用板块服务返回的该龙头的 `bars`（`[{ date, close }]`）算。`relativePercent`、`breadth`、`followers` 直接取板块服务的结果。
    - `yours`：持仓或自选里、属于这个题材的龙头或跟随样本、但不是龙头的那些。既是持仓又是自选算持仓。龙头本身被持有时 `held: true`，不重复出现在 `yours`。
    - `others`：不属于任何题材的持仓和自选。
    - `yours` 和 `others` 里都是持仓在前（按持仓视图的顺序），自选在后（按自选的顺序）。
    - `note`：持仓写 `持有 ${qty} 股，浮盈 ${x}%` 或 `浮亏 ${x}%`（一位小数，没有报价时写 `持有 ${qty} 股`）；自选写 `自选`。
  - `GET /api/market/board` → `Board`。`createWorkbenchServer` 参数新增 `board`。

- [ ] **Step 1: 写失败的测试**

```js
const themes = { list: () => [{ id: "robotics", name: "机器人", index: { symbol: "BK1090", name: "机器人概念", source: "eastmoney" },
  cores: [{ symbol: "sh603278", name: "大业股份", role: "龙头" }], followers: [{ symbol: "sz002896", name: "中大力德" }, { symbol: "sz002050", name: "三花智控" }] }] };
const obs = (symbol, changePercent, closes = []) => ({ symbol, name: symbol, changePercent, status: "ok", asOfDate: "2026-12-04", bars: closes.map((close, i) => ({ date: `2026-11-${20 + i}`, close })) });
const coreSectors = { snapshot: async () => ({ date: "2026-12-04", cache: { state: "fresh" }, groups: [{ id: "robotics",
  index: { ...obs("BK1090", -0.8), name: "机器人概念" }, breadth: { up: 1, down: 2, flat: 0, valid: 3, total: 3 },
  cores: [{ ...obs("sh603278", 3.1, [10, 11, 12.1, 13.31, 14.64, 15.09]), relativePercent: 3.9 }],
  followers: [{ ...obs("sz002896", -1.9), relativePercent: -1.1 }, { ...obs("sz002050", 0.6), relativePercent: 1.4 }] }] }) };
const quoteCalls = [];
const q = (symbol, last, changePercent) => ({ symbol, name: symbol, last, changePercent, quality: "current", qualityLabel: "实时" });
const market = { quotes: async (symbols) => { quoteCalls.push(symbols); return { cache: { state: "fresh" }, session: { isOpen: true }, quotes: symbols.map((s) => q(s, 10, 1)) }; } };
const holdings = { view: async () => ({ positions: [{ symbol: "sz002896", name: "中大力德", qty: 1200, floatingPct: 0.062 }, { symbol: "sz000001", name: "平安银行", qty: 500, floatingPct: -0.043 }] }) };
const watchlist = { list: () => ({ symbols: ["sz002050", "sh600000", "sz002896"], isDefault: false }) };

test("themes list the leader first, then your own stocks in that theme; the rest go to others", async () => {
  const board = await createMarketBoardService({ themes, coreSectors, market, holdings, watchlist }).snapshot();
  const t = board.themes[0];
  assert.deepEqual([t.index.changePercent, t.breadth.up, t.breadth.down], [-0.8, 1, 2]);
  assert.deepEqual(t.leaders.map((l) => [l.symbol, l.streakText, l.relativePercent, l.held]), [["sh603278", "4 连板后开板", 3.9, false]]);
  assert.deepEqual(t.yours.map((y) => [y.symbol, y.kind, y.note]), [["sz002896", "holding", "持有 1200 股，浮盈 6.2%"], ["sz002050", "watch", "自选"]]);
  assert.deepEqual(board.others.map((o) => [o.symbol, o.kind, o.note]), [["sz000001", "holding", "持有 500 股，浮亏 4.3%"], ["sh600000", "watch", "自选"]]);
  assert.equal(board.indices.length, 4);
  assert.ok(quoteCalls.every((c) => c.length <= 20));
});

test("sector data down: leaders keep their quotes, sector parts go blank", async () => {
  const board = await createMarketBoardService({ themes, coreSectors: { snapshot: async () => { throw new Error("x"); } }, market, holdings, watchlist }).snapshot();
  assert.deepEqual([board.sectorState, board.themes[0].index, board.themes[0].breadth, board.themes[0].leaders[0].last, board.themes[0].leaders[0].streakText], ["unavailable", null, null, 10, ""]);
});

test("quotes down: the board still comes back", async () => {
  const blank = { view: async () => ({ positions: [{ symbol: "sz002896", name: "中大力德", qty: 1200, floatingPct: null }] }) };
  const board = await createMarketBoardService({ themes, coreSectors, market: { quotes: async () => { throw new Error("x"); } }, holdings: blank, watchlist }).snapshot();
  assert.deepEqual([board.quoteState, board.themes[0].leaders[0].last, board.themes[0].yours[0].note], ["unavailable", null, "持有 1200 股"]);
});
```

另加一条路由测试：注入假 `board`，`GET /api/market/board` 返回 200。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/market-board.test.mjs`，Expected: FAIL，找不到模块。
- [ ] **Step 3: 实现服务和路由。**
- [ ] **Step 4: 确认通过** — Run: `cd frontend && npm test 2>&1 | tail -8`，Expected: 全部 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/market-board-service.mjs frontend/server.mjs frontend/test/market-board.test.mjs frontend/package.json
git commit -m "feat(market): theme board combining sectors, quotes, holdings and watchlist"
```

---

### Task 11: 新样式文件

**Files:**
- Create: `frontend/workbench.css`、`frontend/legacy-modules.css`
- Test: `frontend/test/styles.test.mjs`

旧的 `styles.css` 这一步不动，任务 16 才删。

**Interfaces:**
- Produces（后面的页面任务用这些类名）：
  - 令牌：Global Constraints 里的两组值，浅色写在 `:root`，深色写在 `[data-theme="dark"]`。
  - 外壳：`.wb-page`（最大宽 1160px，左右留白 32px）、`.wb-top`、`.wb-logo`、`.wb-nav`（当前项用 `[aria-current="page"]`）、`.wb-badge`、`.wb-phase`、`.wb-clock`、`.wb-chip`、`.wb-chip.is-off`、`.wb-foot`。
  - 通用：`.n`（数字字体）、`.up`、`.down`、`.wb-btn`、`.wb-btn.plain`、`.wb-seg`、`.wb-pill`、`.wb-flag`、`.wb-warn`、`.wb-empty`、`.wb-cap`、`.wb-two`（两栏，窄屏叠成一栏）、`.wb-two.wide`、`.wb-tiles`、`.wb-row`、`.wb-kv`、`.wb-feed`、`.wb-form`、`.wb-in`、`.wb-subnav`。
  - 行情页：`.index-strip`、`.theme-head`、`.theme-row`、`.leader-pill`、`.strongest-row`、`.breadth-bar`、`.wb-candles`、`.freshness`。
  - 持仓页：`.hd-head`、`.hd-row`。
  - `legacy-modules.css`：把旧 `styles.css` 里板块（约第 41–300 行里行情页仍在用的部分、第 3285–3419 行）、周期研判（第 3186–3283 行）、AI 分析（第 2706–3184 行）的规则，以及它们依赖的公共类（`.panel`、`.panel-header`、`.panel-title`、`.badge`、`.btn`、`.text-button`、`.table-scroll`、`.data-table`、`.row`、`.number`、`.positive`、`.negative`、`.empty-state`、`.metrics`、`.metric`、`.stock-code`、`.mono`、`.muted`、`.modal` 和 `dialog`）原样搬过来。文件开头把旧变量指到新令牌：

```css
:root{--surface:var(--bg);--muted:var(--ink3);--sub:var(--ink2);--green:var(--accent);--green-dark:var(--accent);--mint:var(--band);--lime:var(--band);--red:var(--up);--amber:var(--warn);--shadow:none}
.positive{color:var(--up)}.negative{color:var(--down)}
```

  - 两个文件里都不出现：`.sidebar`、`--sidebar`、`.demo-mode-note`、`.theme-list`、`.plan-`、`.risk-line`、`.candidate-`、`.main-chart`、`.cycle-step`。
  - 尺寸和间距照画布"行情""持仓"两个画板里的内联样式取值；全站只有模式名用最大字号，本段不出现。触控目标不小于 44px。小于 760px 时不出现横向滚动条，只有表格容器自己可以横向滚动。

- [ ] **Step 1: 写失败的测试**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), "utf8");

test("tokens carry the approved values for light and dark", async () => {
  const css = await read("workbench.css");
  for (const pair of ["--bg:#ffffff", "--band:#f1f3f8", "--ink:#12151a", "--ink2:#5b6472", "--ink3:#677080", "--line:#e6e9ef", "--accent:#2748e0", "--up:#d43c3c", "--down:#12804c", "--warn:#8a5600", "--warn-bg:#fdf3dc"])
    assert.ok(css.replace(/\s/g, "").includes(pair), pair);
  const dark = css.slice(css.indexOf('[data-theme="dark"]')).replace(/\s/g, "");
  for (const pair of ["--bg:#0f1216", "--ink:#eef1f5", "--accent:#7d97ff", "--up:#ff6b6b", "--down:#3ecf8e"]) assert.ok(dark.includes(pair), pair);
});

test("nothing from the old shell or the synthetic pages survives", async () => {
  for (const name of ["workbench.css", "legacy-modules.css"]) {
    const css = await read(name);
    for (const gone of [".sidebar", "--sidebar", ".demo-mode-note", ".theme-list", ".plan-", ".risk-line", ".candidate-", ".main-chart", ".cycle-step"])
      assert.ok(!css.includes(gone), `${name} still has ${gone}`);
  }
});

test("the kept modules still have their rules", async () => {
  const css = await read("legacy-modules.css");
  for (const kept of [".analysis-panel", ".cycle-review-panel", ".core-sector-panel", ".panel", ".data-table", "--green:var(--accent)"])
    assert.ok(css.replace(/\s/g, "").includes(kept.replace(/\s/g, "")), kept);
});
```

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/styles.test.mjs`，Expected: FAIL，文件不存在。
- [ ] **Step 3: 写两个文件。**
- [ ] **Step 4: 确认通过** — Expected: 3 个测试 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/workbench.css frontend/legacy-modules.css frontend/test/styles.test.mjs
git commit -m "feat(ui): new tokens and styles, legacy module styles carried over"
```

---

### Task 12: 行情页

**Files:**
- Create: `frontend/market-page.js`
- Test: `frontend/test/market-page.test.mjs`

实现前先读一遍 `frontend/market-ui.js`，下面"从旧行情页带过来的行为"都以它为准。

**Interfaces:**
- Consumes: `GET /api/market/board`（任务 10）、`GET /api/market/strongest`（任务 9）、`GET /api/market/history?symbol=`（现有）、`GET` / `PUT /api/watchlist`（任务 6）、`PUT /api/themes/:id`（任务 7）、`createCoreSectorUI({ onChange })`（现有）、任务 11 的类名。
- Produces:
  - `createMarketPage({ onChange, toast, openModal, closeModal, getToken, storage = globalThis.localStorage, coreSectorUI = createCoreSectorUI({ onChange }), editTheme = () => {} }) -> { render() -> string, setActive(bool), getWatch() -> string[] }`
  - 事件钩子：`data-market-page="view | select | refresh | pause | follow | edit-watch | save-watch | edit-theme | add-theme"`，配合 `data-view`、`data-theme-id`、`data-symbol`、`data-industry`。
  - `getToken()` 返回 `/api/session` 给的令牌，写请求放在 `X-Workbench-Token` 里。

页面从上到下：

1. `.index-strip`：四个指数一行，名字、点位、涨跌。
2. 标题"题材和龙头"，右边 `.wb-seg` 两个按钮："我关注的"（缺省）、"今天最强的"。
3. "我关注的"：每个题材一个 `.theme-head`（题材名、板块指数涨跌、`样本 ${total} 只：${up} 涨 ${down} 跌`，选中的题材名用强调色），后面是 `.theme-row`：先龙头（带 `.leader-pill`"龙头"、连板文字、现价、涨跌、`比板块强 x%` 或 `比板块弱 x%`），再是 `yours`。最后一组标题"不在这些题材里的"，放 `others`，组头右边一个"编辑自选"。每个题材头右边一个"改"，列表末尾一个"加一个题材"。说明文字：`题材和龙头是你自己定的名单。每个题材下面先是龙头，再是你在这个题材里的持仓和自选。`
4. "今天最强的"：每行 `.strongest-row`：行业名、`涨停 ${n} 家`、龙头名、`${streak} 连板`（1 写"首板"，炸过板加 `，炸过 ${n} 次`）、"关注"按钮。说明文字：`按涨停家数排，领涨是其中连板最高的一只。分组和领涨都是行情源给的，不是你定的题材和龙头。`
   - "关注"：`PUT /api/themes/t-<毫秒时间戳的 36 进制>`，名字是行业名（截到 12 个字符），`index: null`，`cores` 是该组龙头，`followers` 是该组其余成员（最多 12 个）。成功后切回"我关注的"并重新取数。
5. 右栏跟着选中的题材：龙头日 K（主板代码用 `/api/market/history` 画蜡烛图；创业板、科创板的历史接口不放行，改用板块数据里的收盘价画折线，并写"只有收盘价"）、`.breadth-bar` 和跟随样本列表、说明"这个题材的消息在第三段接上"。
6. `.freshness` 一行：`行情 ${时:分:秒}，腾讯；板块 ${sectorDate} 日线`，后面"刷新"和"暂停"。
7. 页面最下面一个 `<details>`，标题"按日期回看题材"，里面是 `coreSectorUI.render()`。展开时 `coreSectorUI.setActive(true)`，收起或离开本页时 `false`。

状态文字：

| 情况 | 文字 |
|---|---|
| 报价拿不到，手里有上一次的数据 | `行情暂时拿不到，下面是上一次的数据。` |
| 报价拿不到，没有任何数据 | `行情暂时拿不到。` |
| 板块日线拿不到 | `板块日线暂时拿不到，题材的涨跌分布先不显示。` |
| 涨停榜 `unavailable` | 用返回的 `message` |
| 涨停榜 `stale` | `涨停池这次没拿到，下面是 ${时:分} 的。` |
| 涨停榜 `empty` | `今天还没有涨停的。` |
| 一个题材都没有 | `还没有题材。加一个题材，或者去"今天最强的"里点关注。` |

从旧行情页带过来的行为：

- 轮询：`board.session.isOpen` 时 15 秒，否则 60 秒；页面不可见、离线或点了"暂停"时停；请求超时 12 秒。
- 日 K 缓存 300 秒。蜡烛图的画法照 `market-ui.js` 里的 `svg.market-candles`，类名换成 `.wb-candles`。
- 旧的"羊字辈"实时成员面板不再单独存在：羊字辈是题材名单里的一组，成员涨跌来自板块日线。`/api/market/yang-quotes` 路由和它的测试保留不动。
- 每行报价 `qualityLabel` 不是"实时"类时把它显示在涨跌旁边（照 `market-ui.js` 的判断）。
- 自选的增删：对话框里列出当前自选，可以删，可以输代码加，规则是主板、最多 16 只。保存走 `PUT /api/watchlist`。
- 自选迁移：`setActive(true)` 第一次取 `/api/watchlist` 时，如果 `isDefault` 为真且 `storage.getItem("lunhui.watch.v1")` 是合法数组，就 `PUT` 上去，成功后 `storage.removeItem("lunhui.watch.v1")`。

- [ ] **Step 1: 写失败的测试。** 用和 `test/core-sector-ui.test.mjs` 一样的 `fixture(t, handler)`（多换一个 `globalThis.navigator = { onLine: true }`），`handler(url, options)` 按地址返回假数据。至少这些用例：

```js
test("the board renders themes, leaders first, then your stocks, then the rest", async (t) => {
  const f = fixture(t, routes({ board: BOARD }));
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /上证指数[\s\S]*深证成指[\s\S]*创业板指[\s\S]*沪深300/);
  assert.match(html, /机器人[\s\S]*样本 3 只：1 涨 2 跌[\s\S]*leader-pill[\s\S]*大业股份[\s\S]*4 连板后开板[\s\S]*比板块强 3\.9%/);
  assert.match(html, /中大力德[\s\S]*持有 1200 股，浮盈 6\.2%/);
  assert.match(html, /不在这些题材里的[\s\S]*平安银行[\s\S]*浦发银行/);
  assert.doesNotMatch(html, /data-mode|模拟研究|合成/);
});

test("switching to the strongest view fetches the pool and explains whose grouping it is", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: STRONGEST }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.ok(f.calls.some((c) => c.url === "/api/market/strongest"));
  assert.match(f.page.render(), /IT服务[\s\S]*涨停 2 家[\s\S]*3 连板，炸过 1 次[\s\S]*分组和领涨都是行情源给的/);
});

test("pool unavailable: plain message, and the first view is untouched", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: { state: "unavailable", message: "涨停池暂时拿不到。", groups: [] } }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  assert.match(f.page.render(), /涨停池暂时拿不到。/);
  f.click("view", { view: "mine" }); await settle();
  assert.match(f.page.render(), /大业股份/);
});

test("board request fails after a good one: banner plus the previous data", async (t) => {
  let fail = false;
  const f = fixture(t, (url) => { if (url === "/api/market/board" && fail) throw new Error("503"); return routes({ board: BOARD })(url); });
  f.page.setActive(true); await settle();
  fail = true; f.click("refresh"); await settle();
  assert.match(f.page.render(), /行情暂时拿不到，下面是上一次的数据。[\s\S]*大业股份/);
});

test("following an industry saves it as a theme with the write token", async (t) => {
  const f = fixture(t, routes({ board: BOARD, strongest: STRONGEST }));
  f.page.setActive(true); await settle();
  f.click("view", { view: "top" }); await settle();
  f.click("follow", { industry: "IT服务" }); await settle();
  const put = f.calls.find((c) => c.o?.method === "PUT" && c.url.startsWith("/api/themes/t-"));
  assert.equal(put.o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(put.o.body).cores.map((s) => s.symbol), ["sz002268"]);
});

test("an old browser watchlist moves to the server once", async (t) => {
  const storage = new Map([["lunhui.watch.v1", JSON.stringify(["sz002242", "sh600261"])]]);
  const f = fixture(t, routes({ board: BOARD, watchlist: { symbols: ["sz002685"], isDefault: true } }), { getItem: (k) => storage.get(k) ?? null, removeItem: (k) => storage.delete(k) });
  f.page.setActive(true); await settle();
  const put = f.calls.find((c) => c.o?.method === "PUT" && c.url === "/api/watchlist");
  assert.deepEqual(JSON.parse(put.o.body), { symbols: ["sz002242", "sh600261"] });
  assert.equal(storage.has("lunhui.watch.v1"), false);
  assert.deepEqual(f.page.getWatch(), ["sz002242", "sh600261"]);
});
```

`fixture` 给页面注入 `getToken: () => "tok"`。`BOARD` 用任务 10 测试里那份结果的形状（名字换成中文名），`STRONGEST` 用任务 9 的排序结果；`routes(map)` 是一个按地址前缀返回对应假数据的小函数，写在测试文件顶部。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/market-page.test.mjs`，Expected: FAIL，找不到模块。
- [ ] **Step 3: 实现 `market-page.js`。** 所有插进 HTML 的文字都过一遍转义函数（照现有模块里的 `esc`）。
- [ ] **Step 4: 确认通过** — Expected: 6 个测试 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/market-page.js frontend/test/market-page.test.mjs frontend/package.json
git commit -m "feat(ui): market page led by themes and leaders"
```

---

### Task 13: 编辑题材

**Files:**
- Create: `frontend/theme-editor.js`
- Test: `frontend/test/theme-editor.test.mjs`

**Interfaces:**
- Consumes: `PUT` / `DELETE /api/themes/:id`（任务 7）、外壳的 `openModal(title, bodyHtml, footerHtml)`、`closeModal()`。
- Produces:
  - `createThemeEditor({ openModal, closeModal, toast, getToken, onSaved }) -> { open(theme | null) }`
  - 行情页的 `editTheme` 参数就传 `editor.open`。
  - 钩子：`data-theme-editor="save | delete"`；表单控件 `id` 为 `theme-name`、`theme-index`、`theme-cores`、`theme-followers`。

对话框标题：新建是"加一个题材"，修改是"改题材"。四个带 `<label>` 的输入：名字；板块指数代码（可以留空，例如 `BK1090`）；龙头（1 到 4 个代码）；跟着走的（最多 12 个代码）。代码之间用空格、逗号或换行分隔，6 位数字自动补前缀。按钮"保存"；修改时多一个"删掉这个题材"。新建时 `id` 取 `t-<毫秒时间戳的 36 进制>`。服务端返回 400 时把 `error.message` 显示在表单里，不关对话框。成功后 `closeModal()`、`onSaved()`。

- [ ] **Step 1: 写失败的测试**：`open(null)` 调了 `openModal`，标题是"加一个题材"，正文里四个输入都有 `<label for=…>`；`open(theme)` 标题"改题材"，输入里预填了现有代码，页脚有"删掉这个题材"；点"保存"发出 `PUT /api/themes/<id>`，请求头带令牌，请求体里 `"002896 300750"` 变成 `[{symbol:"sz002896"},{symbol:"sz300750"}]`；服务端 400 时 `closeModal` 没被调用，重新打开的正文里有返回的原因；点"删掉这个题材"发出 `DELETE`，成功后调了 `onSaved`。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/theme-editor.test.mjs`，Expected: FAIL。
- [ ] **Step 3: 实现。**
- [ ] **Step 4: 确认通过。**
- [ ] **Step 5: 提交**

```bash
git add frontend/theme-editor.js frontend/test/theme-editor.test.mjs frontend/package.json
git commit -m "feat(ui): theme editor dialog"
```

---

### Task 14: 持仓页

**Files:**
- Create: `frontend/holdings-page.js`
- Test: `frontend/test/holdings-page.test.mjs`

**Interfaces:**
- Consumes: `GET /api/holdings`、`POST /api/holdings/opening`、`POST /api/holdings/trades`、`POST /api/holdings/records/:id/void`（任务 5）、任务 11 的类名。
- Produces:
  - `createHoldingsPage({ onChange, toast, getToken, newOpId = () => crypto.randomUUID() }) -> { render() -> string, setActive(bool) }`
  - 钩子：`data-holdings="side | submit | void | opening-submit | refresh"`；表单控件 `id` 为 `trade-symbol`、`trade-qty`、`trade-price`、`trade-date`、`opening-cash`。

页面：

1. `.wb-tiles` 四块：仓位（`${整数}%`，小字 `现金 ${千分位}`）、今天（金额和百分比，带正负号和涨跌色）、浮动盈亏（同上）、持有（`${n} 只`）。数值为 `null` 时显示"—"。
2. 左栏"手里的票"：表头"数量 / 现价 / 浮动盈亏 / 提醒"，每只一行：名字和"自己买的"、`${qty} 股` 和 `成本 ${avgCost}`、现价和今天涨跌、浮动盈亏百分比和 `持有 ${holdDays} 天`（今天买的写"今天买入"，`holdDays` 为 `null` 时不写天数）、提醒（没有就写"没有提醒"）。下面一行说明：`提醒只来自三处：打法写明的卖出规则、交易所的规则、消息页标了"注意"的公告。`
3. 右栏"记一笔"：买入/卖出切换；证券、数量、成交价、成交日期（缺省今天）四个带 `<label>` 的输入；按钮"记下"；说明 `工作台不下单，只记你告诉它的成交。记错了可以撤销，不能改。`
4. 右栏"最近的记录"：每条一行，后面一个"撤销"；已撤销的划掉并写"已撤销"。
5. 还没有任何记录时，左栏换成：`还没有记录。先记期初的现金和已有持仓，或者直接记第一笔成交。`，下面是"记期初"表单（现金必填）。

状态文字：

| 情况 | 文字 |
|---|---|
| `quoteState === "unavailable"` | `行情暂时拿不到，盈亏先不算。` |
| `incomplete > 0` 且行情可用 | `有 ${n} 只没有报价，合计不含它们。` |
| `cashNegative` | `现金算出来是负的，检查一下期初现金。` |
| `damagedLines > 0` | `成交记录文件里有 ${n} 行读不出来，没有计入。` |
| 服务端 422 或 409 | 返回的 `error.message` |
| 请求没发出去 | `没记上，网络不通。再点一次"记下"会接着记这一笔，不会重复。` |

行为：

- 取数：`setActive(true)` 时取一次，之后和行情页一样 15 秒或 60 秒轮询（看 `view` 里没有 `session`，这里固定 30 秒），不可见时停。
- 提交：一次只允许一个在途请求，在途时"记下"是禁用状态。`opId` 在用户开始填一笔时生成；请求没发出去（`fetch` 抛错）时保留同一个 `opId`，下次点击重发；收到任何 HTTP 响应后（成功或被拒）才换新的。
- 成功后清空表单、重新取数；返回的 `warnings` 用 `toast` 提示。
- 数量和成交价转成数字再发。金额显示取整、带千分位；负数用"−"（U+2212），正的盈亏带"+"；百分比一位小数，仓位取整。

- [ ] **Step 1: 写失败的测试**

```js
test("tiles, rows and the T+1 reminder", async (t) => {
  const f = fixture(t, () => VIEW);                       // VIEW 用任务 4 第一条测试算出来的那份视图
  f.page.setActive(true); await settle();
  const html = f.page.render();
  assert.match(html, /仓位[\s\S]*38%[\s\S]*现金 98,816/);
  assert.match(html, /今天[\s\S]*−344[\s\S]*浮动盈亏[\s\S]*\+492[\s\S]*持有[\s\S]*3 只/);
  assert.match(html, /sh600261[\s\S]*2000 股[\s\S]*成本 11\.98[\s\S]*今天买入[\s\S]*今天买的，明天才能卖/);
  assert.match(html, /sz002242[\s\S]*持有 6 天[\s\S]*没有提醒/);
  assert.match(html, /工作台不下单，只记你告诉它的成交。/);
});

test("submitting posts one guarded request even when clicked twice", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? { record: { id: "r9" }, duplicate: false, warnings: [] } : VIEW), { fields: { "trade-symbol": "002242", "trade-qty": "100", "trade-price": "37.2", "trade-date": "2026-12-04" } });
  f.page.setActive(true); await settle();
  f.click("submit"); f.click("submit"); await settle();
  const posts = f.calls.filter((c) => c.o?.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/holdings/trades");
  assert.equal(posts[0].o.headers["X-Workbench-Token"], "tok");
  assert.deepEqual(JSON.parse(posts[0].o.body), { opId: "op-1", side: "buy", symbol: "002242", qty: 100, price: 37.2, tradeDate: "2026-12-04" });
});

test("a network failure keeps the same opId for the retry", async (t) => {
  let down = true;
  const f = fixture(t, (url, o) => { if (o?.method === "POST" && down) throw new TypeError("fetch failed"); return o?.method === "POST" ? { record: {}, duplicate: false, warnings: [] } : VIEW; }, { fields: FIELDS });
  f.page.setActive(true); await settle();
  f.click("submit"); await settle();
  assert.match(f.page.render(), /没记上，网络不通。/);
  down = false; f.click("submit"); await settle();
  const ids = f.calls.filter((c) => c.o?.method === "POST").map((c) => JSON.parse(c.o.body).opId);
  assert.deepEqual(ids, ["op-1", "op-1"]);
});

test("a refusal shows the server's reason", async (t) => {
  const f = fixture(t, (url, o) => (o?.method === "POST" ? httpError(422, { error: { code: "INSUFFICIENT_SELLABLE", message: "可卖数量不够：今天买的明天才能卖。" } }) : VIEW), { fields: FIELDS });
  f.page.setActive(true); await settle();
  f.click("submit"); await settle();
  assert.match(f.page.render(), /可卖数量不够：今天买的明天才能卖。/);
});

test("quotes down: quantities stay, results are dashes with a plain reason", async (t) => {
  const f = fixture(t, () => ({ ...VIEW, quoteState: "unavailable", marketValue: null, positionRatio: null, todayPnl: null, floatingPnl: null, incomplete: 3, positions: VIEW.positions.map((p) => ({ ...p, last: null, changePercent: null, floatingPct: null })) }));
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /行情暂时拿不到，盈亏先不算。[\s\S]*2000 股[\s\S]*成本 11\.98/);
});

test("nothing recorded yet: the opening form, not an empty table", async (t) => {
  const f = fixture(t, () => ({ empty: true, hasOpening: false, positions: [], records: [], cash: 0, quoteState: "fresh" }));
  f.page.setActive(true); await settle();
  assert.match(f.page.render(), /还没有记录。先记期初的现金和已有持仓，或者直接记第一笔成交。[\s\S]*opening-cash/);
});
```

`fixture` 给页面注入 `getToken: () => "tok"`，并在核心板块那份的基础上多做两件事：`document.querySelector("#trade-symbol")` 这类调用按 `fields` 返回 `{ value }`；`newOpId` 注入成依次返回 `"op-1"`、`"op-2"` 的计数器。`httpError(status, body)` 返回 `{ ok: false, status, json: async () => body }`。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/holdings-page.test.mjs`，Expected: FAIL。
- [ ] **Step 3: 实现。** 证券输入原样发给服务端，前缀由服务端补（任务 3 的 `normalizeTrade`）。
- [ ] **Step 4: 确认通过** — Expected: 6 个测试 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/holdings-page.js frontend/test/holdings-page.test.mjs frontend/package.json
git commit -m "feat(ui): holdings page with manual trade recording"
```

---

### Task 15: 进化页（先放周期研判和 AI 分析）

**Files:**
- Create: `frontend/evolution-page.js`
- Modify: `frontend/analysis-ui.js`、`frontend/test/analysis-ui.test.mjs`
- Test: `frontend/test/evolution-page.test.mjs`

**Interfaces:**
- Consumes: `createCycleReviewUI({ onChange })`、`createAnalysisUI({ onChange, toast, getSymbols })`（现有）。
- Produces:
  - `EVOLUTION_SUBS = [["today", "今天"], ["changes", "改动"], ["cycle", "周期研判"], ["ai", "AI 分析"]]`
  - `createEvolutionPage({ onChange, toast, getSymbols, cycleReviewUI, analysisUI }) -> { render(sub) -> string, setActive(active: boolean, sub: string) }`；后两个参数缺省用现有工厂创建。
  - 子页导航是 `<nav class="wb-subnav">`，里面四个 `<a href="#evolution/<sub>">`，当前项 `aria-current="page"`。`sub` 不认识时按 `"today"`。
  - `today` 和 `changes`：`.wb-empty`，文字 `"今天"和"改动"两页还没接上，要等进化账本接入（第二段）。周期研判和 AI 分析可以照常用。`
  - `cycle`：`cycleReviewUI.render()`。
  - `ai`：`analysisUI.actions()`、`analysisUI.render()`、`analysisUI.sourcePanel()`，最后一个 `<details>`"运行环境"里放 `analysisUI.runtimeMarkup()`。
  - 只有当前显示的子页对应的模块是激活的：`setActive(true, "ai")` → `analysisUI.setActive(true)`、`cycleReviewUI.setActive(false)`；`setActive(false, …)` 两个都关。
- 改 `analysis-ui.js`：删掉 `sourcePanel()` 里带 `data-mode="demo"` 的链接（类名 `.analysis-demo-link`，文字"查看合成研究示例"），删掉 `runtimeMarkup()` 里提到"模拟模式"的句子。别的不动。

- [ ] **Step 1: 写失败的测试**

```js
const stub = (name) => { const log = []; return { log, render: () => `<section id="${name}"></section>`, actions: () => "<i>actions</i>", sourcePanel: () => "<i>source</i>", runtimeMarkup: () => "<i>runtime</i>", setActive: (on) => log.push(on) }; };

test("four sub-pages; the first two say plainly that they are not connected yet", () => {
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: stub("cycle"), analysisUI: stub("ai") });
  const html = page.render("today");
  assert.match(html, /href="#evolution\/today"[^>]*aria-current="page"[\s\S]*href="#evolution\/changes"[\s\S]*href="#evolution\/cycle"[\s\S]*href="#evolution\/ai"/);
  assert.match(html, /两页还没接上，要等进化账本接入（第二段）。周期研判和 AI 分析可以照常用。/);
  assert.equal(page.render("nonsense"), html);
  assert.match(page.render("cycle"), /<section id="cycle">/);
  assert.match(page.render("ai"), /actions[\s\S]*<section id="ai">[\s\S]*source[\s\S]*运行环境[\s\S]*runtime/);
});

test("only the visible sub-page's module is active", () => {
  const cycle = stub("cycle"), ai = stub("ai");
  const page = createEvolutionPage({ onChange() {}, toast() {}, getSymbols: () => [], cycleReviewUI: cycle, analysisUI: ai });
  page.setActive(true, "ai"); page.setActive(true, "cycle"); page.setActive(false, "cycle");
  assert.deepEqual(ai.log, [true, false, false]);
  assert.deepEqual(cycle.log, [false, true, false]);
});
```

在 `test/analysis-ui.test.mjs` 里加一条：`sourcePanel()` 和 `runtimeMarkup()` 的输出都不匹配 `/data-mode|模拟模式|合成研究示例/`。该文件里原来断言这几个字样存在的用例相应改掉。

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/evolution-page.test.mjs test/analysis-ui.test.mjs`，Expected: FAIL。
- [ ] **Step 3: 实现 `evolution-page.js`，改 `analysis-ui.js`。**
- [ ] **Step 4: 确认通过** — Run: `cd frontend && npm test 2>&1 | tail -8`，Expected: 全部 PASS。
- [ ] **Step 5: 提交**

```bash
git add frontend/evolution-page.js frontend/analysis-ui.js frontend/test/evolution-page.test.mjs frontend/test/analysis-ui.test.mjs frontend/package.json
git commit -m "feat(ui): evolution page hosting cycle review and analysis"
```

---

### Task 16: 换外壳，删旧页

**Files:**
- Create: `frontend/shell-ui.js`
- Rewrite: `frontend/app.js`、`frontend/index.html`
- Delete: `frontend/data.js`、`frontend/market-ui.js`、`frontend/styles.css`
- Modify: `frontend/server.mjs`（静态白名单）、`frontend/package.json`（`check` 脚本、`description`）、`frontend/README.md`
- Test: `frontend/test/shell-ui.test.mjs`、`frontend/test/static-route.test.mjs`

**Interfaces:**
- Consumes: 任务 12 到 15 的四个页面模块，`GET /api/session`。
- Produces:
  - `TABS = [["market", "行情"], ["mode", "模式"], ["news", "消息"], ["holdings", "持仓"], ["evolution", "进化"]]`
  - `routeFromHash(hash) -> { tab, sub }`：`"#evolution/ai"` → `{ tab: "evolution", sub: "ai" }`；`""`、`"#"`、不认识的、旧的 `"#overview"` 和 `"#watchlist"` → `{ tab: "market", sub: null }`。
  - `renderShell({ tab, phaseLabel, clock, pageHtml, theme }) -> string`：`.wb-page` 里依次是顶栏（`.wb-logo`"轮回"、`<nav class="wb-nav" aria-label="一级栏">` 五个 `<a href="#<id>">`、`.wb-phase`、`.wb-clock`、`<span class="wb-chip is-off">模式未接入</span>`）、`<main>` 里的 `pageHtml`、`.wb-foot`（一个切换深浅色的按钮，`data-action="theme"`，浅色时写"深色"，深色时写"浅色"）。
  - `placeholderPage(tab) -> string`：`mode` → `模式和纠错还没接上。它们要读进化账本，在第二段接入。`；`news` → `消息栏还没接上，在第三段接入。`
  - `app.js`（启动代码，不写测试）：
    - 每 30 秒取一次 `/api/session`，把 `label` 放进时段标签，把 `requestToken` 存起来给各页的 `getToken`；取不到时时段写"—"。
    - 时钟用 `Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })`，每 15 秒刷新。
    - `hashchange` 时切页：先把离开的页 `setActive(false)`，再把进入的页 `setActive(true)`。
    - 整个 `#app` 重新渲染（各页的 `onChange` 都指到这里），保留页面滚动位置。
    - 保留 `openModal(title, bodyHtml, footerHtml = "")`、`closeModal()`、`toast(text)` 三个助手和 `data-action="close-modal"`；`index.html` 里保留 `<dialog id="modal" class="modal">` 和 `#toast.toast`。
    - 深浅色存在 `localStorage` 的 `lunhui.theme.v1`，写到 `document.body.dataset.theme`。
    - AI 分析的 `getSymbols` 是 `() => [...INDICES, ...marketPage.getWatch().slice(0, 4)]`，和旧外壳一样，持仓不参与。
  - 静态白名单改成：`index.html`、`app.js`、`shell-ui.js`、`market-page.js`、`theme-editor.js`、`holdings-page.js`、`evolution-page.js`、`market-defaults.js`、`core-sector-ui.js`、`cycle-review-ui.js`、`cycle-review-data.js`、`analysis-ui.js`、`workbench.css`、`legacy-modules.css`、`favicon.svg`。
  - `index.html`：`<link>` 两个新样式文件，`<script type="module" src="app.js">`，`<title>轮回</title>`。

- [ ] **Step 1: 写失败的测试**

```js
// test/shell-ui.test.mjs
test("five tabs in the agreed order, the current one marked", () => {
  const html = renderShell({ tab: "holdings", phaseLabel: "盘中", clock: "10:42", pageHtml: "<p>页</p>", theme: "light" });
  assert.match(html, /href="#market"[^>]*>行情[\s\S]*href="#mode"[^>]*>模式[\s\S]*href="#news"[^>]*>消息[\s\S]*href="#holdings"[^>]*aria-current="page"[^>]*>持仓[\s\S]*href="#evolution"[^>]*>进化/);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  assert.match(html, /wb-phase[^>]*>盘中[\s\S]*wb-clock[^>]*>10:42[\s\S]*模式未接入[\s\S]*<p>页<\/p>[\s\S]*data-action="theme"[^>]*>深色/);
  assert.doesNotMatch(html, /模拟研究|sidebar|data-mode/);
});

test("routes", () => {
  assert.deepEqual(routeFromHash("#evolution/ai"), { tab: "evolution", sub: "ai" });
  assert.deepEqual(routeFromHash("#holdings"), { tab: "holdings", sub: null });
  for (const h of ["", "#", "#overview", "#watchlist", "#plans", "#nope/x"]) assert.deepEqual(routeFromHash(h), { tab: "market", sub: null });
});

test("unbuilt tabs say when they arrive", () => {
  assert.match(placeholderPage("mode"), /模式和纠错还没接上。它们要读进化账本，在第二段接入。/);
  assert.match(placeholderPage("news"), /消息栏还没接上，在第三段接入。/);
});
```

```js
// test/static-route.test.mjs
test("the new browser files are served; server modules and deleted files are not", async (t) => {
  const { base } = await start(t);                        // createWorkbenchServer with empty fake services
  for (const name of ["", "app.js", "shell-ui.js", "market-page.js", "theme-editor.js", "holdings-page.js", "evolution-page.js", "workbench.css", "legacy-modules.css", "analysis-ui.js"])
    assert.equal((await fetch(`${base}/${name}`)).status, 200, name);
  for (const name of ["data.js", "market-ui.js", "styles.css", "workbench-store.mjs", "trades-ledger.mjs", "holdings-service.mjs", "themes-service.mjs", "server.mjs", "core-sector-config.mjs"])
    assert.equal((await fetch(`${base}/${name}`)).status, 404, name);
  const html = await (await fetch(base)).text();
  assert.match(html, /workbench\.css[\s\S]*legacy-modules\.css[\s\S]*app\.js/);
});
```

- [ ] **Step 2: 确认失败** — Run: `cd frontend && node --test test/shell-ui.test.mjs test/static-route.test.mjs`，Expected: FAIL。

- [ ] **Step 3: 实现 `shell-ui.js`，重写 `app.js` 和 `index.html`，删三个旧文件，改白名单和 `check` 脚本。** `check` 脚本里去掉 `app.js` 之外已删除的文件，加上本计划新建的全部文件。`package.json` 的 `description` 改成 `"Lunhui workbench: themes and leaders, holdings, evolution"`。

- [ ] **Step 4: 确认通过**

Run: `cd frontend && npm run check && npm test 2>&1 | tail -8`
Expected: 全部 PASS。

- [ ] **Step 5: 改 `README.md`。** 删掉讲"模拟研究"和四个合成页面的段落（原文第 95 到 102 行附近）和文件表里 `data.js`、`market-ui.js` 的行；加上五个一级栏各是什么、数据目录在哪和怎么改、三个新数据文件、"工作台不下单，只记成交"、涨停池接口不是官方承诺的接口。

- [ ] **Step 6: 提交**

```bash
git add -A frontend
git commit -m "feat(ui): five-tab shell; remove the synthetic demo pages"
```

---

### Task 17: 在浏览器里验收

**Files:** 不改代码。发现问题时回到对应任务修，补一条能抓住它的测试再提交。

- [ ] **Step 1: 用临时数据目录起服务**

```bash
cd frontend && LUNHUI_WORKBENCH_DATA="$(mktemp -d)" PORT=4173 node server.mjs
```

- [ ] **Step 2: 逐条过。** 用 superpowers:verification-before-completion，每条都要有看到的证据（截图或页面文字），不能凭印象。

  1. 五个一级栏都能打开，顺序是行情、模式、消息、持仓、进化；模式和消息是"还没接上"的说明。
  2. 浏览器控制台没有报错和警告。
  3. 宽度 390px 时页面没有横向滚动条。
  4. 行情栏：四个指数一行；题材一组一组，龙头在前并带"龙头"标记；切到"今天最强的"能看到按涨停家数排的榜，或者一句拿不到的说明；"按日期回看题材"展开后是原来的板块模块，换日期能用。
  5. 加一个题材、改一个题材、删一个题材，刷新页面后还在（或确实没了）。
  6. 持仓栏：记期初现金；记一笔买入；当天卖出这笔被拒绝并写明原因；记一笔过去日期的买入后卖出一部分；撤销一笔。每一步之后仓位、现金、持仓只数都对得上手算。
  7. 重启服务（同一个数据目录），持仓和题材还在。
  8. 进化栏的"周期研判"三个视图和换日期照常；"AI 分析"能看到状态，**不要点运行**（会调用模型）。新工作树里没有 `.env.local`，显示"未配置"是预期的。
  9. 深浅色切换后各栏都看得清，刷新后记得住。
  10. 时段标签和北京时间对得上。

- [ ] **Step 3: 确认真实数据目录没被碰过**

Run: `ls -la ~/.lunhui/workbench 2>/dev/null || echo "not created"`
Expected: `not created`，或者里面没有本次测试写入的文件。

- [ ] **Step 4: 写汇报。** 列出每条的结果、2027 年日历有没有补上、测试总数（对照 Task 0 的 N0）、还没做的事（第二、三份计划的内容）。
