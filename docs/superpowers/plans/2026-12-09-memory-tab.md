# 记忆栏第一版 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 工作台多一个"记忆"栏：装《轮回》里还没用上的内容（第一批是"情绪周期"整理成的卡片）和所有者自己定的规矩，有一个读的接口，所有者能在页面上记一条、作废一条。

**Architecture:** 书的部分是仓库里的数据（`references/lunhui/in-app.json` 和 `references/lunhui/cards/*.json`），由服务端模块 `memory-book.mjs` 读取和校验；所有者的规矩是数据目录里只追加的 `memory.jsonl`，由纯函数 `memory-rules.mjs` 校验和折算；`memory-service.mjs` 把两样拼成 `GET /api/memory` 的一份答复。页面 `memory-page.js` 一次读全，搜索在浏览器里做。

**Tech Stack:** Node 22，原生 JavaScript（ES 模块），`node --test`，无新依赖。

**Spec:** `docs/superpowers/specs/2026-12-09-memory-tab-design.md`（所有者 12-09 确认）。视觉稿：设计画布第三排 `Memory`、`MemBook`、`MemMine` 三块画板。

## Global Constraints

- 在分支 `claude/memory-tab` 上做，从现在的 `main` 拉出；设计稿和这份计划随第一个提交进分支。每个任务在分支上提交。推送、开 PR、合并、重启常驻服务（4174），都要所有者亲口说。
- 不加依赖；不调用模型；不发对外请求。
- 不改：`references/lunhui/extracted.txt`、`paragraphs.json`、`tables.json`、`manifest.json`、`packages/`、`apps/`、引擎、锁、`analysis-contract.mjs`、模式怎么判。
- 写接口都进 `server.mjs` 的 `apiRoutes`（分发器统一校验 `X-Workbench-Token`），不带查询参数；服务的拒绝用 `LedgerError`（`trades-ledger.mjs`），`OPERATION_CONFLICT` 回 409，其余回 422。
- 数据目录的文件经 `workbench-store.mjs` 的 `appendLine` / `readLines` 读写。
- 十个阶段，顺序固定：混沌、启动、发酵、回踩、高潮、分歧、震荡、退潮、修复、不分阶段。
- 四个类别：`see` 看什么、`do` 做什么、`dont` 别做什么、`case` 书里的例子。
- 卡片的话不超过 120 个字；所有者的话 1 到 300 个字；来历不超过 200 个字（都按 `Array.from(text).length` 数）。
- 页面上的固定说法（照抄）：
  - 常驻小字：`书里的话没有检验过，不是系统给的买卖建议。`
  - 没核对的提示：`这一章的卡片还没经你核对。`
  - 作废的确认：`确定作废？再点一次`
  - 谁记的：所有者是 `你记的`，Claude 代记是 `Claude 替你记的`
- 页面里放进标记的一切文字都经 `esc()`（`page-io.js`）。
- `app.js` 引入新页面是最后一个代码任务（常驻进程重启前会拒发新的浏览器文件，刷新即白屏）。

## Review Focus

1. 所有者在"记一条"框里打字时，别的栏（消息栏的数字）每隔一阵重画整页：草稿和搜索词要留住，不能被清空。→ Task 6 的 `draft survives a redraw` 测试。
2. 地址栏里的阶段是乱的或解不开的百分号编码（`#memory/stage/%E0`、`#memory/stage/不存在`）：照常打开，选中默认阶段，不报错。→ Task 6 的 `a stage the route cannot name falls back` 测试。
3. 所有者写进去的话带 `<`、`"`、`&`：页面上原样显示，不成为标记。→ Task 6 的 `owner text is escaped everywhere` 测试。
4. 书的文件读不到、卡片文件不是合法 JSON：接口照常回答，所有者的规矩照常给出，页面写明哪个文件读不到。→ Task 4 的 `a book file that cannot be read` 测试。
5. 点"记下"后没等到答复（断网、超时）再点一次：只记一条。→ Task 6 的 `a retry after no answer reuses the opId` 测试，Task 3 的同标识测试。

---

### Task 1: 书的读取和"已在 app"清单

**Files:**
- Create: `frontend/memory-book.mjs`
- Create: `frontend/memory-in-app.mjs`（命令行：重新数一遍，`--write` 时写文件）
- Create: `references/lunhui/in-app.json`（由脚本生成）
- Modify: `frontend/package.json`（加 `"memory:in-app": "node memory-in-app.mjs --write"`）
- Modify: `frontend/mode-words.js`（加两个常量）
- Test: `frontend/test/memory-book.test.mjs`

**Interfaces:**
- Produces（`mode-words.js`，服务端和页面共用）：
  - `MEMORY_STAGES: readonly string[]`（上面十个，按顺序）
  - `ANY_STAGE = "不分阶段"`
