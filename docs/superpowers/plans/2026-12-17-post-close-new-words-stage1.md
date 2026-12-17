# 盘后新词·第一段（存下来、认出来、摆出来）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 收盘后工作台自己取开盘啦口径的涨停原因、按天存原文、补够 20 天历史，用规则 v1 认出"前 20 个交易日没人提过、今天几家带着"的新词，写进 `new-words.jsonl`，在复盘栏主线列表后面列"盘后新词"几行；取不到时退回同花顺口径并写明。

**Architecture:** 五个新文件各管一件事：`zzshare-gate.mjs`（闸）、`kpl-reasons.mjs`（取数、校验、按天存原文、主版本）、`new-words.mjs`（纯规则 v1 和去向、页面文字）、`new-words-service.mjs`（自己的计时器、补历史、组装历史、追加记录、给页面的视图）、`scripts/replay-new-words.mjs`（只读本地文件的重放）。`server.mjs` 只做接线：建服务、监听后启动、`/api/review/:date` 多带 `newWords`。`review-page.js` 在主线列表后渲染。线服务的 `line-*.mjs` 一个字不改，只读 `lineService().state()`。

**Tech Stack:** Node ≥22.18 ESM，`node:test`，不引 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-17-post-close-new-theme-design.md`（第一段；"所有者 12-17 已定"）

## Global Constraints

- `frontend/` 不引 npm 依赖；请求用 `bounded-fetch.mjs`，超时 15 秒、上限 8 MB，头 `sdk-key: anonymous`、`Accept-Encoding: gzip`，不带 cookie。
- 端点：`GET https://api.zizizaizai.com/v3/open/review/uplimit/reason?date1=YYYY-MM-DD`；成功是 HTTP 200 且 `code === 20000`、`data` 是数组。
- zzshare 闸（`zzshare-gate.json`，缓存目录）：一次一个、两次至少 3.5 秒、北京日期一天最多 40 次、任何失败冷却 30 分钟、一天失败满 3 次停到第二天、406 当天停。
- 原文存缓存目录 `kpl-reasons-<日期>.json`，每次取的时间/成没成/行数/用时/原文，和上一次成功的一样只记"同上"；留 60 天。
- 规则纯函数，`RULE_VERSION = "v1"`，记录里带版本。
- 时间按北京时间；本机是纽约时区。
- 测试不碰真实网络、不调模型；`npm test` 跑（带四个环境变量）。
- 第一段不调模型、不动题材名单、不写线账本、不改 `line-*.mjs`；盘中不取开盘啦口径、不做盘中提示（第二段）。
- 页面不加版块，只在主线列表后加几行；最多列 8 条，其余"另有 N 个"。

## Review Focus

1. 开盘啦返回里混着别的日子的行、同一只多版本、`\r\n`：只收当天、主版本取最多的 → kpl-reasons 测试。
2. 闸文件被两个进程共用、重启后冷却和计数不丢；冷却中不"试一下" → gate 测试。
3. 服务晚启动（错过 15:40、17:30）只补最后那一次 → service 测试。
4. zzshare 全天失败：记录照写、按同花顺口径认、页面那句"开盘啦口径今天没取到"在 → service + page 测试。
5. 原文太大（2.8 MB）反复存：和上一次一样只记"同上"；60 天前的文件清空 → kpl-reasons 测试。

---

### Task 1: zzshare 闸

**Files:** Create `frontend/zzshare-gate.mjs`；Modify `frontend/bounded-fetch.mjs`（HTTP 错误带 `status`）；Test `frontend/test/zzshare-gate.test.mjs`、`frontend/test/bounded-fetch.test.mjs`

**Interfaces — Produces:**
- `createZzshareGate({ now, state, sleep, spacingMs = 3500, maxPerDay = 40, coolMs = 1_800_000, maxFailures = 3, name = "zzshare" })` → `{ run(task), status() }`。`run` 拒绝时 `error.code` 为 `ZZ_COOLING`、`ZZ_DAY_FULL`、`ZZ_STOPPED`（失败满 3 次或 406）。`task` 失败即记一次失败并冷却；`error.status === 406` 当天停。`status()` → `{ day, asks, failures, coolUntil, stopped, lastAt }`。
- `gateStateIn(getStore, file = "zzshare-gate.json")` → `{ read, write }`。

