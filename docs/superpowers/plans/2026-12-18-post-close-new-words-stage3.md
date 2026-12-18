# 盘后新词·第三段（落成题材）实施计划

> **2026-12-18 所有者改了：新词认出的线也等到主线档再建题材，不再报词当晚就建。** 下面"当晚建""两个交易日内补建""每个报词日最多 1 个""够主线前只追加（`young`）""报词那晚不另建普通题材（`held`）""删题材后立刻补建（`fillNewWords`）"都撤了：建题材改由规则在线到了主线档那天照常做（`planThemeSync` 的 `themeOf` 给新词的线套上新词的关键词和说明），放不下照旧记一条、列两个可删的，下一次检查线还在主线档就补建。分支 `claude/new-word-theme-waits-for-tier`。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个任务先写会失败的测试、`cd frontend && npm test` 看它失败，再改代码让它过，一个任务一次提交。

**Goal:** 收盘那一轮模型把盘后新词认成新线后，当晚由规则建题材（每个报词的交易日最多 1 个，编号 `line-<线编号>`，核心叫"领涨"，说明以"<日期> 收盘后自动加的："开头、写出处和"没核实"）；名单放不下就记"没放进名单"、页面点名并列出最久没涨停的两个 agent 题材供所有者删；之后两个交易日里一有地方就补建；没够主线前只追加。

**Architecture:** 新的纯函数文件 `new-word-theme.mjs` 由线、新词记录里那一条、当天的池子算出要建的题材（成员的排法从 `new-word-candidates.mjs` 抽出来共用）。`line-service.mjs` 加 `placeNewWords(date)`：收盘那一轮起名结束后、每次检查之后、以及所有者删题材之后各跑一次，在同一条串行队列里；找账本里带新词出处、模型建的线（报词日在最近三个交易日内），按"今天还没建过、这条线还没有题材、放得下"建，走和规则建题材同一套 `themes.upsert` + `theme.change`（不走手工 `PUT /api/themes`，所以不会被 `linkNewThemes` 另建一条同名线）。`line-themes.mjs` 的 `planThemeSync` 多认一种"新词题材够主线前只追加"。页面由 `wordOrigins()` 带出建成/放不下，`spareThemes(date)` 给出最久没涨停的两个 agent 题材。

