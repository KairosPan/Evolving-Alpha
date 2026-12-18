# 同一个方向的标签写法分散（规则少合、模型多看）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个任务先写会失败的测试、`cd frontend && npm test` 看它失败，再改代码让它过，一个任务一次提交。

**Goal:** 没归线的同花顺标签里，前 4 个字（全是汉字）相同的由规则在挑候选时合成一组（不连锁、不写账本、不碰数家数的地方）；和已有线标签前 4 个字相同的没归线标签作为 `nearLine` 候选，收盘 1 家就交；交给模型的普通候选多带相近标签（`neighbors`），每轮多带一份其余没归线的标签（`others`），模型可以把它们写进 `tags`；候选组加上相近标签够门槛、自己至少 2 家就提前交。第二段（相近、其余、提前交）有开关。

**Architecture:** `line-groups.mjs` 的 `groupByLines` 在按账本分好组之后，对没归线的候选组按前 4 个字分桶：两个以上标签的桶合成一组（`key: "fam:<前4字>"`、`tags`），对得上已有线标签的桶带 `nearLine`。新的纯函数文件 `line-neighbors.mjs` 算当天没归线的标签、相近标签、其余标签，并按"自己够门槛 / 并集够门槛且自己至少 2 家"挑一轮的候选（相近标签被别人用过的同一轮不再单独交，自己够门槛的除外）。`line-naming.mjs` 的证据带 `tags`、`nearLine`、`neighbors`、`others`，`validateNaming` 放宽普通候选能写的标签。`line-service.mjs` 的盘中、收盘、收盘重试三处挑候选都走 `line-neighbors.mjs`；`handed` 按候选的每个标签记。页面（复盘栏、行情栏那一行的文字）在组名后面用小字列合进来的标签。