- Produces（`memory-book.mjs`，只给服务端）：
  - `REPO_ROOT: string`（仓库根目录的绝对路径）
  - `CHAPTERS: readonly { id, name, ranges: [number, number][] }[]`，九章照设计稿 5.2 的表：`big-cycle` 大周期 [[19,155]]、`emotion-cycle` 情绪周期 [[156,451]]、`kuihua` 葵花宝典 [[452,646]]、`dragon` 龙头与接力 [[647,1296]]、`board-switch` 盘面指标、切换轮动挖掘套利 [[1297,1502]]、`new-shares` 新股、次新、转债 [[1503,1609]]、`expectation` 预期 [[1610,1647]]、`cycle-extra` 周期补充 [[1648,1708]]、`rest` 其余（目录、纪律、大基金） [[1,18],[1709,9999]]
  - `KINDS: readonly [string, string][]`（`[["see","看什么"],["do","做什么"],["dont","别做什么"],["case","书里的例子"]]`）
  - `chapterOf(id: string): string | null`（`"P0380"` → `"emotion-cycle"`）
  - `citedIds(text: string): string[]`（文本里出现的段落编号；`P1108–P1113`、`P0011-P0012` 这种区间展开，区间超过 200 段只取起点；不去掉书里没有的）
  - `scanInApp(root = REPO_ROOT, bookIds: Set<string>): { v: 1, paragraphs: Record<string, string[]> }`：值是"在哪"的键，取 `mode`、`cycle`、`playbooks`、`other`，排好序去重；键按编号排序
  - `readBook(root = REPO_ROOT): { paragraphs: Map<string,string>, sha256: string|null, inApp: Record<string,string[]>, cardFiles: { name: string, data: object|null }[], problems: string[] }`：任何文件读不到或不是合法 JSON，都只在 `problems` 里加一句（`书的段落文件读不到。`、`"已在 app"清单读不到。`、`卡片文件 ${name} 读不出来。`），其余照常

- [ ] **Step 1: 建分支**

```bash
cd /Users/pan/Desktop/self-evolve/evolving-alpha && git switch -c claude/memory-tab
git add docs/superpowers/specs/2026-12-09-memory-tab-design.md docs/superpowers/plans/2026-12-09-memory-tab.md
git commit -m "docs(memory): design and plan for the 记忆 tab"
```

- [ ] **Step 2: 写失败的测试** `frontend/test/memory-book.test.mjs`

```js
test("the nine chapters cover the book: 1206 paragraphs, each in exactly one chapter", () => {
  // totals per chapter, from paragraphs.json: 104, 202, 151, 453, 138, 61, 31, 48, 18
});
test("citedIds expands ranges and keeps single ids", () => {
  assert.deepEqual(citedIds("见 P0372、P1108–P1110 和 P0011-P0012"), ["P0372", "P1108", "P1109", "P1110", "P0011", "P0012"]);
  assert.deepEqual(citedIds("P0001-P0900"), ["P0001"]); // a range over 200 is taken as its start
});
test("scanInApp counts only what the running app cites, and only paragraphs the book has", () => {
  const scan = scanInApp(REPO_ROOT, bookIds);
  assert.ok(!("P1111" in scan.paragraphs) && !("P1112" in scan.paragraphs)); // cited in a range, not in the book
  assert.deepEqual(scan.paragraphs.P0375, ["mode"]);
  assert.deepEqual(scan.paragraphs.P0429, ["cycle", "mode"]);
  assert.deepEqual(scan.paragraphs.P0980, ["playbooks"]);
  assert.ok(!("P1640" in scan.paragraphs)); // analysis-contract.mjs does not count
});
test("in-app.json is what the code cites now: run `npm run memory:in-app` when this fails", () => {
  assert.deepEqual(JSON.parse(readFileSync(IN_APP)), scanInApp(REPO_ROOT, bookIds));
});
test("readBook reads what is there and says what is not", () => {
  // a temp root with only paragraphs.json: paragraphs read, problems name the missing in-app list
});
```

- [ ] **Step 3: 跑测试，确认失败**

Run: `cd frontend && node --test test/memory-book.test.mjs`
Expected: FAIL，`memory-book.mjs` 不存在。

- [ ] **Step 4: 实现 `mode-words.js` 的两个常量和 `memory-book.mjs`**

扫描的文件：`frontend/` 下所有 `.js`、`.mjs`，不进 `node_modules/`、`test/`，不要 `*.test.mjs`、`analysis-contract.mjs`、名字以 `memory-` 开头的；加上 `packages/playbooks/data/*.json`。"在哪"按文件名：`mode-words.js` → `mode`；`cycle-reading.mjs`、`cycle-view.js` → `cycle`；`playbook-book-notes.mjs`、`batch-1.json` → `playbooks`；别的 → `other`。书的指纹取 `references/lunhui/manifest.json` 的 `sha256`。

- [ ] **Step 5: 写 `memory-in-app.mjs` 并生成清单**

不带参数时打印"清单里有、代码里没有"和"代码里有、清单里没有"的编号；带 `--write` 时写 `references/lunhui/in-app.json`（两格缩进，末尾换行）。

Run: `cd frontend && npm run memory:in-app && node -e "console.log(Object.keys(JSON.parse(require('fs').readFileSync('../references/lunhui/in-app.json')).paragraphs).length)"`
Expected: `66`

