# 盘后新词·第二段（交给模型认）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个任务先写会失败的测试、`cd frontend && npm test` 看它失败，再改代码让它过，一个任务一次提交。

**Goal:** 第一段认出来的盘后新词，进 20:30 定稿那一轮交给起名模型认（每天最多 3 个、不加轮数）；开盘啦原因当带编号的消息给模型；认成线的词"按词归"（`tag.bind` 带 `match: "word"`），分组、逐日家数、行情栏和答案的"哪只涨停算这条线"都认；这一轮的记录带 `origin`；复盘栏和行情栏那一行写出来；盘中只做同花顺口径的新词提示（只显示）。

**Architecture:** 一个新的纯函数文件 `new-word-candidates.mjs` 把 `new-words.jsonl` 里那天定稿前的那条记录变成和常规候选同样形状的候选（多一个 `newWord`）；`line-service.mjs` 的收盘那一轮经注入的 `newWordsOf(date)` 拿记录、和常规候选合起来交给起名员，再试时从同一条记录重算；`line-naming.mjs` 把它们写进证据（开盘啦原因编成 `n..` 消息）、提示加三句、`decisionsOf` 给新词候选的决定带 `origin` 并补一条按词归；`line-ledger.mjs` 认 `match: "word"` 和 `origin`，并提供按词比的 `wordIn`；`line-groups.mjs`、`line-days.mjs` 三处匹配认按词归。盘中提示由 `new-words-service.mjs` 算（历史按天缓存），经 `line-service` 的 `look` 结果带进盘中那份复盘。

