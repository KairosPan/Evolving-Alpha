# 第二段 2B：模型出"谁是龙头"的答案 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每个交易日收盘后，工作台给每条活着、当天有新事的线调一次模型，出一份"谁是龙头"的答案（起爆日和驱动、每只的身份和依据、这条线走到哪一步、一句结论），宿主逐条核对后按线按天只追加存盘；身份一律是提议，所有者点一下才进题材。

**Architecture:** 规则那一半 2A 已经交付（`line-days` / `line-ignition` / `line-table` / 事件编号 / 快讯存档）。这次在行情服务里加一个"收盘事实"出口 `factsOf`，由新模块把事实冻结成带编号的证据，经 Codex 跑一轮（和起名同一套 `runTurn`，另一个 preset），用新的校验器核对，存进 `line-answers.jsonl`；起爆日、驱动、催化照设计落到线的账本和题材上。页面放在第二部分，模型过了量子科技的用例、所有者看过答案和画布草图之后才做。

**Tech Stack:** Node 22 原生 ESM（`.mjs`），`node:test`，浏览器端原生 JS（`market-page.js`）；模型走仓库锁定的 Codex CLI（`apps/research-worker/lib/codex-runtime.mjs` 的 `runCodexTurn`，经 `frontend/harness/runner.mjs`）。

**Spec:** `docs/superpowers/specs/2026-12-15-who-leads-answer-design.md`（下称"设计稿"），读的时候把 DeepSeek / DeepSeek Harness 都换成 Codex CLI（`docs/codex-integration.md`）。这次只做设计稿"分两步交付"的第 2 步，以及"模型这一半""结果落在哪""盘中是什么样""上线前先验"第 2 到 6 条、"留给实现的人"。2A 的实施记录 `docs/superpowers/plans/2026-12-15-stage2a-ledger.md` 要先读。

## Global Constraints

- 回复、页面、提示词一律中文大白话。日期一律按北京时间（本机时钟是美东）。
- 模型不联网；不写表、不写数字以外的事实、不写段落号；只选编号、写短句。找不到驱动就标"没找到"，不写驱动。
- 身份只用这 12 个词：总龙、前总龙、龙头、前龙头、卡位、补涨龙、前补涨龙、活口、助攻、跟风、淘汰、还看不出。后缀只由宿主加：被卡位、已断板、已淘汰。
- "这条线走到哪一步"四选一：还在走、震荡、全面退潮、还看不出。
- 字数上限：驱动 160 字；每条依据的话 60 字；结论 120 字；之后的催化最多 8 条；每只 1 到 5 条依据；判法没说到的最多 3 条。
- 有一处不过，这条线这一轮整份作废，什么都不改。
- 模型一天最多 20 次：起名 8 轮（其中盘中最多 3 轮）不动，答案另给 12 次；记在数据目录同一个 `line-model.json`、受同一个开关 `LUNHUI_LINES_MODEL` 管。一条线失败最多再试 1 次（重试也计数）；一天最多 8 条线。
- 盘中不为答案调模型；盘中只有规则的提醒。
- 身份一律是提议，模型不直接写进题材；"龙头"只留给所有者定的。所有者管的题材，起爆日也只是提议。
- 答案存下后不改；判法以后改了，旧答案不重算。
- 不给买卖建议；持仓、成交、现金不进模型的输入。《轮回》原文不照抄，只引段落号。
- 测试不碰真实网络、不调真实模型。真实模型调用的验收总共不超过 20 次，要超先问所有者；每次记下用了多久、几步、几次工具调用。
- 线上 4174 的进程不碰；数据目录 `~/.lunhui/workbench/` 和缓存目录 `~/.lunhui/workbench-cache/` 只读；验证用隔离副本（记忆 `workbench-isolated-verify.md` 的做法）。行情源的闸不能绕。
- 每个新的 `.mjs` 加进 `frontend/package.json` 的 `check`。在 `frontend/` 下跑 `npm test`、`npm run check`（单跑测试文件也要经 `npm test` 的环境变量）。工作副本里先照 `docs/codex-integration.md` 在根目录和 `apps/research-worker` 各 `npm ci` 一次（不要软链，Codex 的查找不认软链，会假失败）。
- 尽量只改现有的浏览器文件；要新增浏览器文件，在汇报里点名（常驻服务重启后才发得出去）。
- 在自己的分支 `claude/hopeful-goldwasser-679829` 上按任务提交；推送、开 PR、合并、重启常驻服务都要所有者开口。

## Review Focus

1. **起爆日已经写在题材上的线**（量子科技就是）：证据里不给候选日，只给"已定的起爆日和驱动"和之后的消息；模型的 `ignition` 必须是 `"kept"`，写了别的日子要被拒。→ 任务 3 的测试 `ignition must be kept when the theme already has one`。
2. **当天证据里一条消息都没有**（快讯存档只有 12-15 一天）：模型只能标"没找到"，宿主不能因为"驱动指不到消息"而把整份判废。→ 任务 3 的测试 `no news at all still lets "not found" pass`。
3. **前排里有名单外的股票名出现在模型的话里**（卡位事件会点名"格尔软件（名单外）"这类）：只要这个名字出现在它引用的事件里就放行，没引用就拒。→ 任务 3 的测试 `a name off the columns passes only when a cited event names it`。
4. **同一天跑第二次**（重试、或者 07:30 定稿时再跑）：这条线这一天已经有一份答案就不再调模型，不再写第二条。→ 任务 6 的测试 `a line answered today is not asked again`。
5. **旧的 `line-model.json` 没有 `answers` 这一项**（今晚 20:30 起名后线上会有这个文件）：按 0 算，不能当成"读不懂、按跑满算"把起名也卡住。→ 任务 5 的测试 `an old count file without answers counts zero answers`。

