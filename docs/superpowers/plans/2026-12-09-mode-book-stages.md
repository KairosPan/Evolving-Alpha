# 模式按书的两层来叫、修复接在退潮后 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 看盘判模式时记得"现在的模式"：修复只接在退潮或修复后面，其余"赚钱效应、高标回落"判成回踩（用发酵那一行），混沌、启动接在退潮或混沌、修复后面；页面写出每个名字在书里的位置。

**Architecture:** `readCycle` 不动。新加纯函数 `judgeStage(snapshot, current)`（`cycle-reading.mjs`）把读数和现在的模式合成判定；`market-looks.mjs` 写看盘记录时用它；"现在的模式"由 `mode-service.mjs` 的新方法 `modeNow(date)` 给（有预案看预案，没有看看盘记录）。页面用 `mode-words.js` 里的书里位置表和"名字与所用行不同"的判断。

**Tech Stack:** Node 22 ESM，`node --test`，无新依赖，无新浏览器文件。

**Spec:** `docs/superpowers/specs/2026-12-09-mode-book-stages-design.md`

## Global Constraints

- 判定规则按设计"怎么判"表的顺序，取第一条成立的；读数"看不出"时判定为 null。
- 线不变：涨停 60 家、3 板。
- 新名字只有"回踩"，用 `EXPANSION` 那一行。
- 不改引擎、`packages/`、`batch-1.json`；不加浏览器文件（`server.mjs` 的白名单不变）。
- 以前的看盘记录不改写，读法不变。
- 页面不给买卖建议，不显示书里"模式选择"那一列。

## Review Focus

- 没有任何看盘记录、也没有账本时（刚装好）：现在的模式是 null，修复读数判成回踩，不报错。→ Task 1、Task 2 测试。
- 放弃计划以后（预案的 current 是 null）：照样判、照样记，不切。→ Task 2 测试。
- 旧记录里 `judged.stage` 是旧口径"修复"：复盘、模式栏照样显示"修复"、用修复那一行。→ Task 3 测试。
- 看不全的看盘（`judged` 为 null）：复盘的周期理解退回用读数。→ Task 3 测试。
- 分歧的现有说法（"分歧时用这一行""用「未知」那一行"）不变。→ Task 3 测试。

---

### Task 1: 判定函数和书里的位置

**Files:**
- Modify: `frontend/cycle-reading.mjs`, `frontend/mode-words.js`
- Test: `frontend/test/cycle-reading.test.mjs`, `frontend/test/mode-words.test.mjs`

**Interfaces:**
- Produces: `judgeStage(snapshot, current) -> { stage, mode, because } | null`，`snapshot` 是 cycle service 的那份（`reading.stage`、`reading.effect`、`reading.because`、`limitUp.count`、`limitUp.maxHeight`），`current` 是模式 id 或 null。
- Produces: `STAGE_TO_MODE.回踩 === "EXPANSION"`；`bookPlace(stage) -> string`（设计"页面上怎么说"表的右列，未知的名字给 ""）；`rowOf(stage) -> modeId|null`；`splitStage(stage) -> boolean`（名字和所用行的名字不同：分歧、回踩）；常量 `SWING_NOTE = "书里的震荡期 [P0280] 这里分不出来，会落在退潮、分歧、回踩里。"`。

- [ ] **Step 1: 写失败的测试**：`judgeStage` 每条规则一例（启动：current CHAOS/REPAIR + 赚钱 + 涨停 ≥60 且读数非高潮；回踩：读数修复 + current 为 EXPANSION、UNKNOWN、IGNITION、null；修复：读数修复 + current RETREAT 或 REPAIR；混沌：current RETREAT + 最高板 ≤3 + 读数非退潮；退潮读数在 current RETREAT 下仍是退潮；读数 null → null）。理由 = 读数理由 + 设计里那半句，例如回踩 `"赚钱效应，高标回落。之前不在退潮，算主升期里的回踩。"`。`bookPlace("回踩")` 含 `[P0429]`；`splitStage` 对分歧、回踩为 true，对修复、发酵为 false。
- [ ] **Step 2: 跑 `cd frontend && node --test test/cycle-reading.test.mjs test/mode-words.test.mjs`，确认失败。**
- [ ] **Step 3: 实现**（`cycle-reading.mjs` 从 `mode-words.js` 引 `STAGE_TO_MODE`）。
- [ ] **Step 4: 再跑，确认通过。**
- [ ] **Step 5: 提交** `feat(mode): judge the stage with the mode in force: 修复 only after 退潮, 回踩 otherwise`