**Tech Stack:** Node ≥ 22.18 ES modules，`node:test`，原生浏览器 JS，目录 `frontend/`，不引 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-17-post-close-new-theme-design.md` 第五节（交给模型认）、第四节（盘中）、第八节里属于第二段的字；"所有者 12-17 已定"四条。

## 和设计稿不一样的地方（12-18 按 25 号 PR 和实现调整）

稿子写第二段时 25 号 PR（"自己转起来"第三、四节）还没合；现在合了（`dc6707a`）。对照之后：

1. **再试直接用 25 号 PR 的。** 收盘那一轮没成 30 分钟后再试、一天最多 2 次，已由 `line-service.mjs` 的 `closeAgain`/`retryClose` 做了（它重算的是 `closing.pool` 的常规候选）。新词候选挂在同一个 `closing` 上：收盘时把那条记录存进 `closing.newWords`，再试时按当时的账本和名单从这条记录重算（已经有去向的不再交），不重新取数。稿子第五节相应改了一句。
2. **行情栏那一行先有 25 号 PR 的半句。** 那一行现在是"标题＋；模型今天 N 轮没成：原因"，新词的半句接在它后面。
3. **agent 题材已经按自己的关键词跟（25 号 PR 第三节，`byWords`、`quiet` 的 `hasWord`，整串原因里"包含"就算）。** 这是题材的成员怎么换，不是线怎么分组；稿子"不做"里"不把题材自己的关键词变成按词归线"照旧成立，只是补一句说明，免得读的人以为关键词完全不起作用。按词归是线的事，英文按整词比，和题材关键词的"包含"不是一回事。
4. **`lineCounts` 已经认整串原因（25 号 PR Task 1）**，按词归直接接在它上面。
5. **"等 20:30 模型认"的时刻不写死**，用复盘定稿的时刻（`reviewDueAt`）换成北京时间来写（本机是纽约时区，换夏令时会挪）。
6. **按词归那一条由宿主补、记在模型那一轮名下**（`by: "model"`、同一个 `run`、同一个理由、带 `origin`）：模型的回答里没有 `match` 这一项（校验不收），只有新词候选判成新线或接线时宿主补；这样撤回、"理由"、"第几轮"都和那一轮的别的改动一样。经 `POST /api/lines/decisions` 由所有者或会话记的照稿子带 `match: "word"`。
7. **只给代表词记按词归**，并进来的词（"也写作"）不记。并进来的词多半第二天已在历史里，不会再报。
8. **新词记录加 `id`**（`origin.record` 用它）；第一段已经写下的记录没有 `id`，用它的 `at` 代替。
9. **北交所的不进给模型的成员**（家数照算、原因摘句照给）。
10. **复盘栏"去向"多三种说法**：模型判成泛标签；这一轮交了模型、还没去向；今天交不下（一天最多 3 个，之后两个交易日再交）。"已有线"在这个词是因为盘后新词归过去的时候写成"模型认成新线 X"或"模型接到线 X"。

11. **（审查后加）新词候选的 `tags` 只收这个词和它"也写作"的词**，成员的同花顺标签不收（校验拒）：那些多是别的题材的标签，写进来会把它们从原来的线挪走。**同一个词今天也是常规候选**（同花顺标签够 3 家）时只按常规的交一次。**按标签再归一次同一条线不会把按词归改回去**（只有撤回能）。

没有改所有者已定的四条和稿子的目标。

## Global Constraints

- 测试只用 `cd frontend && npm test`（带四个环境变量）；全做完跑 `docs/codex-integration.md` 的五项：根目录 `npm run typecheck`、`npm test`、`npm --prefix apps/research-worker test`、`npm --prefix frontend run check`、`npm --prefix frontend test`。新 `.mjs` 加进 `frontend/package.json` 的 `check`。
- 测试不碰网络、不调真实模型、不打 zzshare。
- 不加模型轮数，不改每天上限（起名 8 轮、盘中 3 轮、答案 12 次）；新词候选只进定稿那一轮（`closeDay`），盘中不交模型。
- 一轮新词候选最多 3 个；和常规候选合起来不超过 8 个（`MAX_CANDIDATES`），常规的先占。
- 开盘啦原因：每个候选最多 4 条，每条截到 160 字，来源写"开盘啦口径涨停原因（经 zzshare，别人写的，没核实）"，时间写取到的时间，没有链接。
- 按词归只收英文去掉连字符至少 3 个字符、汉字至少 2 个字的词。英文按整词比，汉字按包含。
- 不做第三段（落成题材）和第四段（核对）；不改 16 个题材、128 个序列的上限；不动 `apps/research-worker/lib/`。
- 页面不加版块，只在现有的列表和那一行加字。

## Review Focus

1. **按词归把不相干的拉进来**：短词、英文词被更长的英文词包住（"MATCH" 对 "MATCHING"）不算 → Task 1 `wordIn` 测试、Task 2 分组测试。
2. **按词归和已有的标签归线撞在同一个键上**：同一个词先被模型按标签归、再被宿主按词归，第二条不能被当成"没变"；撤回按词归后回到按标签归 → Task 1。
3. **新词候选挤掉常规候选**：常规 7 个时新词只能进 1 个；常规 8 个时一个也进不去，但页面要写"今天交不下" → Task 3、Task 5、Task 6。
4. **再试时这个词已经有了去向**（上一轮其实部分成了、或所有者手工归了）：不再交 → Task 5。
5. **zzshare 全天没取到**（记录里只有同花顺口径、没有摘句）：照交，证据里没有消息编号；模型只能判接线或泛标签，校验照旧 → Task 3。

---

## File Structure

| 文件 | 做什么 |
|---|---|
| `line-ledger.mjs`（改） | `wordIn(word, text)`；`tag.bind` 的 `match: "word"`；记录带 `origin` |
| `new-words.mjs`（改） | `appears` 改用 `wordIn`；`destinationOf` 多认泛标签和"因为新词归的"；页面"去向"的说法 |
| `line-groups.mjs`、`line-days.mjs`（改） | 分组、逐日家数、`belongsTo` 认按词归；`lineTagsOf`/`liveLinesOf` 带出按词归的词 |
| `market-board-service.mjs`、`line-answerer.mjs`、`server.mjs`（改） | 把线的按词归的词传到 `belongsTo` |
| `new-word-candidates.mjs`（新） | 记录 → 候选（纯函数） |
| `line-naming.mjs`、`line-model.mjs`（改） | 证据、提示三句、`decisionsOf` 的 `origin` 和按词归；起名员排序和上限 |
| `line-service.mjs`（改） | 收盘那一轮交新词候选、再试重算；`decide` 收 `origin`/`match`；`changes()` 带 `origin`；`look` 带盘中提示 |
| `new-words-service.mjs`（改） | 记录加 `id`；`closeInputOf(date)`；`intradayOf(...)`（历史缓存） |
| `daily-review-service.mjs`（改） | 盘中那份复盘带 `newWords` |
| `review-page.js`、`market-page.js`（改） | "因为盘后新词 X"；行情栏那一行的半句 |
| `README.md`、`package.json`（改） | 说明、check |

---

### Task 1: 账本认按词归和 `origin`

**Files:** `frontend/line-ledger.mjs`、`frontend/new-words.mjs`；测试 `frontend/test/line-ledger.test.mjs`、`frontend/test/new-words.test.mjs`

**Interfaces — Produces:**
- `wordIn(word: string, text: string) → boolean`（从 `new-words.mjs` 的 `appears` 搬来；`appears` 改成它的别名，行为不变）。
- `isMatchWord(word) → boolean`：英文（`/^[A-Za-z0-9-]+$/` 且有字母）去连字符 ≥3，或其余 ≥2 个字。
- 折叠后 `state.tags` 的值多一个可选 `match: "word"`。
- `planDecision` 收 `tag.bind` 的 `match: "word"`；记录写 `match: "word"`，`before` 多 `match`（之前的那条是不是按词归）。
- `meta.origin`：`{ kind: "newWord", word: string, record: string }` 合法时原样进记录的 `origin`，否则不写。

- [ ] 测试 `wordIn`：`wordIn("JEPA","参股考拉悠然（JEPA概念）")` 真、`wordIn("JEPA","WA-JEPA")` 真、`wordIn("MATCH","MATCHING法案")` 假、`wordIn("稀土","稀土永磁")` 真。
- [ ] 测试：`tag.bind {tag:"JEPA", lineId, match:"word"}` 折叠后 `state.tags.get("jepa").match === "word"`；同一条线已按标签归了 `JEPA`，再按词归不是 noop，`before` 写着 `{ lineId, match: null }`；撤回按词归后回到按标签归（`match` 没有）；已按词归了再按词归是 noop；`match:"word"` 而词太短（"AB"、"光"）被拒，原因"按词归的词要英文至少 3 个字符、汉字至少 2 个字。"；`match` 是别的值被拒（看不懂）。
- [ ] 测试：`meta.origin` 合法时记录带 `origin`，残缺（缺 `word`）时不带；`undo` 记录不带。
- [ ] 改，跑过，提交 `feat(lines): the ledger binds a word by the word, with where it came from`。

### Task 2: 三处匹配认按词归

**Files:** `frontend/line-groups.mjs`、`frontend/line-days.mjs`、`frontend/market-board-service.mjs`、`frontend/line-answerer.mjs`、`frontend/server.mjs`（`boardLineOf`）、`frontend/scripts/who-leads-once.mjs`（同样的 `lineOf`）；测试 `line-groups.test.mjs`、`line-days.test.mjs`、`market-board*.test.mjs`、`line-answerer.test.mjs`

**Interfaces — Produces:**
- `lineWordsOf(state) → Map<lineId, string[]>`（line-groups.mjs，合并后的线；按词归的词）。
- `groupByLines`：一只股票的标签按 `+` 连成整串，按词归的词 `wordIn` 在整串里就进那条线；一条线只进一次。
- `lineCounts(dayUp, state)`：同上，整串是 `entry.r`。
- `belongsTo({ tagKeys, words, lineWords = [] })`：`lineWords` 按 `wordIn`，`words` 照旧按包含。
- `lineTagsOf(state)` 的每项多 `match`；`liveLinesOf` 每项多 `lineWords`，并用它数家数。
- 线对象 `{ id, name, tagKeys, tags, owner }` 多 `lineWords: string[]`（server `boardLineOf`、answerer 传给 `lineFactsOf`），`market-board-service` 两处 `belongsTo` 带上。

- [ ] 测试（groups）：账本里 `JEPA` 按词归到线 L；池子里思特奇标签 `["参股考拉悠然（JEPA概念）","算力调度"]`、千里科技 `["JEPA世界模型"]`、某只 `["MATCHING"]`：前两只进 L，L 2 家，不会因为两样都对上算两次；按标签归（没有 `match`）时只有一字不差的才进。
- [ ] 测试（lineCounts）：`{ sz1: { r: "参股考拉悠然（JEPA概念）+算力" } }` 给 L 算 1。
- [ ] 测试（belongsTo）：`lineWords: ["JEPA"]` 认 `"WA-JEPA+x"`、不认 `"JEPAX"`；`liveLinesOf` 的结果带 `lineWords`。
- [ ] 测试（board）：线带 `lineWords` 时 `factsOf` 数到原因里带这个词的涨停。
- [ ] 改，跑过，提交 `feat(lines): a word bound by the word is found in the whole reason`。

### Task 3: 记录变成新词候选

**Files:** 新 `frontend/new-word-candidates.mjs`；改 `frontend/new-words.mjs`（`destinationOf`）、`frontend/new-words-service.mjs`（记录 `id`、`closeInputOf`）；测试新 `frontend/test/new-word-candidates.test.mjs`、`new-words.test.mjs`、`new-words-service.test.mjs`

**Interfaces — Produces:**
- `NEW_WORD_MAX = 3`、`KPL_SOURCE = "开盘啦口径涨停原因（经 zzshare，别人写的，没核实）"`、`KPL_QUOTES = 4`。
- `newWordCandidates({ record, earlier = [], themes = [], state, pool = [] }) → group[]`，最多 `NEW_WORD_MAX` 个。先当天 `record.result.words`（按记录里的顺序），再 `earlier`（`[{ date, record }]`，前两个交易日的那条记录）里报过、今天 `record.result.earlier` 还有人带着的词，标 `earlierFrom: date`。只要 `destinationOf(...).kind` 是 `waiting` 或 `likely` 的。每个 group：
  `{ key: "word:<tagKey>", lineId: null, name: word, tag: word, candidate: true, limitUpCount, leader, members, newWord: { word, merged, kpl, ths, likely: 线名|null, earlierFrom: date|null, record: id, at: kplAt, quotes: [{ name, text }] } }`。
  `members`：带着的沪深股票（北交所不放），最多 8 只，按连板高、首封早排；`symbol` 从池子按六位代码找，找不到按 `6`→`sh`、`0/3`→`sz` 补；每只 `{ symbol, name, streak, firstSealTime, reasons: 同花顺标签, kplHead }`。`limitUpCount` 是带着的家数（含北交所）。`quotes`：有摘句的开盘啦带着的股票，按连板、首封挑 4 条（前几天报过的词用那天记录里的摘句）。
- `recordIdOf(record) → record.id ?? record.at`。
- `destinationOf` 多两种：`generic`（这个词是账本的泛标签）放在 `line` 之后、`fixed` 之前；`line` 带 `byWord: true|false`（这个词自己是不是按词归的）。
- `new-words-service`：`runRule` 写的记录多 `id`（`newId`，默认 `randomUUID`）；`closeInputOf(date) → { record, earlier: [{ date, record }] } | null`，`record` 是那天最后一条 `slot !== "morning"` 的记录。

- [ ] 测试（12-16 样子）：记录里 JEPA 3 家（千里科技、思特奇、天奇股份，都是开盘啦）、名单没有 JEPA、账本没有：出一个候选，`tag: "JEPA"`、`merged: ["LeCun"]`、`newWord.kpl === 3`、`ths === 0`、3 条摘句、`members` 3 只带 `kplHead`。
- [ ] 测试：名单有 JEPA 题材（关键词带 JEPA）→ 不出；账本已归线 → 不出；泛标签 → 不出；`regular` → 不出；`likely` → 出且 `newWord.likely` 是线名。
- [ ] 测试：5 个新词只出 3 个；北交所不进 `members` 但算在 `limitUpCount`；没有开盘啦摘句（zzshare 那天没取到）时 `quotes` 是空。
- [ ] 测试：前一天报过、今天还有 2 家带着、去向还是等模型认的词出，`earlierFrom` 是那天；没人带着的不出。
- [ ] 测试（service）：记录带 `id`；`closeInputOf` 跳过 `morning`、带上前两个交易日的记录。
- [ ] 改，跑过，提交 `feat(new-words): the day's run makes candidates for the closing round`。