- [ ] **Step 6: 跑测试，确认通过**

Run: `cd frontend && node --test test/memory-book.test.mjs`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add frontend/memory-book.mjs frontend/memory-in-app.mjs frontend/mode-words.js frontend/package.json frontend/test/memory-book.test.mjs references/lunhui/in-app.json
git commit -m "feat(memory): read the book and list the paragraphs the app already uses"
```

---

### Task 2: 卡片文件的格式和校验

**Files:**
- Modify: `frontend/memory-book.mjs`
- Test: `frontend/test/memory-cards.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `CHAPTERS`、`KINDS`、`chapterOf`、`readBook`、`MEMORY_STAGES`、`ANY_STAGE`。
- Produces:
  - 卡片文件 `references/lunhui/cards/<章 id>.json` 的格式：
    ```
    { v: 1, chapter: "emotion-cycle", bookSha256: string, reviewedOn: "YYYY-MM-DD" | null,
      rows: [{ from: "P0161", to: "P0164", label: "混沌期/情绪冰点", stages: ["混沌"] }],
      cards: [{ id: "ec-001", text: string, kind: "see"|"do"|"dont"|"case", stages?: string[], sources: ["P0374"] }],
      skipped: [{ id: "P0157", why: "表头" }] }
    ```
  - `cardStages(card, rows): string[]`：卡片自己写了 `stages` 就用它，否则用它第一个出处所在那一行的 `stages`；都没有是 `[]`
  - `checkCardFile(name: string, data: object, book: { paragraphs, sha256, inApp }): string[]`：每违反一条规矩一句话，全对是 `[]`
  - `inAppNote(stage: string, rows: Row[], inApp: Record<string,string[]>): string`：这个阶段的行里有哪些段已在 app；没有是 `""`

`checkCardFile` 的规矩（设计稿 5.3）：

1. 文件名是 `<chapter>.json`，`chapter` 是九章之一；`bookSha256` 等于书的指纹；`reviewedOn` 是 `null` 或日期。
2. 每一行：`from`、`to` 都在书里、都在这一章、`from` 不在 `to` 后面，行和行不重叠；`stages` 非空，都在十个里。
3. 每张卡片：编号匹配 `/^[a-z0-9-]+$/` 且不重复；话 1 到 120 个字；类别是四个之一；写了 `stages` 时非空、都在十个里，"不分阶段"不和别的一起出现；`cardStages` 非空；出处非空，每段都在书里、在这一章、不在"已在 app"清单里。
4. 卡片的话里每个数字（`/\d+(?:\.\d+)?/`）都出现在它出处原文拼起来的文字里。
5. 每个 `skipped`：在书里、在这一章、不在清单里、没有被卡片引用、`why` 非空。
6. 这一章每一段不在清单里的，要么被卡片引用，要么在 `skipped` 里。

`inAppNote` 的说法："这个阶段书里有 {n} 段已经做进{地方}，不在这里重复：{编号用、连起来}。" 地方由"在哪"换成栏名再去重，顺序 模式栏、复盘栏、打法库、工作台别处：`mode` → 模式栏；`cycle` → 模式栏、复盘栏；`playbooks` → 打法库；`other` → 工作台别处。一个地方直接写；两个用"和"；三个以上前面用"、"，最后一个用"和"。

- [ ] **Step 1: 写失败的测试** `frontend/test/memory-cards.test.mjs`

```js
// A small book fixture: chapter emotion-cycle paragraphs P0372–P0380, P0372/P0373/P0375 in the app.
test("a file that keeps every rule has no problems", () => assert.deepEqual(checkCardFile("emotion-cycle.json", good, book), []));
test("each broken rule is named", () => {
  // one mutation per rule above, each expecting one problem line matching its rule:
  // wrong sha; row outside the chapter; overlapping rows; unknown stage; 不分阶段 with another;
  // duplicate card id; text of 121 chars; unknown kind; source in the app; source in another chapter;
  // a number the sources do not have ("短则 4 天" over "短则3天"); skipped paragraph also cited;
  // a remaining paragraph neither cited nor skipped
});
test("a card takes the stages of its first source's row unless it names its own", () => {
  assert.deepEqual(cardStages({ sources: ["P0374"] }, rows), ["退潮"]);
  assert.deepEqual(cardStages({ sources: ["P0374"], stages: ["回踩"] }, rows), ["回踩"]);
});
test("inAppNote names the paragraphs already in the app, by tab", () => {
  assert.equal(inAppNote("退潮", rows, inApp), "这个阶段书里有 3 段已经做进模式栏，不在这里重复：P0372、P0373、P0375。");
  assert.equal(inAppNote("启动", mixedRows, mixedInApp), "这个阶段书里有 3 段已经做进模式栏、复盘栏和打法库，不在这里重复：P0191、P0192、P0195。");
  assert.equal(inAppNote("混沌", rows, inApp), "");
});
test("every card file in the repo keeps the rules", () => {
  // for each file in references/lunhui/cards/: checkCardFile(...) deep-equals []; no files is a pass
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd frontend && node --test test/memory-cards.test.mjs`
Expected: FAIL，`checkCardFile` 没有导出。

