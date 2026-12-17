# 让题材线流程自己转起来：第三节和第四节 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每一步先写会失败的测试、跑 `cd frontend && npm test` 看它失败，再改代码让它过。

**Goal:** agent 管的题材跟着行情走得对（只换先后也重排、特意放的股票不挤掉、交过来的题材真能跟上），模型某一轮没成时系统自己再试、并在页面上说出来。

**Architecture:** 全部接在已上线的模块上，不加新文件以外的新服务：名单怎么跟着线走仍是 `line-themes.mjs` 的纯函数 `planThemeSync`，它多收几样由 `line-service.mjs` 算好的输入（当天已因先后重排过的题材、每只股票最近一次涨停的日子、agent 题材关键词认到的当天涨停）；再试和启动补问都在 `line-service.mjs` 里，计时器可注入；每一轮模型成没成由 `line-model.mjs` 记进数据目录一份只追加的流水，服务端把当天的数交给页面，页面只加字。

**Tech Stack:** Node ≥ 22.18 ES modules，`node:test` + `node:assert/strict`，原生浏览器 JS。目录 `frontend/`。

**Spec:** `docs/superpowers/specs/2026-12-17-pipeline-runs-itself-design.md` 第三节、第四节（第一、二节已在 22、23 号 PR 上线；第五节不在这里）。相关的旧稿：`2026-12-13-lines-and-forecast-pipeline-design.md`（"题材名单怎么跟着线走""模型什么时候跑"）、`2026-12-15-who-leads-answer-design.md`（"哪只涨停算这条线的：标签表和题材关键词都认"）。

## Global Constraints

- 测试只用 `cd frontend && npm test`；提交前 `npm --prefix frontend run check`、`npm --prefix frontend test`、`npm --prefix apps/research-worker test` 全过。新的 `.mjs` 加进 `package.json` 的 `check`。
- 测试不碰真实网络、不调真实模型。
- 不改 `apps/research-worker/lib/` 下的共享运行时；不提高模型每天的上限（起名 8 轮、盘中 3 轮、答案 12 次）；不加新的行情源请求；不改 16 个题材、128 个日线序列的上限。
- 页面只在现有的那一行和复盘栏现有的地方加字，不加版块。
- 不写 `~/.lunhui/` 下任何文件，不动常驻服务（4174）。演练在隔离副本上（4179）。
- 身份仍只是提议；规则标的叫"领涨"，"龙头"只留给所有者。

## 发现的一处旧毛病（第三节要靠它）

`line-groups.mjs` 的 `lineCounts` 把逐日记录里每只涨停股的原因当成标签数组来逐个读，可线上存的是同花顺给的整串（`"人形机器人+机器人关节模组"`）。整串被一个字一个字地读，没有一个字是标签，所以：

- agent 题材"连续 5 个交易日没有涨停就撤"会把只是今天还没涨停的题材当成 5 天没涨停撤掉（现在还没撞上，因为唯一一个 agent 题材的线没有标签）；
- 给起名模型的"最近几天每条线涨停几家"一直是空的。

Task 1 先修它。

## Review Focus

1. **重排一天只一次**：同一天盘中每 3 分钟一次检查，只因先后不对的重排只记一条；成员真变了的照常换。Task 3。
2. **特意放的不挤掉**：名单满 24 只要去人时，先去掉最久没涨停的默认成员（说明是"领涨""同题材观察"的），说明是别的（所有者或会话写的）最后才去。Task 2。
3. **交过来的题材真能跟上**：线还没有标签时，用题材自己的关键词认当天的涨停和"5 天没涨停"，和行情栏、答案用的同一个认法。Task 4。
4. **再试不失控**：收盘那一轮没成，30 分钟后再试，一天最多再试 2 次；盘中不为答案调模型；每天上限不变。Task 7。
5. **那半句话**：当天有没成的、而且最近一轮也没成，才写"模型今天 N 轮没成：原因"。Task 9。

---

## File Structure

| 文件 | 做什么 |
|---|---|
| `line-groups.mjs`（改） | `lineCounts` 认整串原因 |
| `line-themes.mjs`（改） | agent 题材：只换先后也重排（一天一次）、满了先去掉最久没涨停的默认成员、关键词认到的当天涨停并进这条线 |
| `line-service.mjs`（改） | 算给 `planThemeSync` 的新输入；盘中起名没成不算交过；收盘那一轮没成 30 分钟后再试；启动时补问 |
| `line-model.mjs`（改） | 每一轮成没成记进 `line-model-runs.jsonl`；`roundsOf(day)`；忙着时带 `busy`；起名员回答这一轮怎样了 |
| `line-answerer.mjs`（不改） | `answer()` 本来就能对同一天重复调，有答案的线跳过 |
| `server.mjs`（改） | `/api/review` 和 `/api/review/:date` 带上当天模型的轮数；启动时先起步再补问 |
| `market-page.js`（改） | 行情栏顶上那一行加半句 |
| `review-page.js`（改） | "agent 改了什么"下面先写当天模型跑了几轮、成了几轮 |
| `scripts/hand-themes-to-agent.mjs`（新） | 一次性脚本：把 12-17 手工加的三个题材交给 agent，可重复跑 |
| `README.md`（改） | 相应说明 |