**Tech Stack:** Node ≥ 22.18 ES modules，`node:test`，原生浏览器 JS，目录 `frontend/`，不引 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-17-post-close-new-theme-design.md` 第六节（落成题材）、第八节里属于第三段的字、"所有者 12-17 已定"第 1、2 条、"验收·落成题材"。

## 和设计稿不一样的地方（12-18 按现状调整）

1. **序列上限现在是 192，不是 128**（26 号 PR）；题材个数上限仍是 16。"放得下"用 `themes-service.mjs` 的 `noRoomReason`（和规则建题材同一个检查），数字跟着它走。写这份计划时线上 15 个题材、130/192 个序列：只剩 1 个题材位置，序列不是瓶颈。
2. **"每天最多 1 个"按报词的那个交易日算**（新词记录的日子），补建也算那一天的；建题材那条 `theme.change` 和"没放进名单"那条都记在报词那天名下（`day` 是报词日），所以那天复盘栏"agent 改了什么"里能看到。
3. **补建的时机**：稿子写"下一次检查就补建"。收盘后工作台不再定时检查（只有收盘后那几次看盘），所以多加两处：收盘那一轮起名结束后；所有者在复盘栏（或任何地方经 `DELETE /api/themes/<id>`）删了题材之后立刻试一次。这样"当晚或第二天第一次检查"都能补上（已定第 1 条的说法）。
4. **跟着走的角色写带日期的事实**（"12-16 首板，开盘啦口径带 JEPA，没核实"），规则把这种以"MM-DD "开头、以"没核实"结尾的角色当成自己写的（和"领涨""同题材观察"一样），不当成所有者或会话特意放的：以后换成员时可以被挤掉、角色照位置改。否则 25 号 PR 的"特意放的不挤掉"会把它们一直留着。
5. **"够主线前只追加"的判法**：新词题材在规则还没给它做过一次 `members`（换成员只在够主线时做）之前算"没够主线"，当天这条线的涨停股（按词归、按标签归、题材关键词找到的）追加到跟着走的后面，角色"同题材观察"；够过一次主线以后照 agent 题材的规矩走。
6. **关键词**：这个词（2 到 8 个字、不带空格和加号时；超过 8 个字的词，如"DeepSeek拟IPO"，不进关键词，线上靠按词归认），加上模型同一轮归给这条线的其他标签里够格的，最多 6 个（`themes-service` 的限制）。
7. **"删"的按钮只在复盘栏**。行情栏顶上那一行是一行可展开的字（`<summary>`），里面不放按钮；那一行写"JEPA → 新线 X（放不下；可删 A、B，在复盘栏点）"。见"要问所有者的"。
8. **只有模型在收盘那一轮建的线才落题材**（记录 `kind: "line.create"`、`by: "model"`、带新词出处）。所有者或会话经 `POST /api/lines/decisions` 建的线不自动落题材（那是 12-18 线上用过的路，规则照常按主线门槛建）。
9. **两只北交所以外的、工作台能放进题材的股票**（`isSectorStockSymbol`）不到 2 只就不建，记一行日志，不算"放不下"。

10. **（审查后加）"删一个，两个交易日内会补建"只在还能补的时候说**：过了窗口、那天已建了别的词的题材、线被并走了，就改说"名单放不下，没加题材，也不再补建"，不出"删"。**存题材被拒但不是因为位置**（比如来源标题空）只记日志，不记"放不下"。**报词那天晚上**，规则不给这条新词线按主线另建普通题材（留给新词题材，带出处和说明）。

没有改所有者已定的四条和稿子的目标。

## Global Constraints

- 测试只用 `cd frontend && npm test`；不碰网络、不调真实模型（`LUNHUI_LINES_MODEL=off`）、不打 zzshare。全做完跑 `docs/codex-integration.md` 五项：根目录 `npm run typecheck`、`npm test`、`npm --prefix apps/research-worker test`、`npm --prefix frontend run check`、`npm --prefix frontend test`。新 `.mjs` 加进 `frontend/package.json` 的 `check`。
- 不放宽 16 个题材、192 个序列的上限；放不下时不删、不挤、不缩小别的题材。
- 不加模型轮数；第三段不调模型。
- 核心最多 4 只、角色"领涨"；跟着走的最多 20 只；北交所不放。
- 说明开头 `<报词日 YYYY-MM-DD> 收盘后自动加的：`；出处一句只写"开盘啦口径的涨停原因里 N 家带"词""、同花顺口径几家、只在开盘啦口径带的是谁、开盘啦题材头，结尾"原因是别人写的，没核实。"；不引正文。
- 不做第四段（概念库、巨潮）；不动 `apps/research-worker/lib/`；页面不加版块。

## Review Focus

1. **同一条线两次建题材**（收盘后建了，下一次检查又按主线建一个，或手工那条路另建一条线）→ Task 3 测试：建成后 look 不再建；`linkNewThemes` 不另建线。
2. **撤回或所有者删掉后又被建回来** → Task 3 测试：撤回 create 后、手删后，`placeNewWords` 都不再建。
3. **补建窗口算错**（第三个交易日还补、或周末算进去）→ Task 3 测试用交易日历：12-16 报的词 12-18 还补、12-21 不补。
4. **放不下时一天写多条记录、或删了别的题材** → Task 3 测试：同一天跑三次只一条 `theme.noRoom`，名单不变。
5. **页面把"已建成"说成"已在名单（题材 X）"或把放不下说成"等模型认"** → Task 4 测试。

---

## File Structure

| 文件 | 做什么 |
|---|---|
| `new-word-theme.mjs`（新） | `newWordTheme(...)`：纯函数，算要建的题材 |
| `new-word-candidates.mjs`（改） | 抽出 `holderMembers(holders, pool)` 共用 |
| `line-themes.mjs`（改） | 规则自己的"带日期事实"角色；`young` 新词题材只追加 |
| `line-service.mjs`（改） | `placeNewWords`、`fillNewWords()`、`spareThemes(date)`、`wordOrigins` 带题材和放不下、look 传 `young` |
| `new-words.mjs`（改） | 去向的说法：建成了、放不下（带可删的两个） |
| `server.mjs`、`review-page.js`（改） | context 带 `spare`；删题材后补建；复盘栏放不下那条后面的"删" |
| `README.md`、`package.json`、设计稿（改） | 说明、check、"12-18 按现状调整" |

---

### Task 1: 新词题材长什么样（纯函数）

**Files:** 新 `frontend/new-word-theme.mjs`；改 `frontend/new-word-candidates.mjs`；测试新 `frontend/test/new-word-theme.test.mjs`

**Interfaces — Produces:**
- `holderMembers(holders, pool) → [{ symbol, name, streak, firstSealTime, reasons, kplHead, from }]`（new-word-candidates.mjs；沪深、按连板高、首封早排；`newWordCandidates` 改用它，行为不变）。
- `NEW_WORD_ROLE_RE = /^\d{2}-\d{2} .*没核实$/`（new-word-theme.mjs 导出，line-themes 用）。
- `newWordTheme({ day, line, entry, pool = [], tags = [], poolSource }) → theme | null`：`entry` 是新词记录里那一条（`{ word, merged, kpl, ths, holders }`）；能放进题材的不到 2 只回 null。题材 `{ id: line-<id>, name: line.name 截 12 字, description, index: null, cores, followers, universeNote, sources, reasonWords? }`。

- [ ] 测试（12-16 样子：千里科技 2 板、思特奇首板、天奇股份首板，都只来自开盘啦，题材头"物理AI+数据安全"）：`id === "line-lj"`；核心 3 只顺序按身位、角色都是"领涨"；没有跟着走的；`description` 以"2026-12-16 收盘后自动加的："开头、含线的催化、含`开盘啦口径的涨停原因里 3 家带“JEPA”（千里科技、思特奇、天奇股份），同花顺口径 0 家`、含"物理AI+数据安全"、以"原因是别人写的，没核实。"结尾；`reasonWords` 是 `["JEPA"]`；`sources[0]` 是池子来源，线的 https 链接跟在后面、http 的不放。
- [ ] 测试：6 只时第 5、6 只进跟着走的，角色形如 `12-16 首板，开盘啦口径带 JEPA，没核实`，匹配 `NEW_WORD_ROLE_RE`；两个口径都带的写"两个口径都带"，只同花顺的写"同花顺口径带"；同花顺也有家数时出处点名"只在开盘啦口径带的：X"。
- [ ] 测试：北交所和只剩 1 只沪深时回 null；超过 8 个字的词不进 `reasonWords`，`tags` 里够格的（2 到 8 个字、不重复）跟在词后面，最多 6 个；没有关键词时没有 `reasonWords` 这一项。
- [ ] 改，跑过，提交 `feat(new-words): what a new word's theme looks like`。