---

## 我替所有者定的，请核对

- **事件按表的窗口重算。** 行情栏的来历只算近 11 天；答案的证据要从起爆日起（最多 40 天），所以给模型的事件在 `factsOf` 里按表的日子重算。事件的不变编号照 2A 的 `日期|代码|种类`，存进答案；给模型看的是短号 `e1..`（长编号抄错的机会大），宿主换回不变编号再存。
- **线上照设计先用所有者定的总龙算事件**（助攻、有助攻、分离要用到总龙）；验收时把题材里的身份去掉再算，不然"在电科网安封回之前"这类事件等于把答案透给模型。
- **量子科技验收分三场**：A（12-14 收盘，起爆日 11-30 照题材上的，验身份和依据）；B（12-15 收盘，验退潮）；C（12-14 收盘，把题材上的起爆日去掉，验候选日和驱动，用手工标题）。原因：题材已经定了起爆日时设计稿不给候选，驱动没法在 A 里验。
- **一条线挂两个题材**：只出一份答案；成员合起来（去重，名单顺序靠前的题材先）；起爆日和涨幅以名单里排前的那个题材为准；采纳和起爆日各题材各算各的。
- **后缀的口径**：有"被卡位"事件 → 被卡位；否则身份不是"淘汰"、有"被淘汰"事件 → 已淘汰；否则身份是总龙/龙头/补涨龙、表上最后一天没封板、且最后一次封板之后有"断板"事件 → 已断板。一只最多一个后缀。
- **"全面退潮""震荡"指什么事件**：跌的事件 = 断板、跌停、盘中跌停、被卡位、被淘汰。全面退潮要指到身份是总龙或前总龙那只的跌的事件，有补涨龙（或前补涨龙）时还要指到它的；震荡要指到至少一只别的身份（不是总龙、前总龙、补涨龙、前补涨龙）的跌的事件。
- **宿主机械核的三条规矩**：总龙的依据里至少一条不是"最先上板 / 同身位最早 / 首板"（第 4 处）；总龙的依据不能是那天模式栏判退潮的"弱转强""卡位"（第 3 处）；总龙的依据不能是"大跌还能板"（第 7 处）。其余 8 处我逐条过了，不是机械能核的（要看情况），写进提示词，不核。
- **失败另记**：这一轮没过，记一条 `answer.failed`（带原因），不算这条线当天那一条；页面上写"今天这一轮没出来"。
- **答案接进收盘那一轮放在第二部分**：模型过了量子科技的用例、所有者点头之后才接，免得线上在验收前就花次数。
- **采纳经线的服务记一笔**：采纳要改那只的 `role`，而 agent 管的题材比的正是成员和身份，直接改会被当成"手改"、从此归所有者管。所以采纳和起爆日都经 `line-service` 写题材，同时记一条 `theme.change`（新增动作 `role`、`ignition`），可以撤回。
- **线没有题材**：放在最后一个任务（任务 13），可以砍；砍了就是这样的线不出答案。

## 文件

新建：
- `frontend/line-answer-evidence.mjs` — 纯函数：收盘事实 → 冻结证据（编号、裁剪、去身份）；判哪条线当天有新事。
- `frontend/line-answer-contract.mjs` — 纯函数：身份清单、提示词、`validateAnswer`、`resolveAnswer`（换回不变编号、带段落号、加后缀）。
- `frontend/harness/answer-plugin.mjs` — 答案那一轮的 preset（两个只读工具 + 一个提交工具）。
- `frontend/line-answers.mjs` — 答案的存档：`line-answers.jsonl`，只追加，按线按天一条。
- `frontend/line-answerer.mjs` — 收盘后挑线、逐条调模型、存答案、把起爆日和驱动交给线的服务。
- `frontend/scripts/who-leads-once.mjs` — 人工验收脚本：在临时目录里拿真实文件的副本跑一条线一次。
- 测试：`frontend/test/line-answer-evidence.test.mjs`、`line-answer-contract.test.mjs`、`line-answers.test.mjs`、`line-answerer.test.mjs`、`frontend/harness/answer-runner.test.mjs`。

修改：
- `frontend/market-board-service.mjs` — 抽出每个题材的事实计算，加 `factsOf({ date })`；第二部分再加"模型提的总龙"和答案、结论提醒。
- `frontend/role-tracks.mjs` — `eventsOf` 多一个可选的 `dragon`（第二部分用）。
- `frontend/line-ledger.mjs` — 新 kind `line.ignition`；`theme.change` 的动作多 `role`、`ignition`。
- `frontend/line-service.mjs` — `applyAnswer`、`adopt`；第二部分 `closeNow` 后接答案。
- `frontend/line-model.mjs` — 第三种 kind `answer`，另一份上限 12。
- `frontend/harness/runner.mjs` — `runHarnessAnswer`。
- `frontend/server.mjs`、`frontend/market-page.js`、`frontend/package.json`、`frontend/README.md`、`frontend/harness/README.md`、`docs/codex-integration.md`（入口表加一行）。
- `docs/superpowers/plans/2026-12-15-stage2a-replay-result.md`（"等回补"改成现在的结果）。

---

# 第一部分：模型出答案（不做页面）

### Task 0: 两件顺手的事

**Files:**
- Modify: `docs/superpowers/plans/2026-12-15-stage2a-replay-result.md`
- 调查：`frontend/market-board-service.mjs:442-506`、`frontend/role-tracks.mjs:134-199`