### Task 4: 证据、提示和决定

**Files:** `frontend/line-naming.mjs`、`frontend/line-model.mjs`（`createNamer`）、`frontend/line-service.mjs`（`decideNow`）、`frontend/server.mjs`（`decisionsProblem`）；测试 `line-naming.test.mjs`、`line-model.test.mjs`、`lines-route.test.mjs`、`harness/lines-runner.test.mjs`（如果证据形状校验到）

**Interfaces — Produces:**
- `buildNamingEvidence` 的候选里，带 `newWord` 的多 `newWord: { note, merged, kpl, ths, earlierFrom, likely, reasons: [消息编号] }`，`note` 为 `新词候选：前 20 个交易日两个口径都没出现过、今天 N 家带着，不够常规门槛（开盘啦口径 a 家、同花顺口径 b 家）`；成员多 `kplHead`。开盘啦摘句排在常规消息（已截到 60 条、编号之后）后面接着编号，`{ id, time: 取到的时间（北京 YYYY-MM-DD HH:MM）, source: KPL_SOURCE, title: "<股票名>涨停原因", summary: 摘句, url: null }`。
- 候选的先后：常规的按强弱排、截到 `MAX_CANDIDATES`；新词的接在后面，最多 `min(3, 8 - 常规数)`，按给的顺序。（排序从 `createNamer` 挪进 `buildNamingEvidence`，`createNamer` 不再排。）
- `NAMING_HINT` 多三句（照稿子，第一句补上"成员的同花顺标签多是别的题材，不要写进 tags"）。
- `decisionsOf`：新词候选的每个决定带 `origin: { kind: "newWord", word, record }`；判 `new` 或 `continues` 时多一条 `{ kind: "tag.bind", tag: word, lineId, match: "word", origin, why, evidence }`（词不够长就不补）。
- `decideNow`：决定里的 `origin` 进 meta；`match` 只在 `by` 是 owner/session，或 `by` 是 model 且决定带 `origin.kind === "newWord"` 时收，否则拒"按词归只由宿主给新词记，或者由你定。"。`POST /api/lines/decisions` 的 `tag.bind` 可带 `match: "word"`。