### Task 2: 规则认"带日期事实"的角色、新词题材没够主线只追加

**Files:** `frontend/line-themes.mjs`；测试 `frontend/test/line-themes.test.mjs`

**Interfaces — Produces:** `planThemeSync({ ..., young = new Set() })`：`young` 是还没够过主线的新词题材的编号。对 `young` 里的 agent 题材：当天有这条线的组（含关键词找到的）但不够主线时，名单里没有的能放进的股票追加到跟着走的后面（角色"同题材观察"），满 20 只记 `noRoom`，放不下记 `noRoom`；不换核心、不改名。够主线时照原来的 agent 规矩走。

- [ ] 测试：`young` 里的题材、当天 2 家（不够主线）其中 1 家是新的 → 一个 `append`，核心不动、新的那只在跟着走的最后；不在 `young` 里的同样情形 → 没有动作。
- [ ] 测试：`young` 题材当天够主线 → `members`（照 agent 规矩）。
- [ ] 测试：跟着走的里角色 `12-16 首板，开盘啦口径带 JEPA，没核实` 的股票不算特意放的：满了时可以被挤掉、留下时角色换成"同题材观察"或"领涨"。
- [ ] 改，跑过，提交 `feat(lines): a new word's theme only gathers until its line is main`。

### Task 3: 收盘后建、放不下、补建