- [ ] **Step 1:** 在 `frontend/` 下跑 `node scripts/replay-ignition.mjs --days ~/.lunhui/workbench-cache/role-days.json --words 量子`（只读这一个文件）。期望："这一轮从 2026-11-30 起；候选日 11-30、12-03、12-09"，11-27 带量子标签的涨停 0 家。把重放结果文件里"等回补"那段换成这次的输出和日期。
- [ ] **Step 2:** 查 `/api/market/board` 里某只成员 `gain` 偶尔为空。读代码定位：`gain` 要 `base`（起爆日前一天的日线收盘）和当天 `close`（盘中取 `TIMELY` 的报价，否则取当天日线）。两个嫌疑：①收盘后这只的报价质量不在 `TIMELY` 里、当天日线还没进缓存 → 当天 `close` 为空；②板块快照 8 秒超时 → `group` 为空、`barsOf` 全空（这时整个题材都没涨幅，和"某一只"对不上）。写一个只用桩的测试复现嫌疑①：`gain is null when the close is neither quoted nor in the bars`。复现了就停在这里，把原因写进汇报、问所有者要不要修（修法是"报价不及时时退回最后一根日线、写明是哪天的"，会改涨幅的口径，不替他定）；复现不了就照实写"没查出来"。
- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/plans/2026-12-15-stage2a-replay-result.md frontend/test/market-board.test.mjs
git commit -m "docs(lines): the ignition replay now that the day book is filled; a test for the missing gain"
```

### Task 1: 收盘事实 `factsOf`

**Files:**
- Modify: `frontend/market-board-service.mjs`
- Test: `frontend/test/market-board.test.mjs`

**Interfaces:**
- Produces: 行情服务多一个方法 `factsOf({ date: "YYYY-MM-DD", stripRoles = false }) → Promise<ThemeFacts[]>`，不读报价、不读持仓。

```js
// ThemeFacts
{
  themeId, themeName, owner: "owner"|"agent"|null,      // owner 由 lineOf(themeId) 带出（见下）
  line: { id, name, tags: string[] } | null,
  ignition: { date, driver } | null, catalysts: [{ date, text }],
  dates: string[],            // 表的日子：date 往前 40 个交易日，最后一天是 date
  from: string,               // 表的起点（起爆日 → 这一轮第一天 → dates[0]）
  members: [{ symbol, name, short, days }],   // 题材名单全部成员（去重），days 覆盖 dates；stripRoles 时 short 全为 ""
  columns: [{ symbol, name }],                // columnsOf 选出的前排（最多 8）
  events: Map<symbol, Event[]>,               // eventsOf 按 dates 里 >= from 的日子算（outside 同窗口）
  counts,                                     // countsOf 的结果
  candidates: [{ date, lineUp, firstBoards, marketUp, broad, why }], // 只在 ignition 为 null 时有
  stages: Map<date, stage>,                   // 模式栏每天收盘判的阶段
  table,                                      // tableOf 的结果
}
```

- `lineOf(themeId)` 现有返回 `{ id, name, tagKeys, tags }`，多带一个 `owner`（账本里这个题材的 `owner`）。
- [ ] **Step 1: 写失败的测试**
  - `factsOf counts the days of the table, not the tracks`：表的日子 15 天、起爆日在第 3 天，`facts[0].events` 里有第 3 天的事件（11 天窗口时看不到）。
  - `factsOf with stripRoles leaves every short empty and computes the lead by the rules`：给了 `role: "总龙"` 的成员，`stripRoles: true` 时 `members.every(m => m.short === "")`，且"助攻"事件不出现。
  - `factsOf never asks for quotes or holdings`：`market.quotes`、`holdings.view` 桩被调用就抛错，`factsOf` 照样返回。
  - `factsOf gives candidates only when the theme has no ignition`。
- [ ] **Step 2:** 跑 `npm test`，这四条失败。
- [ ] **Step 3:** 把 `snapshot()` 里每个题材算 `tracked / outside / events / linePartsOf` 的那段抽成一个内部函数 `themeFactsOf(theme, ctx)`，`snapshot` 和 `factsOf` 共用；`factsOf` 的 `ctx` 用 `date` 当"今天"（`live: false`、`done: true`）、不读报价（`todayQuote` 恒为 null、`todayPool` 为 null）、日线照旧从 `coreSectors.snapshot` 取。行情栏现有的输出一个字都不变（现有测试全过就是证据）。
- [ ] **Step 4:** 跑 `npm test`，全过。
- [ ] **Step 5: Commit** — `feat(board): the closed day's facts of each theme, over the table's days`

### Task 2: 冻结证据 `line-answer-evidence.mjs`

**Files:**
- Create: `frontend/line-answer-evidence.mjs`
- Test: `frontend/test/line-answer-evidence.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `ThemeFacts`；快讯存档的 `find({ dates, words, max, newest })`。
- Produces:
  - `buildAnswerEvidence({ date, at, lineId, lineName, facts: ThemeFacts[], news: { candidates: Map<date, Flash[]>, after: Flash[] }, judgment, rules: string[], stageToday, previous: StoredAnswer|null }) → Evidence`
  - `newThingsToday(facts: ThemeFacts, date) → boolean`
  - `pickLines(entries: [{ lineId, facts, previous, lineUp }], date, max = 8) → lineId[]`
  - 常量 `MAX_NEWS_PER_DAY = 40`、`MAX_AFTER_NEWS = 40`、`MAX_EVENTS = 200`。