**Tech Stack:** Node ≥ 22.18 ES modules，`node:test`，原生浏览器 JS，目录 `frontend/`，不引 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-18-tag-families-design.md` 全文（第一到第四节、验收、分段、"我定的"）。

## 和设计稿不一样、或稿子留给计划定的地方

1. **新字段的名字和位置**：候选组 `tags`（只在合成的组上有，第一个是组名那个标签，其余按家数多、再按文字排）、`nearLine: [{ lineId, name }]`（只在对得上已有线时有）、`neighbors: [{ tag, members }]`（第二段，挑候选时挂在组上）、`reach`（组和相近标签的并集家数，第二段）。证据里普通候选多 `tags`（合成的组）、`nearLine`（只列证据 `lines` 里有的线）、`neighbors`（成员和候选成员同样格式）；证据顶上多 `others: [{ tag, count, names }]`（第二段，一轮一份）。
2. **合成的组的 `key` 是 `fam:<前4字>`**，单个标签的组照旧 `tag:<标签>`。`handed`（盘中、收盘交过的）按组的 `key` 加组里每个标签的 `tag:<标签>` 记：同一个标签先单独交过、后来合成了组，不会再交一次；"连续两次检查都够"仍按组的 `key` 比（单个变成合成的那次要多等一次检查）。
3. **相近标签不含这一轮其他候选自己的标签**：一个标签已经是这一轮的候选，模型通过那条候选回答它（两条候选可以接到同一条线），不在别人的相近标签里重复出现，免得"一个标签一轮只能有一个说法"被撞上。挑候选时（算并集够不够）用的是全部相近标签，挑完再去掉别的候选的标签。
4. **相近标签的股票上限**：按家数多的标签先放，放到一共 20 只为止，最后一个标签的股票截到剩下的名额，名额用完的标签不放；最多 8 个标签。
5. **`nearLine` 的证据**：只列证据 `lines` 里有的线（`lines` 有 30 条的上限），提示词说明"`nearLine` 是开头 4 个字和这条候选一样的已有线，是不是同一个题材你判"。
6. **模型归进来的相近标签、其余标签**：`tag.bind` 照旧带这条候选的理由和依据；依据里没有候选编号的补上候选编号（"是哪个候选"）；"哪一轮"是记录本来就有的 `run`。
7. **开关**：环境变量 `LUNHUI_LINES_NEIGHBORS`，不写、空、`on` 是开着，`off` 关掉（关掉就不挂 `neighbors`、不带 `others`、不提前交，证据和校验回到第一段的样子）；别的值按关着算并在启动日志说。`createLineService({ wide })` 默认开着，server 从环境变量读。
8. **页面**：行情栏没有单独画线和候选的地方，它显示的是复盘那一行（服务端写的文字），所以"小字"落在两处：复盘栏线的标题后面 `<small class="rv-also">· 海南自贸区</small>`；复盘文字（行情栏展开那一行）里写成"海南自贸港 · 海南自贸区"。复盘记录的线多存 `tags`（只在合成的组上）。
9. **回放用的账本**：40 天回放和两个案例都按"当天 09:00（北京）以前的账本记录"折叠出当天的账本（12-18 的海南要在 13:03 模型归"海南自贸港"之前看），不是现在的账本。

10. **（回放后改）其余标签最多 150 个，不是 60 个**：40 天里每天除去候选和相近标签还剩 80 到 320 个没归线的标签，大多 1 家；60 个时 1 家的按文字顺序截，12-17 的"智能音箱""消费电子"正好被截掉，验收第 2 条过不了。150 个时 12-17（117 个）全在；仍有 10 天会截。家数一样的先放领涨板数高的，再按文字。证据因此平均多约 6900 字、最长一轮约 1.85 万字（2.6 万字节），在 256 KiB 的输入上限之内。
11. **（回放后改）一轮给模型看的 8 个里，提前交的排在自己够门槛的后面**：稿子写"按并集家数排序截断"。回放里提前交的（例如"AI"自己 2 家、连相近 21 家）会把自己够门槛的挤出前 8 个（40 天里 28 个）；提前交的排后面以后，还剩 18 个，是自己够门槛的之间按并集家数重新排的结果（按稿子）。`pickRound` 给提前交的候选标 `early: true`，`line-model.mjs` 的排序先看它。现在的代码里，排在 8 个以外的候选也记成"交过了"，当天不再交（不是稿子说的"下一轮再交"）；这次没改。
12. **当天盘后新词交的词不进相近标签和其余标签**：不然模型可能在常规候选里归它、又给新词候选一个答案，"一个标签一轮只能有一个说法"会让整份答案作废。

## Global Constraints

- 测试只用 `cd frontend && npm test`；不联网、不调真实模型。全做完跑 `npm --prefix frontend run check` 和 `npm --prefix frontend test`。新 `.mjs` 加进 `frontend/package.json` 的 `check`。
- 不改门槛（5 家 / 3 家 + 3 连板 / 收盘 3 家）、不改每天轮数、每轮 8 个候选。
- `belongsTo`、`line-stages.mjs`、`market-board-service.mjs`、`line-score.mjs`、`lineCounts` 一行不动；规则合并不写账本、不进名单。
- 所有者撤回过的标签（账本 `fixed`）不进桶、不进 `nearLine`、不进相近标签和其余标签。
- 新词那条路（`newWord` 候选）的证据和校验不变。
- 回放脚本只读 `~/.lunhui/`，不写、不碰 4174 上的服务。

## Review Focus

1. **规则合并漏进数家数的地方** → Task 1 测试：`lineCounts` 和非候选组和以前一样；回放核对阶段、`lineCounts` 前后一致。
2. **连锁合并** → Task 1 测试：A/B 同桶、C 只和 B 开头 2 字一样时不进桶。
3. **模型证据过长** → Task 3 上限测试、回放报每轮多出的字数和最长一轮。
4. **相近标签吞掉自己够门槛的标签** → Task 3 测试。
5. **开关关掉后行为和现在一样** → Task 5 测试。

---

## File Structure

| 文件 | 做什么 |
|---|---|
| `line-groups.mjs`（改） | `familyHead`、`groupByLines` 的前 4 字分桶和 `nearLine`（可用 `{ families: false }` 关掉，回放对比用） |
| `line-neighbors.mjs`（新） | `STOP_HEADS`、`unboundTagsOf`、`isNeighbor`、`neighborsOf`、`othersOf`、`pickRound` |
| `line-naming.mjs`（改） | 证据的 `tags`/`nearLine`/`neighbors`/`others`；`validateNaming` 放宽；`decisionsOf` 补候选编号；`NAMING_HINT` |
| `line-model.mjs`（改） | `name({ ..., others })` 交给证据；按 `reach` 排 |
| `line-service.mjs`（改） | 三处挑候选走 `pickRound`；`handed` 按标签；`wide` 开关；`wordsFor` 按组的全部标签去重 |
| `server.mjs`（改） | 读 `LUNHUI_LINES_NEIGHBORS` |
| `daily-review-service.mjs`、`review-page.js`（改） | 合进来的标签的小字 |
| `scripts/replay-tag-families.mjs`（新） | 40 天回放和两个案例 |
| `README.md`、`package.json`（改） | 说明、check |

---

### Task 1: 规则：前 4 个字相同的没归线标签合成一组

**Files:** `frontend/line-groups.mjs`；测试 `frontend/test/line-groups.test.mjs`

**Produces:** `familyHead(tag) → string|null`（`tagKey` 后不少于 4 个字、前 4 个字都是汉字时返回前 4 个字）；`groupByLines(stocks, reasonsOf, state, { families = true } = {})`。

- [ ] 测试（海南）：自贸港 5 家、自贸区 2 家、海南国资 1 家 → 一组 `key: "fam:海南自贸"`、`name/tag` 海南自贸港、`tags` [海南自贸港, 海南自贸区]、7 家；海南国资单独一组。
- [ ] 测试：不连锁（"海南自贸港""海南自贸区""海南国资"里只有前两个同桶）；"AI眼镜""5G应用"这类不进桶；`fixed` 的标签不进桶；泛标签照旧不出现；一只股票在组里只算一次；`{ families: false }` 和以前一样。
- [ ] 测试（`nearLine`）：账本里"海南自贸港"归在 l9，今天冒出"海南自贸区" → 它是候选，`nearLine` [{ lineId: l9, name }]，线那组的家数不变；`fixed` 的不带。
- [ ] 测试：`lineCounts` 不变。
- [ ] 改，跑过，提交 `feat(lines): unbound tags whose first four Han characters agree go to the namer as one group`。

### Task 2: 收盘交 `nearLine`、`handed` 按标签、新词去重按组的全部标签

**Files:** `frontend/line-service.mjs`；测试 `frontend/test/line-service.test.mjs`

- [ ] 测试：收盘时 `nearLine` 候选 1 家也交；合成的组 7 家交一次，组里的标签都算交过（重试时不重复）；一个标签盘中单独交过，后来合成的组不再交。
- [ ] 改，跑过，提交 `feat(lines): a tag that reads like a line's is handed at the close with one stock`。