**Files:** `frontend/line-service.mjs`；测试 `frontend/test/line-service.test.mjs`

**Interfaces — Consumes:** `newWordTheme`、`NEW_WORD_ROLE_RE`（Task 1）、`young`（Task 2）、已有的 `newWordsOf(date)`。
**Produces:**
- 内部 `placeNow(date, at)`：报词日 D 取 `[date, ...前 2 个交易日]`；每个 D：已有一条 `theme.change create` 带新词出处、`day === D` 的就跳过（不管撤没撤回）；否则按新词记录里的顺序挑 D 那天模型建的、带新词出处、没撤回、没并走的线（`line.create`，`by: "model"`，`dayOf === D`）；这条线名单里已有题材、账本里有过任何 `theme.change` 或 `theme.link` 指向它的题材的跳过；用 `newWordsOf(D)` 找这个词那一条（`words` 里，没有再找 `earlier`），池子用收盘时那份（同一天）或日线本 D 那天的；`newWordTheme` 为 null 记日志；`noRoomReason(名单, 题材)` 不为空 → 写 `theme.noRoom`（带 `origin`、`day: D`，同一个题材同一 D 只一条）、试下一条线；放得下 → `themes.upsert` + `theme.change create`（`by: "rule"`、`why: "盘后新词 <词>，模型认成新线"`、`origin`、`day: D`），这一天就满了。
- 触发：收盘那一轮起名结束后（不管成没成）排进串行队列跑一次；`lookNow` 在动完名单后跑一次；`fillNewWords() → Promise` 对外（server 删题材后调），日期取当天（交易日历的 `expectedQuoteDate`，取不到用最近收盘日）。
- `lookNow` 给 `planThemeSync` 传 `young`：带新词出处的 `theme.change create` 的题材里，之后还没有规则写过 `members` 的。
- `wordOrigins()` 的值多两个可选项：`theme: { id, name }`（这个词建成的题材，没撤回）、`noRoom: 原因`（最近一条带这个词出处的 `theme.noRoom`，建成了就没有）。
- `spareThemes(date) → [{ themeId, name, last: 日期|null }]`：名单上的 agent 题材按最近一次有涨停（日线本里 date 及以前，这条线的家数 > 0 或原因里有它的关键词）从早到晚排、从没见过的排最前，取 2 个。

- [ ] 测试（建）：收盘那一轮的起名员桩替模型 `decide` 一条带 JEPA 出处的新线（和 stage 2 一样带按词归）；`closeDay` + `settled()` 后名单里有 `line-<id>`，核心 3 只"领涨"；账本最后一条是 `theme.change create`，`by: "rule"`、`day` 是报词日、`origin.word === "JEPA"`；`changes(D)` 里那条写"新建题材"并带 `origin`。
- [ ] 测试（一天一个）：模型同一轮建了两条新词线 → 只建第一条（按新词记录的顺序）；第二天的 look 不再为 D 建第二个。
- [ ] 测试（不建的）：判成接到已有线的不建；所有者经 `decide` 建的带出处的线不建；撤回 `theme.change create` 后再跑 look 不再建；所有者手删后（look 记成他的）不再建；建成后下一次 look 不重复建、`linkNewThemes` 不另建线。
- [ ] 测试（放不下）：名单 16 个 → 没建、一条 `theme.noRoom`（`origin.word`、`day` 对），名单不变；同一天 look 三次还是一条；`wordOrigins().get("jepa").noRoom` 是那个原因。
- [ ] 测试（补建）：放不下后删掉一个题材、`fillNewWords()` → 建成，记在 D 名下；用真实交易日历：D=2026-12-16，在 12-18 的 look 里还补、在 12-21 的 look 里不补。
- [ ] 测试（young）：建成后第二天 look，这条线 1 家涨停（按词归）→ 追加到跟着走的；`spareThemes` 返回最久没涨停的两个 agent 题材（日线本桩）。
- [ ] 改，跑过，提交 `feat(lines): a new word the model made a line gets its theme that evening`。