```js
// Evidence（v: 1）
{
  v: 1, date, at, lineId, lineName,
  stocks: [{ id: "s1", symbol, name, gain: number|null }],       // 就是表的前排；身份一个字都没有
  table: { from, rows: [{ date, marketUp, marketDown, cells }], gains },   // 照搬 tableOf
  events: [{ id: "e1", stock: "s1"|null, name, date, kind, fact }],        // stock 为 null 是名单里非前排的成员
  ignition: { kept: { date, driver } } | { candidates: [{ id: "d1", date, lineUp, firstBoards, marketUp, broad, news: ["n3", ...] }] },
  news: [{ id: "n1", time, title }],                          // 只有标题和时间，不给链接
  after: ["n7", ...],                                          // 起爆之后的消息编号
  stages: [{ date, stage }],
  judgment: { groups, gaps },                                  // who-leads.json 的 groups 和 gaps 的定稿句子
  rules: string[], stageToday: string|null,
  previous: { date, identities: [{ stock: "s1", identity }], stage } | null,
}
```

- 证据里绝不出现：`role`、`short`、段落号、链接、持仓。宿主自己留一张 `ids` 表（`e1 → 2026-12-08|sz002268|cutIn`、`s1 → sz002268`、`n1 → 快讯原件`），放在返回值的不可枚举属性 `hidden` 上，不进模型看到的 JSON。
- 消息挑法照设计稿：每个候选日，当天和之前 3 个自然日里标题提到这条线的名字、标签、题材关键词或当天带标签涨停的股票名的，最多 40 条（`newest: true`）；起爆之后（已定起爆日之后，或最早候选日之后）同样挑一份，最多 40 条。编号在合并去重、按时间排序之后给。
- `stocks` 是表的前排去掉所有者给的身份里带"中军""容量"的那几只（设计稿：不在这条判法管的范围里，不提身份）；它们的事件照样进 `events`（`stock: null`），可以被引用。测试 `a member the owner calls 中军 or 容量参照 gets no identity to answer`。
- `newThingsToday`：前排里当天有人涨停、断板、跌停（含盘中跌停），或当天有"身位最高""涨幅第一"事件 → true。
- `pickLines`：没有上一份答案的、或 `newThingsToday` 的，按当天带标签涨停家数从多到少，最多 8 条。
- [ ] **Step 1: 写失败的测试**
  - `evidence never carries a role, a paragraph or a link`：`JSON.stringify(evidence)` 不含成员的 `role` 原文、不匹配 `/P\d{4}/`、不含 `http`。
  - `events are numbered e1.. and map back to their lasting ids`：`evidence.hidden.events.get("e1") === "2026-11-30|sz002268|highest"` 这一类。
  - `a kept ignition gives no candidates`：`facts.ignition` 有值时 `evidence.ignition.kept` 有、没有 `candidates`。
  - `each candidate day gets at most 40 headlines of that day and the three before`。
  - `a line with no new things and an answer yesterday is not picked`；`a line never answered is picked`；`no more than eight lines`。
  - 证据字节数：量子科技规模的样例（9 只、40 天）`Buffer.byteLength(JSON.stringify(evidence)) < 200 * 1024`（runner 的上限是 256 KiB）。
- [ ] **Step 2:** 跑 `npm test`，失败。
- [ ] **Step 3:** 实现。`judgment` 从 `references/lunhui/judgments/who-leads.json` 读 `groups[*].items[*].{id,tag,text}` 和 `gaps[*].{id,title}`，去掉 `sources`（段落号不给模型）。
- [ ] **Step 4:** 跑 `npm test`，全过；`package.json` 的 `check` 加上新文件，`npm run check` 过。
- [ ] **Step 5: Commit** — `feat(answer): the frozen, numbered evidence of one line's answer`

### Task 3: 答案的格式和宿主核对 `line-answer-contract.mjs`

**Files:**
- Create: `frontend/line-answer-contract.mjs`
- Test: `frontend/test/line-answer-contract.test.mjs`

**Interfaces:**
- Consumes: Task 2 的 `Evidence`。
- Produces:
  - `IDENTITIES`（12 个词，顺序照 Global Constraints）、`STAGES = ["还在走", "震荡", "全面退潮", "还看不出"]`、`SUFFIXES = ["被卡位", "已断板", "已淘汰"]`、`FALL_KINDS = new Set(["broke", "limitDown", "limitDownIntraday", "cutOut", "weeded"])`。
  - `ANSWER_HINT: string`（提示词正文，写清格式和下面每条核对）。
  - `validateAnswer(raw: string|object, evidence) → Answer`，不过抛 `RangeError`，带 `category`：`SCHEMA` / `REFERENCE` / `TEXT` / `RULE`。
  - `resolveAnswer(answer, evidence) → Resolved`：编号换回不变编号，依据带上事件原文和段落号（段落号从 `role-tracks.mjs` 的 `PARAGRAPHS` 按 kind 取，宿主带，模型不写），身份加后缀。

```js
// 模型交的 Answer
{
  ignition: { pick: "kept" } | { pick: "d1" | "none", driver: "..." , news: ["n1"] } | { pick: "d1" | "none", notFound: true },
  catalysts: [{ date, text, news: ["n4"] }],          // 最多 8 条
  stocks: [{ stock: "s1", identity: "总龙", since: "2026-12-09", basis: [{ event: "e12", text: "..." }], watch?: "..." }],
  stage: { pick: "震荡", events: ["e30", "e31"] },
  conclusion: "...",
  unclear?: [{ text: "...", events: ["e5"] }],        // 判法没说到的，最多 3 条
}
```