### Task 3: 相近标签、其余标签、一轮的候选怎么挑（纯函数）

**Files:** 新 `frontend/line-neighbors.mjs`；测试新 `frontend/test/line-neighbors.test.mjs`

**Produces:**
- `STOP_HEADS`（冻结的数组：汽车、智能、电子、数据、商业、精密、高速、先进、中国、海外、三季、回购、股份、定增、拟收、控股、国企、重组、分红）、`MAX_NEIGHBORS = 8`、`MAX_NEIGHBOR_STOCKS = 20`、`MAX_OTHERS = 60`、`OTHER_NAMES = 3`。
- `unboundTagsOf(stocks, reasonsOf, state) → Map<key, { tag, members }>`：没归线、不是泛标签、不是 `fixed` 的。
- `isNeighbor(a, b)`：开头 2 个字相同（都是汉字、不在 `STOP_HEADS`），或一方包含另一方（短的至少 2 个字）。
- `neighborsOf(group, unbound, exclude = new Set()) → [{ tag, members }]`。
- `othersOf(unbound, used) → [{ tag, count, names }]`。
- `pickRound({ groups, unbound, enough, wide }) → groups`：`enough(group)` 是这一轮的门槛（盘中 `meetsNamingBar`，收盘 3 家或带 `nearLine` 1 家）；`wide` 时挂 `neighbors`、`reach`，并集够门槛且自己至少 2 家的也挑；按 `reach` 多的先挑；被挑中的候选的相近标签同一轮不再单独挑（自己够门槛的照挑）；挑完每个候选的 `neighbors` 去掉别的被挑候选的标签。
- [ ] 测试：海南国资是"海南自贸港·海南自贸区"组的相近标签（开头"海南"）；"汽车贸易"和"汽车线束"不相近；"数据中心"和"数据"相近（包含）；上限 8 个标签、20 只股票；`others` 排除候选和相近标签、按家数排、最多 60 个、名字最多 3 个。
- [ ] 测试（提前交）：收盘时 A 2 家 + 相近 B 1 家 → 交 A，B 不单独交；A 1 家 + 相近 2 家 → 不交；B 自己 3 家 → A、B 都交；盘中：并集 5 家、自己 2 家 → 够。
- [ ] 测试：`wide: false` 时和只按自己够不够一样，不挂 `neighbors`。
- [ ] 改，跑过，提交 `feat(lines): neighbours and the day's other tags, and which candidates a round hands`。