---

### Task 1: `lineCounts` 认整串原因

**Files:** `frontend/line-groups.mjs`；测试 `frontend/test/line-groups.test.mjs`、`frontend/test/line-service.test.mjs`

- [ ] 写失败的测试（line-groups）：`lineCounts({ sz000001: { r: "DeepSeek概念+智算云服务" } }, state)`，两个标签都归国产算力那条线，算 1 家；数组形式（旧测试的样子）照算。
- [ ] 写失败的测试（line-service）：agent 题材的线有标签，逐日记录用整串原因，昨天这条线有涨停、今天这一眼还没有，题材不撤。
- [ ] 改：`entry.r` 是字符串时用 `reasonTags` 拆，是数组照用。

### Task 2: 特意放的不挤掉（第三节第 2 处）

**Files:** `frontend/line-themes.mjs`；测试 `frontend/test/line-themes.test.mjs`、`frontend/test/line-service.test.mjs`

- [ ] 写失败的测试（line-themes）：agent 题材 24 只满了，今天来了 3 只新涨停；要去 3 只。名单里有说明是所有者写的（不是"领涨""同题材观察"）的，它们留下；先去掉 `lastUp` 最早（或从没涨停过）的默认成员；同一天的，排在后面的先去。
- [ ] 写失败的测试：特意放的比默认成员多到非去不可时，最后才去它们，也是先去最久没涨停的。
- [ ] 写失败的测试（line-service）：`lastUp` 从逐日记录里读（每只最近一次在涨停池里的交易日），今天这一眼里涨停的算今天。
- [ ] 改：`planThemeSync` 多收 `lastUp(symbol) → 日期|null`；agent 题材排好"今天的涨停（领涨在前）+ 原有没涨停的"之后，超过 4+20 只时按上面的先后去人，剩下的保持原来的顺序再分核心和跟着走的。

### Task 3: 只换了先后也要重排，一天一次（第三节第 1 处）

**Files:** `frontend/line-themes.mjs`、`frontend/line-service.mjs`；测试同上

- [ ] 写失败的测试（line-themes）：成员没变、但今天身位最高的不在核心第一位：出一条 `members`，原因写"今天这条线身位最高的 X 不在第一位"；`reordered` 里已有这个题材时不出。替换旧测试"another order is left as it is"（它测的是要改掉的旧规矩）。
- [ ] 写失败的测试（line-service）：同一天两次检查，领涨换了两次人，只记一条只调先后的改动；第二天又可以重排一次；成员真变了不受这一次的限制。
- [ ] 改：`planThemeSync` 多收 `reordered: Set<themeId>`；`line-service` 从账本里找当天（按记录的 `day`）前后成员一样的 `members` 改动。

### Task 4: 交过来的题材跟得上（第三节第 3 处的代码支持）

**Files:** `frontend/line-themes.mjs`、`frontend/line-service.mjs`；测试同上

- [ ] 写失败的测试（line-service）：一个所有者交给 agent 的题材（线没有标签，题材带 `reasonWords`），今天涨停原因里带这些词的满 5 家：题材跟着换成员，原来那些说明不是默认的股票都留着；连续 5 个交易日一家带这些词的都没有：撤掉。
- [ ] 写失败的测试：所有者的题材不用关键词（只按标签追加，和现在一样）。
- [ ] 改：`line-service` 给每个 agent 题材算出当天原因里带它关键词的涨停（和 `line-days.mjs` 的 `belongsTo` 一样：词出现在整串原因里就算），交给 `planThemeSync`，和线按标签分到的合在一起；`quiet(lineId, words)` 也认这些词。

### Task 5: 模型每一轮成没成留一笔（第四节"说出来"的底子）

**Files:** `frontend/line-model.mjs`；测试 `frontend/test/line-model.test.mjs`

- [ ] 写失败的测试：每次真跑模型（起名、答案，含立刻再试的那一次）在数据目录 `line-model-runs.jsonl` 追加一行 `{ v, at, day, kind, run, ok, code }`；`day` 取证据里的 `date`。没开始的（关着、上限、忙）不记。
- [ ] 写失败的测试：`roundsOf(day)` 回 `{ day, today, tried, ok, failed, naming: { tried, ok }, answers: { tried, ok }, reasons, lastOk }`；原因是大白话（步数用完了、超时了…），新的在前、不重复。流水坏了几行照读其余的。
- [ ] 写失败的测试：上一轮还在跑时，`ready` 和 `request` 的回答带 `busy: true`。
- [ ] 改。

### Task 6: 起名员说这一轮怎样了；盘中没成的候选线不算交过（第四节第 2 处）

**Files:** `frontend/line-model.mjs`（`createNamer`）、`frontend/line-service.mjs`；测试 `frontend/test/line-model.test.mjs`、`frontend/test/line-service.test.mjs`

- [ ] 写失败的测试（namer）：`name()` 回 `{ status: "done"|"failed"|"skipped"|"busy"|"none" }`。
- [ ] 写失败的测试（line-service）：盘中起名回 `failed`（或 `busy`）后，下一次检查这条候选线还够门槛，再交一次；回 `done` 或 `skipped`（关着、上限）的不再交。
- [ ] 改。