- 核对，每条一个测试（测试名就是下面的英文）：
  - `every stock of the table is answered once`（多了、少了、重复都拒，`SCHEMA`）。
  - `identity must be one of the twelve`；`a suffix in the identity is refused`（"前龙头，被卡位"拒）。
  - `since must be a date of the table and not after today`。
  - `every id must be in the evidence`（e/n/d/s，`REFERENCE`）。
  - `a basis event must be the stock's own or name it`：事件的 `stock` 是这只，或者 `fact` 里出现这只的名字。
  - `digits in a sentence must appear in what it cites`：依据那句话里的每串数字，要出现在它引用的事件的 `date` 或 `fact` 里；驱动和催化里的数字要出现在引用消息的 `time` 或 `title` 里；结论和"还要看"里的数字要出现在整份答案引用过的某个事件或消息里。
  - `a name off the columns passes only when a cited event names it`：话里出现的股票名，要么是表里的，要么出现在这句话引用的事件原文里；"别的名字"的清单 = 名单全部成员的名字 + 证据事件原文里出现的名字。
  - `no link, no markup`（沿用 `line-naming.mjs` 的 `checkPlain` 口径，`TEXT`）。
  - `the conclusion agrees with each stock's identity`：结论按 `；。，,;` 切句，只点了一只表里股票的那一句里，出现的身份词（按最长匹配：前总龙先于总龙、前补涨龙先于补涨龙…）都必须等于这只的身份；一句点了两只以上又带身份词的，拒。
  - `at most one 总龙 and at most one 补涨龙`（`RULE`）。
  - `全面退潮 needs the falls of the dragon and of the catch-up dragon`；`震荡 needs a fall of the back row`（口径见"我替所有者定的"）。
  - `总龙 cannot rest on the first seal alone`；`总龙 cannot rest on a weak-to-strong or a cut-in of a 退潮 day`；`总龙 cannot rest on 大跌还能板`（`RULE`，`stages` 从证据里取）。
  - `ignition must be kept when the theme already has one`；`ignition picks a candidate day or none`；`a driver needs news ids; notFound needs none`。
  - `no news at all still lets "not found" pass`。
  - `text lengths are capped`（驱动 160、依据 60、结论 120、"还要看"60、判法没说到的 60；数组上限 8/5/3）。
  - `resolveAnswer adds 被卡位 to a 前龙头 with a cut-out event`（量子科技格尔软件那种），以及已断板、已淘汰各一条。
  - `resolveAnswer carries the paragraph from the event, never from the model`。
- [ ] **Step 1:** 写上面这些失败的测试（样例证据手工造，用 Task 2 的 `buildAnswerEvidence` 生成，不手写编号）。
- [ ] **Step 2:** 跑 `npm test`，失败。
- [ ] **Step 3:** 实现 `validateAnswer`、`resolveAnswer`、`ANSWER_HINT`。`ANSWER_HINT` 里写：只用证据；每只一个身份，拿不准写"还看不出"并写"还要看"；身份不写后缀；判法里不能机械核的 8 处（一字看身位、断板先分回踩还是退潮、半活口和回流、补涨龙一般流通市值 50 亿以内、"冰点"不用、说的是这条线不是全市场、"龙头"两种来历、身份由所有者定）原样当规矩写进去；找不到驱动就 `notFound`。
- [ ] **Step 4:** 跑 `npm test`，全过；加进 `check`。
- [ ] **Step 5: Commit** — `feat(answer): the answer's format and the host's checks`

### Task 4: 答案那一轮的运行 `answer-plugin` + `runHarnessAnswer`

**Files:**
- Create: `frontend/harness/answer-plugin.mjs`
- Modify: `frontend/harness/runner.mjs`
- Test: `frontend/harness/answer-runner.test.mjs`（照 `lines-runner.test.mjs` 的离线桩写）

**Interfaces:**
- Consumes: Task 2、3。
- Produces: `answerPreset(evidenceText) → { instructions, task, reads, submit }`；`runHarnessAnswer({ evidence, runDirectory, model, signal, timeoutMs }, invoke = runCodexTurn) → { output: Answer, harness, events, artifacts: { directory } }`。
- 工具：`read_answer_evidence`、`read_answer_rules`（`ANSWER_HINT` + 判法 + 规矩 + 一个用本轮第一只股票和第一个事件造的格式示例，示例的话是固定占位句，照抄就拒，照 `lines-plugin.mjs` 的 `EXAMPLE_WHY` 做法）、`submit_answer`。上限照起名：6 步、10 次工具调用、180 秒；输入 256 KiB、输出 32 KiB 不变。
- [ ] **Step 1: 写失败的测试**
  - `runHarnessAnswer refuses evidence that is not v1 answer evidence`（`INVALID_CONTEXT`）。
  - `a submission that fails the check is fed back with its category`（`[RULE] ...`）。
  - `the host re-checks the submission with its own copy of the evidence`。
  - `a copied format example is refused`。
  - `evidence.json, output.json and harness.json are written to the run directory`，`harness.json` 带 `steps`、`toolCalls`、`startedAt`、`completedAt`。
- [ ] **Step 2:** 跑 `npm test`，失败。
- [ ] **Step 3:** 实现；`runHarnessAnswer` 和 `runHarnessLines` 共用 `checkTurnInputs`、`createPrivateRun`、`runTurn`。
- [ ] **Step 4:** 跑 `npm test`，全过；新文件加进 `check`；`harness/README.md` 和 `docs/codex-integration.md` 的入口表各加一行："谁是龙头的答案｜收盘后自动（第二部分接上）｜每条线一份带编号依据的答案｜6 个响应，10 次工具调用，180 秒"。
- [ ] **Step 5: Commit** — `feat(harness): one Codex turn for one line's answer`

### Task 5: 次数另算 12 次

**Files:**
- Modify: `frontend/line-model.mjs`
- Test: `frontend/test/line-model.test.mjs`