- [ ] **Step 3: 在 `memory-book.mjs` 实现 `cardStages`、`checkCardFile`、`inAppNote`，`readBook` 读 `references/lunhui/cards/` 下的每个 `.json`（目录不存在就是没有卡片）**

- [ ] **Step 4: 跑测试，确认通过**

Run: `cd frontend && node --test test/memory-cards.test.mjs test/memory-book.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add frontend/memory-book.mjs frontend/test/memory-cards.test.mjs
git commit -m "feat(memory): card files and the rules every card keeps"
```

---

### Task 3: 所有者的规矩（`memory.jsonl`）

**Files:**
- Create: `frontend/memory-rules.mjs`（纯函数）
- Test: `frontend/test/memory-rules.test.mjs`

**Interfaces:**
- Consumes: `LedgerError`（`trades-ledger.mjs`）、`MEMORY_STAGES`、`ANY_STAGE`。
- Produces:
  - 记录：
    - 规矩 `{ kind: "rule", id, opId, recordedAt, text, stages, by: "owner"|"claude", note: string|null }`
    - 作废 `{ kind: "void", id, opId, recordedAt, targetId }`
  - `RULES_FILE = "memory.jsonl"`
  - `normalizeRule(input): { opId, text, stages, by, note }`，不合规矩抛 `LedgerError("INVALID_RULE", 原因)`
  - `foldRules(records): { rules: RuleRecord[], byOp: Map<string, object>, byId: Map<string, object>, voided: Set<string>, bad: number }`：`rules` 是没作废的规矩，最新的在前；形状不对的记录、指向不存在的作废都不算，计进 `bad`
  - `planRule(records, input, { now: Date, newId: () => string }): { record, duplicate: boolean }`
  - `planVoid(records, targetId, { opId }, { now, newId }): { record, duplicate: boolean }`

`normalizeRule` 的规矩和原因（照抄）：

| 情况 | 原因 |
|---|---|
| 不是对象，或有 `opId text stages by note` 以外的键 | `记一条只能带操作标识、话、阶段、谁记的和来历。` |
| `opId` 不是 UUID | `操作标识不对，刷新页面后再试。` |
| 话去掉首尾空白后是空的 | `话不能是空的。` |
| 话超过 300 个字 | `话最多 300 个字。` |
| 阶段不是字符串数组，或有不认识的 | `阶段只能是：混沌、启动、发酵、回踩、高潮、分歧、震荡、退潮、修复、不分阶段。` |
| "不分阶段"和别的一起选 | `选了不分阶段，就不要再选别的阶段。` |
| `by` 不是 `owner` 或 `claude` | `谁记的只能是你或 Claude。` |
| 来历超过 200 个字 | `来历最多 200 个字。` |

话里的 `\r\n` 换成 `\n`；阶段去重、按十个的顺序排；没给阶段或给了空数组就是 `["不分阶段"]`；没给 `by` 是 `owner`；没给来历或来历是空白是 `null`。

同一个操作标识再来一次：内容一样回 `{ record: 原来那条, duplicate: true }`；内容不一样抛 `LedgerError("OPERATION_CONFLICT", "这个操作标识已经用过，内容不一样。")`。作废的目标不存在或不是规矩：`LedgerError("RULE_NOT_FOUND", "没有这一条，刷新页面后再看。")`；已经作废过：`LedgerError("ALREADY_VOIDED", "这一条已经作废了。")`。

- [ ] **Step 1: 写失败的测试** `frontend/test/memory-rules.test.mjs`

```js
test("a rule is cleaned: trimmed text, stages in order, defaults filled", () => {
  assert.deepEqual(normalizeRule({ opId: OP1, text: "  修复只接在退潮之后。\r\n第二行 ", stages: ["回踩", "修复", "回踩"] }),
    { opId: OP1, text: "修复只接在退潮之后。\n第二行", stages: ["回踩", "修复"], by: "owner", note: null });
  assert.deepEqual(normalizeRule({ opId: OP1, text: "x" }).stages, ["不分阶段"]);
});
test("each refusal gives its reason", () => { /* one case per row of the table above, exact message */ });
test("a 300-character text is taken, 301 is not", () => {});
test("the same opId twice is one record; with other content it is a conflict", () => {});
test("void: a rule once; a missing id, a void, and a second void are refused", () => {});
test("fold: newest first, voided gone, malformed lines and dangling voids counted in bad", () => {});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd frontend && node --test test/memory-rules.test.mjs`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `memory-rules.mjs`**

- [ ] **Step 4: 跑测试，确认通过**

Run: `cd frontend && node --test test/memory-rules.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add frontend/memory-rules.mjs frontend/test/memory-rules.test.mjs
git commit -m "feat(memory): the owner's rules, append-only with voids"
```

---

### Task 4: 记忆服务和三个接口