- [ ] 测试（evidence）：常规 7 个＋新词 3 个 → 证据 8 个，最后一个是第一个新词；常规 8 个 → 没有新词；新词的摘句编号接在消息后、来源字样对、`url` 为 null、截到 160 字。
- [ ] 测试（hint）：`NAMING_HINT` 含"据涨停原因说"、"都不照做"、"不够常规门槛"三处。
- [ ] 测试（decisionsOf）：JEPA 判 new → `line.create`、`tag.bind JEPA`、`tag.bind JEPA match word`，三条都带 `origin`；判 generic → `tag.generic JEPA` 带 `origin`，没有按词归；常规候选的决定没有 `origin`。
- [ ] 测试（validate）：新词候选判 new 指摘句编号能过；模型回答里写 `match` 被拒（不认识的项）。
- [ ] 测试（decide/route）：model 带 `match` 而没有 `origin` 被拒；owner 经路由带 `match: "word"` 记上了。
- [ ] 改，跑过，提交 `feat(lines): the namer reads new-word candidates and their 开盘啦 reasons`。

### Task 5: 收盘那一轮交新词候选，再试从记录重算

**Files:** `frontend/line-service.mjs`、`frontend/server.mjs`（接 `newWordsOf`）；测试 `line-service.test.mjs`