**Interfaces:**
- Produces: `createLineModel({ ..., runAnswer = runHarnessAnswer, maxAnswersPerDay = 12 })`；`request({ kind: "answer", evidence })`、`ready("answer")`；计数文件变成 `{ v: 1, date, runs, intraday, answers }`；`status()` 多 `answers`、`maxAnswers`。
- 起名的 `runs`（上限 8）和答案的 `answers`（上限 12）各算各的；同一个开关、同一个 `busy`、同一个"读不懂就按跑满算"（跑满时 `answers` 也写成 12）。答案的重试照现有 `requestNow`：失败再试一次，第二次也计数。
- [ ] **Step 1: 写失败的测试**
  - `an old count file without answers counts zero answers`。
  - `answers have their own cap of twelve and do not use the naming runs`：先跑满 8 轮起名，`ready("answer")` 仍是 ok。
  - `the switch turns answers off too`。
  - `a damaged count file stops answers as well`。
  - `kind answer runs runAnswer, not runLines`。
- [ ] **Step 2:** 跑 `npm test`，失败。
- [ ] **Step 3:** 实现。
- [ ] **Step 4:** 跑 `npm test`，全过（现有起名的测试不改期望，只在需要比对整个计数文件的地方补 `answers: 0`，记进偏离记录）。
- [ ] **Step 5: Commit** — `feat(lines): the answers' own daily cap, kept with the naming runs`

### Task 6: 答案的存档 `line-answers.mjs`

**Files:**
- Create: `frontend/line-answers.mjs`
- Test: `frontend/test/line-answers.test.mjs`

**Interfaces:**
- Produces: `ANSWERS_FILE = "line-answers.jsonl"`；`createAnswerBook({ store, now, newId })` →
  - `has(lineId, day) → boolean`（这条线这一天已有一份成功的答案）
  - `add({ lineId, lineName, day, run, themeIds, resolved, evidenceSummary }) → record`，同线同天已有就抛 `RangeError("这条线这一天已经有答案了。")`
  - `fail({ lineId, day, run, reason }) → record`（`kind: "answer.failed"`，不算那一条）
  - `latest(lineId, { before? }) → record|null`、`ofDay(day) → record[]`、`history(lineId) → [{ day, identities }]`（给页面看"哪天从什么变成什么"）
- 记录：`{ v: 1, id, at, kind: "answer"|"answer.failed", lineId, lineName, day, run, themeIds, answer?: Resolved, facts?: { from, ignition, columns }, reason? }`。只追加；读不懂的行跳过并计数（照 `store.readLines` 的 `damaged`）。
- [ ] **Step 1: 写失败的测试**：`one answer per line per day`、`a failure does not count as the day's answer`、`a damaged line is skipped`、`latest before a day`、`history says when an identity changed`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过，加进 `check`。
- [ ] **Step 5: Commit** — `feat(answer): the answers kept, one a line a day, append-only`

### Task 7: 起爆日、驱动、催化落地；采纳

**Files:**
- Modify: `frontend/line-ledger.mjs`、`frontend/line-service.mjs`
- Test: `frontend/test/line-ledger.test.mjs`、`frontend/test/line-service.test.mjs`

**Interfaces:**
- Produces:
  - 账本新 kind `line.ignition { lineId, lineName, date, before: { date|null } }`；fold 后线多一项 `ignition: string|null`；同一条线已有起爆日时，`by` 不是 `owner` 的 `line.ignition` 被拒，原因"起爆日已经定了，要改先撤回。"
  - `theme.change` 的 `ACTIONS` 加 `role`、`ignition`；`themeChangeText` 各一句："采纳了题材“X”里 Y 的身份：A → B"、"题材“X”的起爆日写成 MM-DD"。
  - `lineService.applyAnswer({ lineId, day, run, resolved, themes: [{ themeId, owner }] }) → { applied: string[], proposals: string[] }`：模型选了起爆日（不是 `kept`、不是 `none`）就记 `line.ignition`（by model）；驱动和催化记 `line.catalyst`（`catalyst` = 驱动，`events` = 之后的催化，`links` 由宿主从引用的快讯补，照 `line-naming.mjs` 的 `linksOf`）；agent 管的题材直接写 `ignition`/`catalysts`，记 `theme.change`（action `ignition`，by model）；所有者管的题材不写，返回在 `proposals` 里。身份一律不写。
  - `lineService.adopt({ themeId, symbol, identity, suffix, answerId }) → theme`：只改这一只的 `role`（`identity` 加上 `，suffix`），记 `theme.change`（action `role`，by owner），别的成员和字段不动。
  - `lineService.adoptIgnition({ themeId, answerId }) → theme`：把那份答案的起爆日和驱动写进题材，记 `theme.change`（action `ignition`，by owner）。
- [ ] **Step 1: 写失败的测试**
  - 账本：`a model cannot move an ignition already set`、`the owner can`、`undo of line.ignition brings the date before back`。
  - 服务：`applyAnswer writes the ignition of an agent theme and only proposes it for an owner's`、`applyAnswer never writes an identity`、`adopt changes one member's role and nothing else`、`after adopt the rules do not take an agent theme for hand-edited`（接着跑一次 `look`，题材仍归 agent）、`adopt is undoable`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5: Commit** — `feat(lines): an answer's ignition and catalysts land; the owner adopts an identity`

### Task 8: 答案员 `line-answerer.mjs`