### Task 2: 看盘时用现在的模式

**Files:**
- Modify: `frontend/market-looks.mjs`, `frontend/mode-service.mjs`, `frontend/server.mjs`
- Test: `frontend/test/market-looks.test.mjs`, `frontend/test/mode-service.test.mjs`

**Interfaces:**
- Consumes: `judgeStage`（Task 1）。
- Produces: `createMarketLooks({ ..., current })`，`current: async (date) => modeId|null`，默认 `(date) => marketOn(store, date)?.mode ?? null`；`modeService.modeNow(date) -> Promise<modeId|null>`：预案的日期是 `date` 时给预案现在的模式（放弃了是 null），否则按看盘记录（`marketOn`）。`server.mjs` 把 `current: (date) => modeService().modeNow(date)` 传给看盘。

- [ ] **Step 1: 写失败的测试**：前一交易日收盘判退潮、今天 10:00 读数修复 → 记录 `judged` 为 `{ stage: "修复", mode: "REPAIR" }`；前一交易日收盘判发酵 → `{ stage: "回踩", mode: "EXPANSION" }`；手动刷新同样判；`modeNow` 有预案时给 `plan.current`，放弃后给 null，没预案时给看盘记录的模式。
- [ ] **Step 2: 跑 `node --test test/market-looks.test.mjs test/mode-service.test.mjs`，确认失败。**
- [ ] **Step 3: 实现。** `take()` 在 `cycle.look` 之后、算 `judged` 之前 `await current(day)`；取不到（抛错）当 null。
- [ ] **Step 4: 再跑，确认通过；跑全部 `npm test`。**
- [ ] **Step 5: 提交** `feat(mode): a look judges with the mode in force`

### Task 3: 页面

**Files:**
- Modify: `frontend/mode-page.js`, `frontend/cycle-view.js`, `frontend/review-page.js`
- Test: `frontend/test/mode-page.test.mjs`, `frontend/test/cycle-view.test.mjs`, `frontend/test/review-page.test.mjs`

**Interfaces:**
- Consumes: `bookPlace`、`splitStage`、`rowOf`、`SWING_NOTE`（Task 1）。
- Produces: `cycleHtml(cycle, mode, judged = null)`。

- [ ] **Step 1: 写失败的测试**：
  - 没预案、市场判回踩：大字"回踩"，七格亮"发酵"且注"回踩时用这一行"，大字下有 `书里：` 加 `bookPlace("回踩")`；打法那块标题含"回踩（用「发酵」那一行）"。
  - 有预案、市场切到回踩：那句写"预算用引擎「发酵」那一行。"。
  - 分歧照旧：注"分歧时用这一行"、"分歧（用「未知」那一行）"。
  - 旧记录 `judged.stage` 为"修复"：大字"修复"，书里那行是修复的。
  - "盘中盯这几条"的"看像…"用 `judged.stage`；没有 judged 用读数；末尾有 `SWING_NOTE`。
  - 复盘的周期理解：有 judged 写"像「回踩」"和判定的理由、书里那行、`SWING_NOTE`；judged 为 null 退回读数。
- [ ] **Step 2: 跑 `node --test test/mode-page.test.mjs test/cycle-view.test.mjs test/review-page.test.mjs`，确认失败。**
- [ ] **Step 3: 实现。** `railHtml` 的 `split` 由布尔改成名字（或 null）；三处 `=== "分歧"` 改用 `splitStage`。
- [ ] **Step 4: 再跑；跑全部 `npm test`。**
- [ ] **Step 5: 提交** `feat(mode): the book's place under each name; 回踩 on the 发酵 row`

### Task 4: 隔离副本看页面

- [ ] 用一个临时数据目录（`LUNHUI_WORKBENCH_DATA`）和另一个端口起一份工作台，写入做好的看盘记录：前一交易日 15:00 判发酵，今天 10:00 判回踩。东方财富、腾讯都不请求（看盘服务不启动，只读记录）。
- [ ] 浏览器打开模式栏和复盘栏，截图核对大字、书里那行、七格的注、打法标题、周期理解。
- [ ] 不碰 4174 的常驻服务。