**Files:**
- Create: `frontend/memory-service.mjs`
- Modify: `frontend/server.mjs`（新参数 `memory`；`apiRoutes` 加三条）
- Test: `frontend/test/memory-service.test.mjs`、`frontend/test/memory-route.test.mjs`

**Interfaces:**
- Consumes: Task 1–3 的全部导出；`createStore` 的 `appendLine`、`readLines`。
- Produces:
  - `createMemoryService({ store, now = () => new Date(), root = REPO_ROOT, newId = randomUUID })` → `{ view(): MemoryView, recordRule(input): { record, duplicate }, voidRule(id, { opId }): { record, duplicate } }`
  - `MemoryView`（`GET /api/memory` 的答复）：
    ```
    { servedAt: ISO, stages: string[], kinds: [string, string][],
      totals: { paragraphs: number, inApp: number, left: number },
      chapters: [{ id, name, total, inApp, left, places: string[], carded: boolean, reviewedOn: string|null }],
      cards: [{ id, chapter, text, kind, stages: string[], sources: [{ id, text }] }],   // 书的顺序
      paragraphs: [{ id, chapter, text }],   // 没整理成卡片的章里、不在清单里的段，书的顺序
      inAppNotes: Record<stage, string>,     // 只放非空的
      rules: [{ id, recordedAt, text, stages, by, note }],   // 没作废的，最新的在前
      damagedLines: number,                  // memory.jsonl 读不出来的行 + foldRules 的 bad
      problems: string[] }                   // readBook 的 problems + 每个卡片文件 checkCardFile 的问题
    ```
    `chapters[].places` 是这一章已在 app 的段换成的栏名（同 `inAppNote` 的换法和顺序）；`carded` 是这一章有能读出来的卡片文件。卡片的 `stages` 用 `cardStages` 算好。
  - 接口：
    - `GET /api/memory` → 200 `view()`
    - `POST /api/memory/rules` → 201 `recordRule(body)`
    - `POST /api/memory/rules/<uuid>/void`，请求体只能有 `opId`（否则 400 `作废只需要带操作标识。`），编号不是 UUID 是 400 `记录编号不对，刷新页面后再试。` → 201 `voidRule(id, { opId })`
  - `createWorkbenchServer({ memory })`：没给时第一次用到才建 `createMemoryService({ store: workbenchStore(), now })`

- [ ] **Step 1: 写失败的测试**

`memory-service.test.mjs`（临时目录作数据目录，`root` 指向一个小的假书目录，或真仓库只读）：

```js
test("view puts the book, the cards and the owner's rules together", () => {
  // real repo as root, empty data dir: totals { paragraphs: 1206, inApp: 66, left: 1140 } once in-app.json is generated;
  // nine chapters; inAppNotes.退潮 once emotion-cycle.json exists; rules [] ; damagedLines 0
});
test("a rule recorded is in the next view, newest first; a void takes it out", () => {});
test("a book file that cannot be read: the view still answers, the rules are there, the problem is named", () => {
  // root without references/lunhui/paragraphs.json and with a cards file that is not JSON:
  // problems includes "书的段落文件读不到。" and "卡片文件 emotion-cycle.json 读不出来。"; rules still listed
});
test("unreadable lines in memory.jsonl are counted, not lost", () => {});
test("view never writes: the data dir is not created by reading", () => {});
```

`memory-route.test.mjs`（照 `holdings-route.test.mjs` 的 `start()` 写法，传一个假的 `memory`）：