- [ ] 测试：间隔不足 3.5 秒会 sleep 差值；第 41 次 `ZZ_DAY_FULL` 且 task 没被调；失败后 30 分钟内 `ZZ_COOLING`，过后能问；一天失败 3 次 `ZZ_STOPPED` 到北京次日；406 当天 `ZZ_STOPPED`；新建的闸从 state 读回计数和冷却；bounded-fetch 非 200 的错误带 `status`。
- [ ] 跑 `npm test`，新测试失败。
- [ ] 实现。北京日期 = `new Date(ms + 8h).toISOString().slice(0,10)`；换日清零 asks/failures/stopped。
- [ ] 跑 `npm test` 通过；提交 `feat(new-words): a gate for zzshare`。

### Task 2: 开盘啦口径的取数和原文存档

**Files:** Create `frontend/kpl-reasons.mjs`；Test `frontend/test/kpl-reasons.test.mjs`

**Interfaces — Produces:**
- `fetchKplReasons(date, { fetchImpl, timeoutMs = 15000 })` → `data` 数组；`code !== 20000` 或 `data` 非数组抛 `PROVIDER_FORMAT`。
- `kplDayOf(rows, date)` → `{ stocks: [{ code, name, bj, versions: [text], main, head, body }], otherDays }`：只收 `date` 相同的行；文本统一（去 `\r`、NFKC、行尾空白）；主版本出现最多、并列取先出现；`head` 是第一个"；"或";"前面，`body` 后面；`bj` = 代码以 4、8、92 开头。
- `createKplArchive({ getStore, now, keepDays = 60 })` → `{ record(date, { slot, at, ok, ms, rows, error, data }), dayOf(date) /* 所有成功版本合起来的 kplDayOf + fetches 列表，null 没成功过 */, fetches(date), prune() }`。文件 `kpl-reasons-<date>.json` = `{ v:1, date, fetches:[{ at, slot, ok, ms, rows, error, same?:true, data? }] }`；`data` 与上一次成功的一样时只记 `same: true`。

- [ ] 测试：`\r\n` 和 `\n` 一版；主版本取最多、并列取先；别的日子行不收并计数；北交所标 bj；同上不重复存；`dayOf` 合起来所有版本；62 天前的文件被清空；`fetchKplReasons` 用桩 fetch：头里有 `sdk-key`/`Accept-Encoding`、`code` 不对抛错。
- [ ] 实现；提交 `feat(new-words): keep the kpl reasons by day`。

### Task 3: 新词规则 v1（纯函数）

**Files:** Create `frontend/new-words.mjs`；Test `frontend/test/new-words.test.mjs`

**Interfaces — Produces:**
- `RULE_VERSION = "v1"`、`COMPANY_WORDS`、`STOP_LATIN`。
- `headWords(head)`, `bodyWords(body)`, `appears(word, text)`（英文整词、连字符断开、大小写不敏感；汉字包含）。
- `findNewWords({ date, today: { kpl: rows|null, ths: rows|null }, history: { kpl: { days, texts }, ths: { days, texts } }, total, generic = [], earlier = [] })`，rows = `[{ code, name, head, body, versions, streak?, firstSeal?, tags? }]` → `{ version, sources: { kpl: { used, stocks, historyDays, why? }, ths: {...} }, words: [{ word, merged, holders: [{ code, name, from: ["kpl"|"ths"], bj, quote }], kpl, ths, regular, head }], earlier: [{ word, kpl, ths, holders }], reason? }`。来源历史 < 20 天不用它的词（`why: "history"`），它的文本仍算见过；两边都不够返回 `words: []`、`reason: "history"`。
- `destinationOf(entry, { themes, state, tagKey })` → `{ kind: "listed"|"line"|"fixed"|"regular"|"likely"|"waiting", name? }`。
- `newWordsLines(view)` → 页面那几行文字数组（最多 8 条，其余"另有 N 个"）。