**Files:**
- Create: `frontend/line-answerer.mjs`
- Test: `frontend/test/line-answerer.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `board.factsOf`，Task 2、3、5、6、7。
- Produces: `createAnswerer({ model, board, lines, book, archive, judgment, rules, stageOf, liveLines, log }) → { answer({ date, at, only?: lineId[], stripRoles?: boolean }) → Promise<[{ lineId, status: "done"|"failed"|"skipped", reason?, run? }]> }`
  - `liveLines(date) → [{ lineId, lineName, themeIds, lineUp }]`（server 里由现有的 `liveLinesTracked` 改出，加上 `themeIds`）。
  - 流程：`model.ready("answer")` 不 ok 就整轮跳过并记一句；`board.factsOf({ date, stripRoles })` 一次；按线把题材的事实分组（两个题材的线照"我替所有者定的"合并）；`pickLines`；逐条（不并发）`book.has` → 建证据 → `model.request({ kind: "answer", evidence })` → `validateAnswer` 已在 runner 里核过，这里 `resolveAnswer` → `book.add` → `lines.applyAnswer`；失败的 `book.fail`。一条线出错不影响别的线。
- [ ] **Step 1: 写失败的测试**（模型、行情服务都用桩）：`a line answered today is not asked again`、`a failed line does not stop the others`、`at most eight lines and no more calls than the cap allows`、`nothing is gathered when the model cannot run`、`the answer is filed under the day asked, not the day it ran`、`with stripRoles the evidence the model gets has no 总龙 anywhere`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过，加进 `check`。
- [ ] **Step 5: Commit** — `feat(answer): after the close, one model turn per line that has news`

### Task 9: 人工验收脚本 `scripts/who-leads-once.mjs`

**Files:**
- Create: `frontend/scripts/who-leads-once.mjs`
- Test: `frontend/test/who-leads-once.test.mjs`（只测 `--dry`，不调模型）

**Interfaces:**
- 用法：`node scripts/who-leads-once.mjs --data ~/.lunhui/workbench --cache ~/.lunhui/workbench-cache --date 2026-12-14 --theme quantum [--no-ignition] [--headlines ~/.lunhui/fixtures/who-leads-2026-12-14/headlines-handmade.json] (--dry | --yes)`
- 做的事：建一个临时目录，把 `themes.json`、`lines.jsonl`、`memory.jsonl`、`looks-*.jsonl` 和缓存里的 `role-days.json`、`daily-bars.json` **复制**进去（原目录只读）；`--no-ignition` 时在副本里去掉这个题材的 `ignition`；验收一律去掉题材里的身份（`stripRoles: true`）；`--headlines` 时把手工标题换成快讯存档的样子写进副本（时间写成那天 `09:00`，并在证据旁边的说明里写明"手工标题"）；行情服务用桩（不报价、不拉日线，日线只读副本里的 `daily-bars.json`）；`now` 定在那天北京 21:00。然后对这一条线跑一次答案员。
- 打印：证据字节数；模型答了什么（原样）；`resolveAnswer` 之后的样子；和样板对照的一张表（身份对 `who-leads.json` 的 `example`，依据列出来等人比）；这一次用了多久、几步、几次工具调用（从 `harness.json` 取），并追加一行到临时目录的 `calls.jsonl`。没有 `--yes` 就只说"会调一次模型"并停。
- [ ] **Step 1:** 写 `--dry` 的测试：`dry run builds the evidence in a temporary directory and leaves the given directories untouched`（跑前跑后对源目录算一遍文件哈希，相同）。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。
- [ ] **Step 5:** 对真实文件跑三次 `--dry`（场次 A：`--date 2026-12-14`；B：`--date 2026-12-15`；C：`--date 2026-12-14 --no-ignition --headlines …`），核对：A、B 的证据里没有候选日、有已定的 11-30；C 的候选日是 11-30、12-03、12-09，11-30 那天挂着手工标题；三份证据都没有"总龙""补涨龙"这类字；字节数都在 200 KiB 以内。
- [ ] **Step 6: Commit** — `feat(answer): a script to run one line's answer by hand, on copies`

### Task 10: 真实模型验收（人工，停下汇报）

不写产品代码。每次真实调用都记进 `docs/superpowers/plans/2026-12-15-stage2b-acceptance.md`（新文件，提交）：第几次、场次、用了多久、几步、几次工具调用、过没过宿主核对、不过的原因。

- [ ] **Step 1:** 先看今晚 20:30 线上的收盘起名跑通没有：只读 `GET http://127.0.0.1:4174/api/analysis/status` 和 `GET /api/lines`（`model` 里的 `last`）。没跑通，停下汇报，不做下面的步骤。
- [ ] **Step 2:** 只查登录：根目录 `npm run codex:status`。
- [ ] **Step 3:** 场次 A 跑一次 `--yes`。对照：身份 电科网安 总龙、格尔软件 前龙头（宿主加"被卡位"）、东信和平 补涨龙、吉大正元 助攻或跟风；电科网安、格尔软件、吉大正元每只至少两条依据和 `answer-2026-12-14.md` 说的是同一件事（原件里"吉大正元跌停"收盘后不成立，不算）。
- [ ] **Step 4:** 场次 B 跑一次。期望"走到哪一步"是全面退潮，指到总龙和补涨龙都在跌的事件；身份的日期跟着变。电科网安还叫不叫总龙，**不判对错**，把模型的说法原样列给所有者定。
- [ ] **Step 5:** 场次 C 跑一次。期望起爆日选 11-30，驱动指到 11-29、11-30 那两条手工标题。
- [ ] **Step 6:** 某一场没过：先看是宿主核得太死还是模型写得不对。改提示词或核对（改核对要写进偏离记录）后重跑那一场。**算上这三次，真实调用总共不超过 20 次；第 15 次时先停下来和所有者说一声现状。**
- [ ] **Step 7:** 停下汇报：三场的答案和样板并排（一张表），每次调用的时长、步数、工具调用次数，没过的地方。到了样板的水平，问所有者能不能做第二部分；没到，照设计稿"上线前先验"第 6 条，列出三个选择（裁证据、一只一只问、换模型）请他定。**这一步之前不做页面，也不把答案员接进收盘那一轮。**

---