### Task 7: 收盘那一轮没成，30 分钟后再试，一天最多 2 次（第四节第 1 处）

**Files:** `frontend/line-service.mjs`；测试 `frontend/test/line-service.test.mjs`

- [ ] 写失败的测试：收盘那一轮答案有一条线 `failed`（模型跑过、带 `run`）：30 分钟后对同一天再问（`answer()` 自己跳过已有答案的线）；再没成，再过 30 分钟再问；第 3 次不再排，日志写明。
- [ ] 写失败的测试：收盘起名 `failed`：30 分钟后用收盘那份涨停池重新分组，把还没认的候选线（≥3 家）再交一次，起名完了再问答案；起名成了以后不再为起名再试。
- [ ] 写失败的测试："等日线本"的照旧每 10 分钟最多 6 次，不占这 2 次；答案全成、只是被上限挡住（`skipped`）的不再试；再试落在盘中的整轮不做。
- [ ] 写失败的测试：同一天的答案一轮一轮排着来，不会两轮同时问。
- [ ] 改：`closeDay` 记下当天收盘那份池子；答案每一轮都经同一条队列；有没成的排一个 30 分钟的计时器（同一天只排一个），用完 2 次不再排。

### Task 8: 启动时补问（第四节第 4 处）

**Files:** `frontend/line-service.mjs`、`frontend/server.mjs`；测试 `frontend/test/line-service.test.mjs`、`frontend/test/lines-route.test.mjs`

- [ ] 写失败的测试（line-service）：`catchUp()` 不在盘中时，对最近一个已收盘交易日问一轮答案（周末问上周五；收盘后问当天；开盘前问上一个交易日）；盘中什么都不做；没有答案员什么都不做。
- [ ] 写失败的测试（server）：`bootLines` 时先 `bootstrap()` 再 `catchUp()`。
- [ ] 改。

### Task 9: 说出来（第四节第 3 处）

**Files:** `frontend/server.mjs`、`frontend/market-page.js`、`frontend/review-page.js`；测试 `frontend/test/daily-review-route.test.mjs`、`frontend/test/market-page.test.mjs`、`frontend/test/review-page.test.mjs`

- [ ] 写失败的测试（server）：`GET /api/review` 带 `model: { enabled, rounds: { 日期: roundsOf(日期) } }`，日期是那一行可能显示的两天（盘中那一眼的、最近一份复盘的）；`GET /api/review/:date` 的 `model` 带 `rounds`。读不出来时 `model` 是 null，复盘照答。
- [ ] 写失败的测试（行情栏）：显示那天有没成的、而且最近一轮也没成：那一行后面加"；模型今天 3 轮没成：步数用完了"（不是今天的写"当天"）；最近一轮成了、或者没有没成的，不加。
- [ ] 写失败的测试（复盘栏）："agent 改了什么"标题下面先写"模型今天跑了 5 轮，成了 3 轮：起名 2 轮成了 0 轮，答案 3 次成了 3 次。没成的原因：步数用完了。"；关着照旧写关着；那天没有流水且不是今天的不写。
- [ ] 改。

### Task 10: 交接脚本（第三节第 3 处）

**Files:** `frontend/scripts/hand-themes-to-agent.mjs`（新）；测试 `frontend/test/hand-themes-to-agent.test.mjs`（新）

- [ ] 写失败的测试：对一个测试里起的工作台（临时目录、名单里有 `auto-20261217-01/02/03`）跑 `handOver({ base })`：三条 `theme.link`，`by: "owner"`，各带原因，记成交给 agent；再跑一次 `applied` 是 0、不报错；名单里少一个题材时如实说没交上哪个。
- [ ] 改：脚本必须给 `--base`（没有默认地址，免得误打到常驻服务）；`--dry` 只打印要发的内容。

### Task 11: README、check 列表

- [ ] `frontend/README.md`：名单怎么跟着线走（4+20、只换先后一天一次、不挤掉、交过来的题材用关键词）；模型没成怎么再试、页面上哪里写；`line-model-runs.jsonl`；启动补问；会话找到新主线走入口、只有够不上主线门槛的才建题材再交给 agent；交接脚本用法。
- [ ] `package.json` 的 `check` 加新脚本。

### Task 12: 演练（不对线上跑）

- [ ] 隔离副本：拷 `~/.lunhui/workbench/*.json*`、`~/.lunhui/workbench-cache/*.json` 到临时目录，起 4179（`bootLines: true`、`LUNHUI_LINES_MODEL=off`、行情板和日线打桩），跑交接脚本两次，看 `/api/lines` 和复盘栏的改动；只停自己起的进程。
- [ ] 离线演练（不起服务、不联网、不调真实模型）：拿副本的账本、名单和 12-17 的逐日记录，交接之后跑一次检查，看三个题材和"物理AI·机器人"各自怎么变；用假的模型（全部"步数用完了"）跑一遍收盘那一轮，看再试的次数、间隔和那半句话。
- [ ] 结果写进 PR 正文。