```js
test("GET /api/memory answers the service's view", async (t) => {});
test("a rule is a guarded write: 201 with the token, 403 without, 415 not JSON", async (t) => {});
test("void takes only opId, and only a uuid id", async (t) => {
  // 400 "作废只需要带操作标识。" ; 400 "记录编号不对，刷新页面后再试。"
});
test("refusals: INVALID_RULE is 422 with its reason, OPERATION_CONFLICT is 409", async (t) => {});
test("the routes take no query string", async (t) => {});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd frontend && node --test test/memory-service.test.mjs test/memory-route.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 `memory-service.mjs`，在 `server.mjs` 加参数和三条路由**

`recordRule` / `voidRule`：读一遍 `memory.jsonl`，交给 `planRule` / `planVoid`，`duplicate` 为假时 `appendLine`。`view()` 每次都重新读文件（书约 40 万字节，本机读）。

- [ ] **Step 4: 跑测试，确认通过；再跑全部**

Run: `cd frontend && node --test test/memory-service.test.mjs test/memory-route.test.mjs && npm test`
Expected: PASS，原有测试不变。

- [ ] **Step 5: 提交**

```bash
git add frontend/memory-service.mjs frontend/server.mjs frontend/test/memory-service.test.mjs frontend/test/memory-route.test.mjs
git commit -m "feat(memory): GET /api/memory and the two writes"
```

---

### Task 5: 第一批卡片："情绪周期"剩下的 169 段

这一步是整理内容，要判断，建议由主会话自己做，不交给子代理。

**Files:**
- Create: `references/lunhui/cards/emotion-cycle.json`

**Interfaces:**
- Consumes: Task 2 的文件格式和 `checkCardFile`。

- [ ] **Step 1: 列出要整理的段落**

Run: `cd frontend && node -e "…"`（用 `readBook` 打出 P0156–P0451 里不在清单的每段，按设计稿 5.4 的行分组，带行名）
Expected: 169 段。

- [ ] **Step 2: 写文件头和 `rows`**

`bookSha256` 取 `manifest.json`；`reviewedOn: null`；`rows` 照设计稿 5.4 的表一行一条（18 行，范围和阶段照抄）。

- [ ] **Step 3: 写卡片和 `skipped`**

规矩照设计稿 5.3：一张一件事；行话展开（`B` → 板、`y` → 亿、"大面" → 大亏），拿不准的保留原词；原文里的股票名和日期只出现在"书里的例子"；原文没有的数字和条件不写。纯标题、表头、只有一个股票名的段落进 `skipped`，写原因。估计五六十张。

- [ ] **Step 4: 跑校验**

Run: `cd frontend && node --test test/memory-cards.test.mjs test/memory-service.test.mjs`
Expected: PASS（`every card file in the repo keeps the rules` 没有问题）

- [ ] **Step 5: 自查一遍**

逐张对出处原文再读一次：意思有没有走样、类别和阶段对不对、有没有读起来像系统建议的说法。改完再跑 Step 4。

- [ ] **Step 6: 提交**

```bash
git add references/lunhui/cards/emotion-cycle.json
git commit -m "feat(memory): first cards, the rest of 情绪周期 (not yet reviewed by the owner)"
```

---

### Task 6: 记忆栏的页面（先不接进 `app.js`）

**Files:**
- Create: `frontend/memory-page.js`
- Modify: `frontend/workbench.css`（`mem-` 开头的类）
- Modify: `frontend/server.mjs`（静态白名单 `allowed` 加 `memory-page.js`）
- Test: `frontend/test/memory-page.test.mjs`；Modify: `frontend/test/static-route.test.mjs`（`SERVED` 加 `memory-page.js`）

**Interfaces:**
- Consumes: `GET /api/memory` 的 `MemoryView`（Task 4）；两个写接口；`esc`、`readJson`、`writeJson`（`page-io.js`）；`MEMORY_STAGES`、`ANY_STAGE`。
- Produces:
  - `parseMemorySub(sub: string|null): { page: "stage"|"book"|"mine", stage: string|null }`：`null` → 按阶段、`stage` 为 null；`"book"`、`"mine"`；`"stage/<编码过的名字>"` → 按阶段那个阶段；解不开或不在十个里 → 按阶段、`stage` 为 null；别的 → 按阶段
  - `memoryPageHtml(data: MemoryView|null, ui): string`，`ui` = `{ route, today: string|null, open: Set<string>, query: string, chapter: string|null, draft: { text: string, stage: string }, armed: string|null, busy: boolean, note: string|null, failed: boolean }`
  - `createMemoryPage({ onChange, toast, getToken, todayStage = () => null, newOpId = () => crypto.randomUUID(), timers = globalThis }) → { render(sub): string, setActive(active: boolean, sub: string|null): void }`

页面照画板。画板上看不出来的：

- 子页导航：`#memory`（按阶段）、`#memory/book`（全书）、`#memory/mine`（你定的）。阶段是链接 `#memory/stage/${encodeURIComponent(名字)}`，选中的带 `aria-current="page"`。
- 按阶段：`route.stage` 为 null 时选今天的阶段（`today` 在十个里），否则"不分阶段"。今天的阶段按钮上带"今天"。大字阶段名，旁边一句"书里和你自己关于{阶段}记着 {n} 条。"（照设计稿第 7 节；"不分阶段"写"不分阶段的，书里和你自己记着 {n} 条。"），选中的是今天的阶段时前面加"今天的模式是{阶段}。"；`n` 只数标了这个阶段的卡片和规矩。下面依次：`inAppNotes[阶段]`（有才显示）、常驻小字、选中阶段有卡片来自没核对的章时的提示。内容先是"你定的"一组，再按四个类别；空组不显示；都空时写"这个阶段还没有记什么。"。每条右边是出处按钮（卡片写"原文 P0374、P0380"，规矩写"你记的 · 12-09"或"Claude 替你记的 · 12-06"），点开在下面显示：卡片是每段"编号　原文"一行；规矩是来历。
- 记一条的框：话（`textarea#memory-text`）、阶段（`select#memory-stage`，按阶段页预选当前阶段，你定的页预选"不分阶段"）、"记下"按钮。说明照画板。发 `{ opId, text, stages: [阶段], by: "owner" }`；201 后提示 `记下了，在「{阶段}」。`、清空草稿、重读；没答复时留着操作标识和草稿，再点用同一个标识；被拒时在框下写服务给的原因。
- "书整理到哪了"：整理过的章各一行（"已整理成卡片"，没核对加"，还没经你核对"），其余章合成一行"其余 {k} 章 / {m} 段，先原样挂着 / 还是原文"，去全书的链接，小字"书里已经做进模式栏、复盘栏和打法库的 {totals.inApp} 段不在记忆里重复。"
- 全书：总数一句；搜索框（`input#memory-search`，在卡片的话和 `paragraphs` 的原文里找，不分大小写，书的顺序，最多列 50 条，多了写"还有 {n} 条没列出，换个词再找"）；左边九章（剩下几段、另有几段已在 app、"已整理成卡片"或"还是原文"），右边选中的章：一句"本章 {total} 段，其中 {inApp} 段已经做进{places}，不在这里重复。"（没有已在 app 的就只写"本章 {total} 段。"），整理过的给去按阶段的链接，没整理的列出它的原文。默认选第一章。
- 你定的：没作废的规矩（日期按北京时间 `MM-DD`、话、"用在：{阶段}"、谁记的、来历、"作废"）；作废第一次点按钮变成"确定作废？再点一次"，第二次才发；"系统提的"一节照画板写"第一版没有"。
- 读：`setActive(true)` 时读一次 `GET /api/memory`，写成功后再读；不定时轮询。读失败写"记忆暂时读不到，工作台的服务可能没在运行。"，之前读到的照常显示并在顶上写"这次没读到，下面是上一次读到的。"。`data.problems` 每条显示成一行 `wb-warn`；`damagedLines > 0` 时写"记忆文件里有 {n} 行读不出来，没有计入。"
- 草稿、搜索词、选中的章、展开的条目都存在页面的状态里，靠 `input` / `change` 事件更新，重画时原样放回（`textarea` 的内容和 `input` 的 `value` 都经 `esc`）。只有搜索词变化时才触发重画。