# 第二部分：接上收盘、行情栏和页面（所有者看过第一部分的答案再开工）

### Task 11: 接进收盘那一轮和接口

**Files:**
- Modify: `frontend/line-service.mjs`、`frontend/server.mjs`、`frontend/role-tracks.mjs`、`frontend/market-board-service.mjs`、`frontend/line-table.mjs`
- Test: `frontend/test/line-service.test.mjs`、`frontend/test/server-*.test.mjs`（照现有的路由测试）、`frontend/test/market-board.test.mjs`、`frontend/test/line-table.test.mjs`

**Interfaces:**
- `createLineService({ ..., answerer = null })`：`closeNow` 先交起名，起名那次调用结束（不管成没成）再调 `answerer.answer({ date, at })`；两者都放进 `naming` 集合，`settled()` 等两者。没有候选线、不起名时也照样答。
- 路由：
  - `GET /api/lines/answers?date=YYYY-MM-DD` → 那天每条线的答案（含失败那条的原因）和 `model.status()`。
  - `POST /api/lines/answers/<answerId>/adopt` `{ themeId, symbol }` → `lineService.adopt`（身份和后缀取那份答案里的，不收前端传来的身份）；同源检查照现有写接口。
  - `POST /api/lines/answers/<answerId>/ignition` `{ themeId }` → `lineService.adoptIgnition`。
- 行情栏：
  - `eventsOf(members, { ..., dragon })`：`dragon` 是代码，给了就用它当总龙，不看 `short`。
  - 规则里要用总龙的地方按"所有者定的 → 模型上一份答案提的 → 规则领涨"取；`leadBy` 多一种 `"model"`。
  - 每个题材多 `answer`：这条线最新一份答案（`day`、结论、走到哪一步、起爆和之后、每只的身份提议和依据、后缀、段落号、"还要看"、判法没说到的），和这条线今天失败的原因（有的话）。
  - `conclusionAlertsOf({ answer, members, live, fresh })`（放在 `line-table.mjs`）：拿上一份结论比今天的事实，三种：带"龙"的提议身份今天断板或跌停；涨幅第一换人；身位最高换人。字句照设计稿："12-14 的结论里电科网安是总龙；今天它跌停。结论收盘后重出。"
- [ ] **Step 1: 写失败的测试**：`the answer runs after the naming of the close, even with no candidates`；`settled waits for the answers too`；`adopt takes the identity from the answer, not from the request`；`a cross-site adopt is refused`；`the model's 总龙 leads when the owner gave none`；`eventsOf takes the dragon it is given`；`a conclusion alert names the day of the conclusion`；`no conclusion alert when today's facts are not today's`。
- [ ] **Step 2–4:** 失败 → 实现 → 全过。server 里只在 `LUNHUI_LINES_MODEL` 没关时把答案员交给线的服务。
- [ ] **Step 5: Commit** — `feat(answer): answered after each close; read, adopted and alerted on the board`

### Task 12: 画布草图（停下给所有者看）

- [ ] **Step 1:** 读记忆 `workbench-design-canvas.md`，先读画布现状，再在行情栏那一排旁边加一块：题材展开后，上面是结论、走到哪一步、起爆两行和盘中提醒，中间是逐日表（2A 已有），下面每只一行"身份提议（模型提，MM-DD 起）+ 依据 + 段落号 + 还要看 + 采纳按钮"，事件清单收进"全部事件"。用量子科技场次 A 的真实答案填。另画两个状态：今天这一轮没出来；身份和所有者定的不一样（两个标签并排，样子不同）。
- [ ] **Step 2:** 停下，把画布地址给所有者看。他点头前不写页面。

### Task 13: 页面

**Files:**
- Modify: `frontend/market-page.js`（只改现有浏览器文件；要新增文件先在汇报里点名）
- Test: `frontend/test/market-page*.test.mjs`（照 2A 任务 10 的 `pageWith` / `click` 写法）

- [ ] **Step 1: 写失败的测试**：`the conclusion shows the day it was made`；`a proposed identity reads 模型提 and looks unlike the owner's`；`adopt posts the answer id and the stock only`；`a failed round says 今天这一轮没出来 and why`；`the alerts sit above the conclusion`；`every event stays under 全部事件`；`paragraph numbers come from the answer, never typed by the page`。
- [ ] **Step 2–4:** 失败 → 照画布定稿实现 → 全过。
- [ ] **Step 5:** 隔离副本里用真实数据看（记忆 `workbench-isolated-verify.md`；模型用场次 A 存下的答案，不再调模型）：截图量子科技展开后的样子，浅色和深色各一张。
- [ ] **Step 6: Commit** — `feat(market): the answer on the theme, proposals to adopt`

### Task 14（可砍）: 没有题材的线

- `factsOf` 之外加 `lineFactsOf({ date, lineId })`：成员 = 这一轮里这条线的涨停股票（按身位、首封排，最多 8 只），只有涨停池的事实，没有涨幅和量比；答案照出、照存，显示在复盘栏那条线下面。
- 测试：`a line without a theme gets an answer from the pools alone, with no gains`；复盘栏的测试一条。
- 所有者说砍就不做，在汇报里写"这样的线不出答案"。

### Task 15: 收尾

- [ ] 根目录 `npm run typecheck`、`npm test`、`npm --prefix apps/research-worker test`、`npm --prefix frontend run check`、`npm --prefix frontend test` 全过，贴结果。
- [ ] 偏离记录 `docs/superpowers/plans/2026-12-15-stage2b-ledger.md` 补齐。
- [ ] 停下汇报：分支、提交、测试数、验收调用次数和时长、新增浏览器文件（没有就写"没有"）。不推送、不开 PR、不重启。