**Interfaces — Consumes:** `newWordCandidates`（Task 3）。**Produces:** `createLineService({ ..., newWordsOf = null })`，`newWordsOf(date) → { record, earlier } | null`（server 接 `newWordsService().closeInputOf`）。

- [ ] 测试：收盘时常规 1 个、新词 2 个 → 起名员收到 3 个候选，`kind: "close"`；没有常规、只有新词 → 也起名一轮；`newWordsOf` 抛错或回 null → 照常只交常规的，日志写一句。
- [ ] 测试：起名没成 → 30 分钟后再试时新词候选从同一条记录重算（`newWordsOf` 不再被调），其间账本已把 JEPA 归了线 → 这次不再交 JEPA。
- [ ] 测试：同一天 `closeDay` 被调两次，已交过的新词不再交。
- [ ] 改：`closeNow` 里 `basis !== "reason"` 时也交新词候选；`closing` 多 `newWords`；`handed.close` 记 `word:` 键，没成时去掉。跑过，提交 `feat(lines): the closing round hands the new words over`。

### Task 6: 说出来（复盘栏、行情栏那一行）

**Files:** `frontend/line-service.mjs`（`changes()`、`wordOrigins()`）、`frontend/new-words.mjs`（`newWordsView`、`newWordsLine`）、`frontend/server.mjs`、`frontend/review-page.js`、`frontend/market-page.js`；测试 `line-service.test.mjs`、`new-words.test.mjs`、`daily-review-route.test.mjs`、`review-page.test.mjs`、`market-page.test.mjs`