- [ ] **Step 1: 写失败的测试** `frontend/test/memory-page.test.mjs`（照 `review-page.test.mjs` 的写法，用一份手写的 `MemoryView`）

```js
test("parseMemorySub", () => {
  assert.deepEqual(parseMemorySub(null), { page: "stage", stage: null });
  assert.deepEqual(parseMemorySub("book"), { page: "book", stage: null });
  assert.deepEqual(parseMemorySub(`stage/${encodeURIComponent("退潮")}`), { page: "stage", stage: "退潮" });
});
test("a stage the route cannot name falls back to the default, without throwing", () => {
  for (const sub of ["stage/%E0", "stage/不存在", "stage/", "whatever"]) assert.deepEqual(parseMemorySub(sub), { page: "stage", stage: null });
});
test("the stage page opens on today's stage and marks it", () => {
  // today "退潮": h1 退潮, "今天的模式是退潮。", the 退潮 link has aria-current and "今天"
});
test("today not among the ten (未知, null): 不分阶段, no 今天", () => {});
test("the owner's rules come first, then 看什么, 做什么, 别做什么, 书里的例子; empty groups are left out", () => {});
test("the caveat is always there; the unreviewed note only for cards of an unreviewed chapter", () => {});
test("an opened source shows each paragraph with its id", () => {});
test("owner text is escaped everywhere", () => {
  // rule text and note '<b>"&</b>' appear as &lt;b&gt;&quot;&amp;&lt;/b&gt; on the stage page and the mine page
});
test("draft survives a redraw", () => {
  // createMemoryPage with a fake document; type into #memory-text and #memory-search; render twice: values are there
});
test("record: posts the draft with a new opId, says where it went, clears the draft", async () => {});
test("a retry after no answer reuses the opId", async () => {});
test("void asks once more before it sends", async () => {});
test("the book page: totals, chapters, the chosen chapter's text; search finds cards and paragraphs, at most 50", () => {});
test("a failed read keeps what was shown and says so; problems and damaged lines are shown", () => {});
```

`static-route.test.mjs` 的 `SERVED` 加 `"memory-page.js"`。

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd frontend && node --test test/memory-page.test.mjs test/static-route.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现 `memory-page.js`、`mem-` 样式（深浅两套主题都用现有的颜色令牌），白名单加 `memory-page.js`**

- [ ] **Step 4: 跑测试，确认通过；再跑全部**

Run: `cd frontend && node --test test/memory-page.test.mjs test/static-route.test.mjs && npm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add frontend/memory-page.js frontend/workbench.css frontend/server.mjs frontend/test/memory-page.test.mjs frontend/test/static-route.test.mjs
git commit -m "feat(memory): the 记忆 page (not wired in yet)"
```

---

### Task 7: 模式栏：今天的阶段往外给，"书里"那行加链接

**Files:**
- Modify: `frontend/mode-page.js`
- Test: `frontend/test/mode-page.test.mjs`

**Interfaces:**
- Consumes: `MEMORY_STAGES`。
- Produces:
  - `export function shownStage(view): string | null`：有预案时是大字的名字（`shownName(view)`），放弃了计划是 `null`；没有预案时是 `view.market.stage ?? modeName(view.market.mode)`，没有 `market` 是 `null`；没有 `view` 是 `null`
  - `createModeUI(...)` 的返回值多一个 `stage: () => shownStage(state.view)`

