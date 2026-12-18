# 题材线分四档 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 每个任务先写会失败的测试、`cd frontend && npm test` 看它失败，再改代码让它过，一个任务一次提交。

**Goal:** 每条线每天按逐日记录和当天涨停池算出一个档（主线／支线／确认／启动，主线上可加"主升"；启动次日没确认的写"只留活口""启动没接上"），盘中跟着变、不调模型、不记账本；题材只在线到了主线档（主线和支线）才自动建；行情栏顶上那一行、复盘文字、复盘栏那一节照档说，第一天涨停多的不再叫主线；旧门槛留着，改名"够起名的门槛"，只管交模型起名和已有题材跟着行情动。

**Architecture:** 新的纯函数文件 `frontend/line-stages.mjs`：数字集中在 `STAGE_RULES`；`lineBelongsOf(state, themes)` 给每条没并掉的线一个"哪只涨停算它的"（标签、按词归，agent 管的题材再加题材自己的关键词，和分组、`planThemeSync` 的 `withWords` 一样）；`dayOfPool(pool, tags)` 把当天涨停池变成和逐日记录一样的一格；`lineStages({ records, lines })` 按日子从早到晚算每条线每天的四个事实和档（板数用 27 号 PR 的 `runsOf`，一轮的起点用 `line-days.mjs` 的 `roundStart`），同一天只有一条主线；`stageLabel`、`stageSentence`、`stageHeadline`、`stageRuleWords` 是页面和复盘用的字。`line-service.mjs` 的 `lookNow` 用逐日记录（看的那天之前的）加当天涨停池算档，交给 `planThemeSync`（新参数 `stageOf`），并把档挂到返回的每条线上；`daily-review-service.mjs` 照档写标题和复盘；`review-page.js` 只改现有的字（每条线头上那一格和"领涨"那一行）。重放脚本 `frontend/scripts/replay-line-stages.mjs` 只读文件。