### Task 4: 证据、校验、提示词

**Files:** `frontend/line-naming.mjs`、`frontend/line-model.mjs`；测试 `frontend/test/line-naming.test.mjs`、`frontend/test/line-model.test.mjs`

- [ ] 测试：证据里合成的组带 `tags`、`nearLine`（只列在 `lines` 里的）、`neighbors`；顶上带 `others`（没给就没有这一项）；新词候选不带这些。
- [ ] 测试（海南案例，小 fixture）：桩答案把三个标签写进 c1 的 `tags` 能过，`decisionsOf` 写出三条 `tag.bind`，依据带 `c1`。
- [ ] 测试（端侧AI案例，小 fixture）：桩答案把"智能音箱""消费电子"写进 `tags` 能过；不在 `others` 里的标签照旧被拒；新词候选照旧只能写新词。
- [ ] 测试：`NAMING_HINT` 写了 `neighbors`、`others`、`nearLine` 和"只是字面相像的不写"。
- [ ] 测试（line-model）：`name({ others })` 的证据里有 `others`；普通候选按 `reach` 排。
- [ ] 改，跑过，提交 `feat(lines): the namer sees the neighbours and the day's other tags and may bind them`。

### Task 5: 服务接上第二段和开关

**Files:** `frontend/line-service.mjs`、`frontend/server.mjs`；测试 `frontend/test/line-service.test.mjs`

- [ ] 测试：收盘时 A 2 家 + 相近 1 家 → 起名员桩拿到 A，带 `neighbors`，输入带 `others`；`wide: false` → 不交 A、没有 `others`；盘中提前交也要连续两次。
- [ ] 改，跑过，提交 `feat(lines): the close and the session hand candidates with their neighbours (LUNHUI_LINES_NEIGHBORS)`。

### Task 6: 页面小字

**Files:** `frontend/daily-review-service.mjs`、`frontend/review-page.js`；测试 `daily-review.test.mjs`、`review-page.test.mjs`

- [ ] 测试：复盘记录的线带 `tags`；文字写"海南自贸港 · 海南自贸区"；复盘栏标题后有 `rv-also` 小字；没有合并的线不出。
- [ ] 改，跑过，提交 `feat(review): a group of tags shows the tags gathered into it`。

### Task 7: 回放、说明、check

**Files:** 新 `frontend/scripts/replay-tag-families.mjs`、测试 `frontend/test/replay-tag-families.test.mjs`；`frontend/README.md`、`frontend/package.json`

- [ ] 脚本：读 `--days role-days.json --ledger lines.jsonl`（只读），每天按 09:00 以前的账本：规则合并多认出的组（合并后够收盘 3 家或盘中门槛、组里没有一个标签自己够的）和标签；每天收盘那一轮证据开关开、关的字数差和最长一轮；提前交多交的候选数；`lineCounts`、`lineStages`、非候选组在 `families` 开关两边一样；两个案例（12-18 海南、12-17 端侧AI）用桩答案过校验、数 `tag.bind`。
- [ ] 测试：用小 fixture 跑脚本的纯函数部分。
- [ ] README 写一段；`check` 加两个新文件。跑 `check` 和 `npm test`。提交 `docs(lines): tag families in the README; replay script`。