`bookLine(stage)` 在"书里：……。"后面加 `<a class="mode-memory" href="#memory/stage/${encodeURIComponent(stage)}">记忆里的${stage}</a>`，只在名字在十个里时加。

- [ ] **Step 1: 写失败的测试**

```js
test("shownStage: the big name, or null when there is none to give", () => {
  // planned, market-set 退潮 → "退潮"; planned and abandoned → null; unplanned with market { stage: "回踩" } → "回踩";
  // unplanned without market → null; null view → null
});
test("the book line links to the stage in 记忆", () => {
  const html = modePageHtml(viewWithMarketStage("退潮"));
  assert.match(html, /href="#memory\/stage\/%E9%80%80%E6%BD%AE"[^>]*>记忆里的退潮</);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd frontend && node --test test/mode-page.test.mjs`
Expected: FAIL

- [ ] **Step 3: 实现**

- [ ] **Step 4: 跑测试，确认通过**

Run: `cd frontend && node --test test/mode-page.test.mjs`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add frontend/mode-page.js frontend/test/mode-page.test.mjs
git commit -m "feat(mode): today's stage for 记忆, and a link from the book line"
```

---

### Task 8: 接进外壳（最后一个代码任务）和说明

**Files:**
- Modify: `frontend/shell-ui.js`（`TABS` 在持仓和进化之间加 `["memory", "记忆"]`）
- Modify: `frontend/app.js`（建页面、`pageHtml`、`activate`）
- Modify: `frontend/README.md`
- Test: `frontend/test/shell-ui.test.mjs`

**Interfaces:**
- Consumes: `createMemoryPage`（Task 6）、`modeUI.stage`（Task 7）。

`app.js`：`const memoryPage = createMemoryPage({ onChange: render, toast, getToken, todayStage: () => modeUI.stage() })`，放进 `pages`；`pageHtml` 里 `if (tab === "memory") return memoryPage.render(sub)`；`activate` 里 `if (tab === "memory") memoryPage.setActive(true, sub)`；同一栏换子页（`hashchange` 时 `left === tab`）也交给 `activate`，和进化栏一样。

README：一级栏的表加"记忆"一行（回答"书里和你自己记着什么"，三个子页各能做什么）；数据目录的表加 `memory.jsonl`；文件的表加 `memory-book.mjs`、`memory-rules.mjs`、`memory-service.mjs`、`memory-page.js`、`memory-in-app.mjs`，以及 `references/lunhui/in-app.json` 和 `cards/` 怎么更新（`npm run memory:in-app`）。标题"五个一级栏"不改。

- [ ] **Step 1: 改测试**：`shell-ui.test.mjs` 的栏序和链接顺序加 `memory`（持仓之后、进化之前）；`routeFromHash("#memory/stage/x")` 是 `{ tab: "memory", sub: "stage/x" }`；`placeholderPage("memory")` 是 `""`。

- [ ] **Step 2: 跑测试，确认失败**

Run: `cd frontend && node --test test/shell-ui.test.mjs`
Expected: FAIL

- [ ] **Step 3: 改 `shell-ui.js`、`app.js`、README**

- [ ] **Step 4: 跑全部测试**

Run: `cd frontend && npm test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add frontend/shell-ui.js frontend/app.js frontend/README.md frontend/test/shell-ui.test.mjs
git commit -m "feat(memory): 记忆 joins the tabs"
```

---

### Task 9: 隔离副本里看一遍，再交给所有者

**Files:** 只在会话的 scratchpad 和临时的 `.claude/launch.json` 配置里，验证完删掉。

- [ ] **Step 1: 起隔离副本**：照 Claude 笔记"隔离副本验证工作台"：scratchpad 启动脚本，自己的数据目录和缓存目录，`coreSectors` 桩，`readDailyBars` 桩，不传 `autoReview`，空闲端口；临时 launch 配置，`preview_start`。
- [ ] **Step 2: 逐项看**：三个子页；从模式栏"记忆里的…"点进来；记一条、刷新后还在；作废要点两次；搜索"弱转强"；地址栏写 `#memory/stage/乱写`；深色主题；控制台没有报错。截图。
- [ ] **Step 3: 收尾**：`preview_stop`，删掉临时配置。跑 `cd frontend && npm test` 一次。
- [ ] **Step 4: 交给所有者**：说明分支上有什么、第一批卡片还没核对；问要不要推送并开 PR。合并后马上请所有者允许重启常驻服务（`launchctl kickstart -k gui/$(id -u)/com.lunhui.workbench`）。

### 合并之后（不写代码）

- 所有者核对第一批卡片（页面上或直接看文件），改完把 `reviewedOn` 填上日期，单独提交。
- 把要代记的两条（12-06 复盘四步、12-09 修复和回踩）的文字给所有者看，点头后用 `POST /api/memory/rules`（`by: "claude"`，写来历）记进去。
- 在 Claude 自己的笔记里加一条：复盘、看模式前先读记忆；所有者在对话里定的交易上的规矩，先给他看一眼再代记进记忆。