- [ ] 测试照规格"验收·规则"逐条：拆词、见没见过、不算的词、门槛（2/1，150 家时 3/2，只有北交所不报）、并（JEPA 并 LeCun，代表词 JEPA）、去向六种各一个、历史不足、前几天报过。
- [ ] 实现（参考原型 proto.mjs；"谁带着"只看主版本）；提交 `feat(new-words): rule v1 finds the words nobody said before`。

### Task 4: 重放脚本和真实数据小样

**Files:** Create `frontend/scripts/replay-new-words.mjs`、`frontend/test/fixtures/new-words/*.json`（只放需要的几天、几只的原因文字和代码）；Test `frontend/test/replay-new-words.test.mjs`

**Interfaces — Produces:** `replayNewWords({ kplDir, roleDays, dates, sources })` → `Map<date, result>`；CLI `node scripts/replay-new-words.mjs <kpl目录> <role-days.json> [--ths-only]`。

- [ ] 测试：小样上 12-16 报 JEPA（并 LeCun）3 家、没有单独的 WA；12-17 不报 JEPA、"前几天报过"里有 JEPA；12-08 报 AEC-Q100 不报 Q100。（小样用伪造的 19 天"历史"填满 20 天）
- [ ] 在 31 天真实数据上跑，对照规格的表格，差异写进汇报。
- [ ] 提交 `feat(new-words): replay on kept files`。

### Task 5: 新词服务（计时、补历史、记录、视图）

**Files:** Create `frontend/new-words-service.mjs`；Test `frontend/test/new-words-service.test.mjs`；Modify `frontend/daily-review-service.mjs`（加 `dueAt(date)`，返回定稿时刻 ms 或 null）

**Interfaces:**
- Consumes: Task 1–3。
- Produces: `createNewWordsService({ store, getCacheStore, gate, fetchKpl, archive, dayBook, reviewDueAt, getMarketSessionImpl, now, log, setIntervalImpl, clearIntervalImpl, tickMs = 60_000 })` → `{ tick(), start(), stop(), viewOf(date, { themes, state }), latestOf(date) }`。时点：北京 15:40、17:30、`reviewDueAt(D) − 20 分钟`、D+1 08:40；只做"已到的最后一个且没做过的"。补历史：北京 17:35 起，开盘啦历史缺的日子老的先补，北京一天最多 10 天（计数存 `kpl-backfill.json`）。每次取完（成不成）跑一遍规则追加 `new-words.jsonl`（`{ v:1, kind:"run", at, date, slot, kplAt, kplOk, kplError, version, result }`）。

- [ ] 测试：四个时点各取一次；定稿时间挪了第三次跟着挪；某次失败不追补；晚启动只补最后一次；补历史一天最多 10 天、老的先补；zzshare 全挂时记录照写、`sources.kpl.why === "down"`；`viewOf` 取当天最后一条记录并算去向。
- [ ] 实现；提交 `feat(new-words): the service fetches after the close and keeps the runs`。

### Task 6: 接线和页面

**Files:** Modify `frontend/server.mjs`、`frontend/review-page.js`、`frontend/package.json`（check 列表）；Test `frontend/test/review-page.test.mjs`、`frontend/test/daily-review-route.test.mjs` 或新 `frontend/test/new-words-route.test.mjs`

- [ ] 测试：`/api/review/:date` 带 `newWords`（服务桩）；页面在主线列表后出现"盘后新词（前 20 个交易日两个口径的涨停原因里都没出现过、今天至少 2 家带着）："、"· JEPA（也写作 LeCun）：3 家——千里科技、思特奇、天奇股份"、来源不通那句。
- [ ] 实现：server 建服务（`LUNHUI_NEW_WORDS=off` 关计时器），`listening` 后 `start()`；页面 `newWordsHtml(newWords)`。
- [ ] 提交 `feat(new-words): the review tab lists the new words after the main lines`。