**Interfaces — Produces:**
- `changes(date)` 每项多 `origin`（记录里有就带 `{ kind, word }`）。复盘栏那条后面写"（因为盘后新词 JEPA）"。
- `wordOrigins() → Map<tagKey, { created: boolean }>`：没撤回的带 `origin` 的 `tag.bind`（词）和 `line.create`。
- `newWordsView(record, { themes, state, origins, handed, due })`：`due` 是定稿的北京时刻 "HH:MM" 或 null；`handed`：那天收盘那一轮已经开过（复盘已存）。去向的说法：
  - `line` 且 `origins` 有这个词：`模型认成新线 X` / `模型接到线 X`；
  - `generic`：`模型判成泛标签，不成线`；
  - `waiting`/`likely` 且排在前 3：开过了 `交给模型了，还没认出去向（那一轮没成或被上限挡住，会再试）`，没开过 `等 ${due ?? "定稿"} 那一轮交模型认`；排在 3 之后：`今天交不下（一天最多交模型 3 个），之后两个交易日再交`。
- `newWordsLine(record, context) → string|null`（行情栏的半句）：前 3 个词，`盘后新词：JEPA（3 家，等 20:30 模型认）`；有了去向的写 `JEPA → 新线 X` / `JEPA → 线 X` / `JEPA → 泛标签` / `JEPA 已在名单`。没有词时 null。
- `GET /api/review` 多 `newWords: { date, line }`（日期取那一行显示的那天：盘中那份没有时取最近一份复盘；没有记录时 null）。
- 行情栏那一行：`标题 + roundsNote + "；" + line`。

- [ ] 测试（changes）：带 `origin` 的记录 `changes()` 有 `origin.word`；页面那条写"因为盘后新词 JEPA"。
- [ ] 测试（view）：上面每种去向一个例子；12-16 的样子在复盘没存前写"等 20:30 那一轮交模型认"。
- [ ] 测试（line/route/page）：`/api/review` 带 `newWords.line`；行情栏那一行显示 `…；盘后新词：JEPA（3 家，等 20:30 模型认）`；没有时不加。
- [ ] 改，跑过，提交 `feat(new-words): the review and the market line say where each word went`。

### Task 7: 盘中只做同花顺口径的提示

**Files:** `frontend/new-words.mjs`（`historyFor`）、`frontend/new-words-service.mjs`（`intradayOf`）、`frontend/line-service.mjs`（`hint` 注入）、`frontend/daily-review-service.mjs`、`frontend/server.mjs`、`frontend/market-page.js`；测试对应的几个

**Interfaces — Produces:**
- `historyFor({ date, kplOf, thsOf, useKpl }) → history`（从 `newWordsFor` 拆出来，`newWordsFor` 改用它）。
- `intradayOf({ date, pool, tags }) → [{ word, count }]`：今天的同花顺行由池子（名字、连板、首封）和标签（`+` 连成整串）拼；开盘啦口径今天当没取到；历史两个口径都用，按 `date` 缓存（换日重算）；只留去向不是 `listed`/`line`/`fixed`/`generic` 的；最多 3 个。不写任何文件。
- `createLineService({ ..., hint = null })`：盘中（`at` 在收盘前）的 `look` 调 `hint({ date, pool, tags })`，结果放在 look 的返回里 `newWords`（出错就没有）。
- 盘中那份复盘（`live`）带 `newWords`；行情栏那一行（盘中）加 `；同花顺口径的新词：JEPA（2 家，只是提示，收盘后再认）`。收盘后的 live 不加（收盘后的半句是 Task 6 的）。

- [ ] 测试（service）：历史里没有、今天池子里 2 家带"JEPA"的 → `[{ word: "JEPA", count: 2 }]`；历史 20 天只读一次（第二次不再读）；名单已有 JEPA 题材 → 空；不写文件。
- [ ] 测试（line-service）：盘中 `look` 的结果带 `newWords`；收盘后的 look 不调 `hint`。
- [ ] 测试（daily-review、market-page）：盘中那份带 `newWords`；那一行的半句。
- [ ] 改，跑过，提交 `feat(new-words): a hint of Tonghuashun's new words during the session`。

### Task 8: 说明、check、重放看给模型的那一段

**Files:** `frontend/README.md`、`frontend/package.json`、`frontend/scripts/replay-new-words.mjs`（`--handover`：打印某天交给模型的候选那一段）；设计稿同步改；测试 `replay-new-words.test.mjs`

- [ ] `--handover <日期>`：用重放的结果、空账本、空名单，打印 `buildNamingEvidence` 里新词候选和开盘啦消息那几段（JSON）。测试：12-16 样子的小样本打印出 JEPA 候选和 3 条消息。
- [ ] README：新词怎么进收盘那一轮、按词归、页面那几句、盘中提示。`check` 加 `new-word-candidates.mjs`。
- [ ] 跑五项全套检查。提交 `docs(new-words): stage 2 in the README`。