**Tech Stack:** Node ≥ 22.18 ES modules，`node:test`，原生浏览器 JS，目录 `frontend/`，不引 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-18-line-stages-design.md`（建在 27、28 号 PR 之上：`runsOf` 在 27 号里）。

## 先定下的细处（设计稿没说、按最保守的做，回报里列出）

1. **"归法不变"照分组走**：标签（泛标签除外）和按词归，agent 管的题材再加它自己的关键词（`reasonWords`，整串原因里包含就算）。线的名字不当词用（`liveLinesOf` 用名字，分组不用；"地产"会把"房地产开发"都算进来）。所有者的题材的关键词不算（分组和 `planThemeSync` 也不算）。所以没有标签、也不是 agent 题材的线算不出档。
2. **当天那一格永远从这次看的涨停池来**（盘中和收盘那一次都是），历史用逐日记录里看的那天之前的日子：分组和档用的是同一份涨停，"涨停 N 家"和列出的股票对得上。收盘复盘用的就是收盘那份池子，即"收盘后以收盘那份为准"。
3. **晋级**：前一个交易日这条线涨停的股票，今天在涨停池里（不管今天的原因还归不归这条线）。前一个交易日没进逐日记录（或没原因），晋级算不出（`null`），不算确认，也不写活口、没接上。
4. **启动第 N 天**：按交易日历数，启动那天是第 1 天。**确认要"已经启动过"**：启动那天在今天之前；启动当天只算启动档。
5. **启动档照字面**：当天满 5 家、又不够上面两档；启动在今天之前的（例如第 5 天又满 5 家、只晋级 1 只）也是启动档，字写"启动第 N 天"。
6. **确认的字**：第 2 天"启动第 2 天，在确认"；之后这一轮还没出过 3 板以上的写"启动第 N 天，还没走出 3 板"（设计稿的字）；这一轮出过 3 板以上的（主线退下来的）写"启动第 N 天，在确认"，不写"还没走出 3 板"（那句话对它不真）。
7. **只留活口、启动没接上**：只在启动次日、又不到确认和主线档时写；它们不是一档，但列进复盘文字和复盘栏（设计稿说"写"），不进标题。
8. **主线分不出时**：先比龙头板数、再比涨停家数、再看昨天是不是主线、再比启动早晚（没启动过的排后），最后按线的编号，只为了每次都一样。
9. **候选线不定档**：它还不是线，不参加排主线；复盘里照旧写"候选，等模型认"。复盘存下以后模型才认的候选，档不补算（存下的那份不改，和现在一样）。
10. **"龙头"这个字**：设计稿和所有者定的口径里用"龙头"，档的字里写"龙头"；名单里规则写的成员身份仍是"领涨"（12-15 定的，不动）。
11. **复盘栏那一节的标题**从"主线"改成"题材线"（这一节现在列的不只是主线）。
12. **复盘里的线**：有档的线（主线、支线、在确认、启动，再加只留活口、启动没接上）和够起名门槛的候选线；按行业兜底时照旧列够门槛的行业（不定档）。顺序：主线、支线、在确认、启动、活口和没接上、候选。
13. **存下的旧复盘**（没有 `stage` 的）照旧显示。

## 做的时候和计划不一样的地方

1. **Task 3、4、5 一次提交**：`planThemeSync` 改成只在主线档建题材以后，线的服务不交档就一个题材都不建，复盘的测试也跟着变，三步分开提交中间会有一步测试不全过。
2. **代码注释里不引 P0193**：记忆栏的规矩是"卡片的出处不能已经在 app 里"，两张卡片（ec-017、ec-094）引的就是 P0193；代码一引，记忆栏的测试就失败。所以只在注释里写书上那句话，不写段号。
3. **存下的旧复盘**（12-18 以前的，线上没有 `stage`）被重新读时（模型后来认了它的候选），标题不加"没有主线"，复盘文字的那一段写"当天的线："，不写分档的规矩：那天没有分过档。
4. **重放表里 12-18 那一格**来自原因本（`pool-reasons.json`，当天问到过的同花顺涨停池），逐日记录里还没有这一天。
5. **隔离副本**用 scratchpad 里的启动脚本、自己的数据副本在 4179 起，没用预览工具（它只读主目录的启动配置，不碰主目录）；涨停池由拷来的原因本和逐日记录造，对外请求全拦。

## Task 1：`line-stages.mjs`，四个事实和定档

**Files:** Create `frontend/line-stages.mjs`, `frontend/test/line-stages.test.mjs`; Modify `frontend/package.json`（`check` 加上新文件）。

- [ ] 写测试（先全失败，文件不存在）：
  - `STAGE_RULES` 冻结、数字是 5/3/3/2/5/2/2/5。
  - 涨停家数：标签、按词归、agent 题材关键词三种都算，泛标签不算，所有者题材的关键词不算；一只股票一条线只算一次。
  - 龙头和板数：用自己数的板（逐日记录里前一天也在的接上），同花顺写成 1 板的"断过"的照样数成 5 板；一样高的按首封早晚。
  - 晋级只数：前一个交易日这条线涨停的、今天在池子里的；前一天没记录是 `null`。
  - 这一轮从哪天启动：上一次连续 5 个交易日没涨停之后，第一次满 5 家的那天；5 天没涨停后重新算；这一轮没满过 5 家是 `null`。
  - 定档：主线档（龙头 3 板以上且 3 家以上）；只一条叫主线（先比板数再比家数），其余支线；分不出时昨天的主线留着，再分不出按启动早晚；主升（龙头 5 板以上且下面至少 2 只 2 板以上）只在主线上；确认（已经启动过、晋级至少 2 只）和第 N 天；启动次日晋级 1 只写只留活口、0 只写启动没接上；启动（当天满 5 家又不够上面）；都不够没有档；没进记录的日子没有档。
  - `dayOfPool`：池子变成一格，原因用"+"连起来，板数、首封、名字带上。
  - 字：`stageLabel`、`stageSentence`、`stageHeadline`、`stageRuleWords` 各一条。
- [ ] `npm test` 看到失败。
- [ ] 实现，`npm test` 全过，`npm --prefix frontend run check`。提交。

## Task 2：旧门槛改名"够起名的门槛"

**Files:** Modify `frontend/line-groups.mjs`（`LINE_RULES`→`NAMING_BAR`，`isMainGroup`→`meetsNamingBar`）、`frontend/line-themes.mjs`、`frontend/line-service.mjs`（`lastMain`、`mainCandidates` 改名，日志里"够主线"改"够起名的门槛"）、`frontend/line-days.mjs`（`isLive` 用 `NAMING_BAR` 的数，认法不变）、`frontend/scripts/replay-lines.mjs`（`main`→`nameable`，"算主线"→"够起名的门槛"）、`frontend/scripts/lines-naming-once.mjs`、`frontend/scripts/replay-forecast.mjs`（注释）；Tests `frontend/test/line-groups.test.mjs`、`frontend/test/replay-lines.test.mjs`。

- [ ] 先把测试改成新名字（`NAMING_BAR`、`meetsNamingBar`、`nameable`），看它失败。
- [ ] 改名，行为不动，`npm test` 全过。提交。

## Task 3：题材只在主线档才建

**Files:** Modify `frontend/line-themes.mjs`（`planThemeSync` 加 `stageOf(lineId)`，默认 `() => null`）；Test `frontend/test/line-themes.test.mjs`。

- [ ] 写测试：够旧门槛但档是启动的线不建题材；主线建、支线也建，`why` 写明是哪一档和龙头、家数；不给 `stageOf` 时一个都不建；已有题材的成员跟着动、所有者题材追加仍按旧门槛（不看档）。改原来"有主线就建"的几条测试，让它们传主线档。
- [ ] 看它失败，实现，全过。提交。

## Task 4：线的服务按档看

**Files:** Modify `frontend/line-service.mjs`（`lookNow`：用逐日记录里看的那天之前的日子加当天涨停池算档，交给 `planThemeSync`，返回的每条线带 `stage`、`nameable`；有档而分组里没有的线（只靠 agent 题材关键词的）补进来；有档的线成员和家数用档里那份、板数用自己数的；按行业兜底的照旧，`stage: null`）；Test `frontend/test/line-service.test.mjs`。

- [ ] 写测试：没有逐日记录时当天满 5 家、领涨首板的认过的线是"启动"、不建题材；逐日记录里前两天连着涨停、今天 3 板 3 家的是主线、建题材，`why` 写主线；两条都够主线档时一条主线一条支线，都建；盘中起名照旧按旧门槛（满 5 家首板的候选连着两次就交）；`look` 返回的线带 `stage`（档、龙头、板数、家数、晋级、第几天、头上那格的字）和 `nameable`，不再有 `main`。改原来断言 `main` 的测试。
- [ ] 看它失败，实现，全过。提交。

## Task 5：复盘的标题和文字照档说

**Files:** Modify `frontend/daily-review-service.mjs`（存下的线：有档的和够起名门槛的候选；标题 `stageHeadline` 加上名单动作的那半句；"有新主线等模型认"→"有新题材等模型认"等；复盘文字按档一条一条写，规则那句用 `stageRuleWords`；`REVIEW_RULES` 改成 `STAGE_RULES`）；Test `frontend/test/daily-review.test.mjs`。

- [ ] 写测试：标题"主线：量子科技（龙头电科网安 3 板，涨停 5 家）；加了 1 个题材：量子科技"；只有启动的"没有主线；启动：…"；候选"没有主线；有新题材等模型认：…"；文字里每条线写档、龙头几板、家数、晋级；没有线时写"当天没有主线，也没有在确认、启动的线"和涨停最多的那条；按行业的标题"按行业看：…"，不出现"主线"。改原来的断言。
- [ ] 看它失败，实现，全过。提交。

## Task 6：复盘栏那一节

**Files:** Modify `frontend/review-page.js`（标题"题材线"；有档的线头上那一格写 `stage.label`，"领涨"那一行写"龙头 X N 板"；没档的照旧；"没有够线的主线。"改"没有到档的线。"）、`frontend/workbench.css`（注释里的例子）；Test `frontend/test/review-page.test.mjs`。

- [ ] 写测试，看它失败，实现，全过。提交。

## Task 7：README

**Files:** Modify `frontend/README.md`（"什么算主线"换成四档；建题材只在主线档；候选线交模型用"够起名的门槛"；盘中起名"够主线的门槛"改字；会话建线那段"线成了主线"→"线到了主线档"；文件表里 `line-groups.mjs`、新文件 `line-stages.mjs`、重放脚本）。

- [ ] 改完 `grep -n 主线 frontend/README.md` 逐处核对。提交。

## Task 8：重放脚本

**Files:** Create `frontend/scripts/replay-line-stages.mjs`、`frontend/test/replay-line-stages.test.mjs`；Modify `frontend/package.json`（`check`）。

- [ ] 写测试：`replayStages({ records, state, themes, last })` 每天一行：主线（龙头、几板、几家）、支线、在确认、启动、只留活口或没接上，没归线而够起名门槛的标签；表头写明"按现在的归法回看"和没标签的线怎么处理。看它失败，实现，全过。
- [ ] 在 scratchpad 里拷一份线上数据（只读原件），`node scripts/replay-line-stages.mjs --days … --ledger … --themes … --today …` 跑最近 40 个交易日，输出存成文本，回答设计稿那三问。提交脚本。

## Task 9：隔离副本看字、全部检查、PR

- [ ] 拷数据到临时目录，起 4179 的隔离副本（`coreSectors`、`readDailyBars` 桩，`bootLines: true`，`LUNHUI_LINES_MODEL=off`，`LUNHUI_EVOLUTION_STORE=`，对外请求全拦，涨停池由拷来的数据造），看行情栏顶上那一行和复盘栏的字，记原文；停掉自己起的进程。
- [ ] `npm --prefix frontend run check`、`npm --prefix frontend test`、`npm --prefix apps/research-worker test`、根目录 `npm run typecheck`。
- [ ] 推送，`gh pr create --base main`，正文写明建在 27、28 号之上。

## 第二轮：按第一版重放修订（设计稿"怎么算"一节已换）

写设计稿的人读了第一版重放表，改了三处：哪些涨停算这条线的（所有者题材的关键词也算、顺延）、新的一波从哪天启动（满 5 家且之前 5 个交易日没有哪天满 5 家）、确认要从启动次日起天天晋级 2 只以上；没有档的线另写两种（昨天是主线或支线今天不够了、满 5 家没到主线档）。同一个分支、同一个 PR。

### 这一轮先定下的细处（设计稿没说、按最保守的做）

1. **之前 5 个交易日里有哪天没进逐日记录**（或没原因），不知道那天满没满 5 家：不算新的一波（不叫启动）；当天满 5 家的照"满 5 家没到主线档"写。工作台刚装、逐日记录不够 5 天时，也就叫不出启动。
2. **确认中间有一天没进逐日记录**（晋级算不出）：这一波就断了，那天不写只留活口或启动没接上（不知道是几只）。
3. **主线档那天晋级不到 2 只**：这一波照样断（规则说"每天"），那天是主线或支线，不写只留活口。
4. **昨天是主线或支线**：只看前一个交易日；今天是确认或启动的不写"今天不够了"（有档）。"龙头"指昨天的龙头；它今天涨停了写几板。
5. **两种写法同时够**（例如昨天是主线、今天满 5 家没到主线档，或者这一波断在今天）：一句里都写，先"昨天是…今天不够了"，再"启动第 N 天，只留活口"，后面的事实只写一遍。
6. **顺延只往后推**：前一个交易日没进逐日记录，就接不上（今天只按原因认）。
7. **建题材的成员**仍取当天按标签分出来的那一组（和以前一样）；只靠顺延或关键词到了主线档、当天又没有按标签分出来的一组的线，不建题材。

### Task R1：`line-stages.mjs` 按新规则算

- [ ] 改测试（先失败）：所有者题材的关键词也算；顺延（原因为空、换了说法都接上，逐日往后推，前一天没记录接不上）；新的一波（之前 5 个交易日没有满 5 家；有哪天没记录不算）；确认天天晋级 2 只以上，断那天写只留活口或启动没接上，之后不再确认，下一次启动又开始；主线档那天断了也断；"昨天是主线（支线），今天不够了"和昨天龙头今天怎样；"涨停 N 家，最高 k 板，没到主线档"；字（不再有"又满 5 家""还没走出 3 板"）。`STAGE_RULES` 去掉 `quietDays`，加 `waveGapDays: 5`。
- [ ] 实现，全过。

### Task R2：线的服务、复盘、复盘栏跟着改

- [ ] 改测试：线的服务和复盘里"启动"要逐日记录里有之前 5 个交易日；没有历史的满 5 家首板写"没到主线档"；复盘列出没有档而要写出来的线，不进标题；复盘栏头上那格的字。
- [ ] 实现（`stageSaid` 判断要不要列出；字段 `note` 改成 `waveEnd`、加 `fell`、`crowd`），全过。

### Task R3：重放脚本、README、重放表

- [ ] 重放脚本：表头写明这次所有者题材的关键词也算、用了顺延、新的一波的认法；每天多一栏"没有档、写出来的"；"算不出档的线"按标签和所有挂着的题材的关键词算。测试先改。
- [ ] README 改字。重出 40 天的表，替换仓库里那份。