### Task 4: 页面说建成了、放不下、可删哪两个

**Files:** `frontend/new-words.mjs`、`frontend/server.mjs`、`frontend/review-page.js`；测试 `new-words.test.mjs`、`review-page.test.mjs`、`daily-review-route.test.mjs`（或 server 路由测试里删题材那条）

**Interfaces — Produces:**
- context 多 `spare: [{ themeId, name, last }]`（server `wordsContext` 用 `lines.spareThemes(date)`）。
- `destinationWords`：`listed` 且 `origins` 有 `theme` 且名字相同 → `模型认成新线，当晚加了题材 X`；`line` 且 `created` 且有 `noRoom` → `模型认成新线 X；名单放不下（原因），没加题材。删一个题材，两个交易日内会补建`。
- `newWordsView` 的 item 在放不下时多 `spare`（context 的 `spare`）并多一行`最久没涨停的 agent 题材：A（12-05 起没涨停）、B（日线本里没见过涨停）`。
- `newWordsLine`：`JEPA → 新线 X，加了题材` / `JEPA → 新线 X（放不下；可删 A、B，在复盘栏点）`。
- 复盘栏 `newWordsHtml(view, themeList)`：item 的 `spare` 每个出一个现成的"删"（`themeControl`）。
- `DELETE /api/themes/<id>` 删成以后 `lineService().fillNewWords()`（不等它，出错只记日志）。

- [ ] 测试（view/line）：上面三种说法各一个例子；`spare` 只在放不下时出现。
- [ ] 测试（page）：放不下那条下面有两个 `data-review="delete-theme"`，`data-theme-id` 对。
- [ ] 测试（route）：删题材后起名员桩建过的新词线被补上题材（或 `fillNewWords` 被调到一次）。
- [ ] 改，跑过，提交 `feat(new-words): the review says a word's theme was made, or which two to delete for it`。

### Task 5: JEPA 端到端验收、说明、check、设计稿

**Files:** 新 `frontend/test/new-word-theme-e2e.test.mjs`；`frontend/README.md`、`frontend/package.json`；设计稿

- [ ] 端到端：用 `test/fixtures/new-words/` 的 12-16 样本跑 `replayNewWords` 得到记录 → 真的 `createThemesService` 名单（15 个题材的桩）+ 真的线服务 + 起名员桩照 `decisionsOf` 把 JEPA 判成新线 → `closeDay(12-16)`：建出 `line-<id>`，核心千里科技、思特奇、天奇股份，都是"领涨"，说明有出处和"没核实"。再来一份 16 个题材的名单：记"放不下"，复盘栏的 view 和行情栏那一行都写着；删掉一个 agent 题材、`fillNewWords()`：补建成功。
- [ ] 本机另跑一次（不进测试、只读）：用 `~/.lunhui/fixtures/kpl-replay-2026-12-17/` 和 `role-days.json` 走同一条路，结果写进汇报。
- [ ] README 写第三段；`check` 加 `new-word-theme.mjs`；设计稿第六节、"不做"、"眼下的名单"注明"12-18 按现状调整"。
- [ ] 跑五项全套检查。提交 `docs(new-words): stage 3 in the README; the design notes what changed`。
