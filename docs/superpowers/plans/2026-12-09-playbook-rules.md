# 模式栏写出打法规矩 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Without a ledger, the mode tab's "打法定义里允许在X做的" block writes out each allowed playbook's rules (看什么 / 怎么买 / 怎么卖) from its definition, plus its differences from 《轮回》.

**Architecture:** `frontend/mode-words.js` (pure, shared by server and browser) gains the translator from a definition's `when` tree, `priority`, `entry` and `exit` to plain words. `frontend/playbook-defs.mjs` passes those fields through and attaches a hand-written note against the book from a new server-only module `frontend/playbook-book-notes.mjs`. `frontend/mode-page.js` `allowedHtml` draws the block. No new browser file.

**Tech Stack:** Node ≥ 22.18 ES modules, `node:test`, plain browser ES modules.

**Spec:** `docs/superpowers/specs/2026-12-09-playbook-rules-design.md` (second draft, approved by the owner 2026-12-09: "就按第二稿做").

## Global Constraints

- Tests: `cd frontend && npm test` (whole suite) must stay green; 814 tests at base `23895f2`.
- No new browser file (the static whitelist in `server.mjs` is untouched). `playbook-book-notes.mjs` is imported by the server only.
- `packages/playbooks/data/batch-1.json` is frozen: read it, never write it.
- Copy rules from the spec, verbatim where the spec gives text: "信号日"; "及以上 / 不超过 / 超过 / 不到 / 正好"; "涨幅不超过 x%（跌也算）"; "上影线 … （按昨收算）"; market counts are "主板涨停 / 主板跌停"; the block's two head lines and foot line as in the spec's 做什么.
- Keep "这是打法定义，不是买卖建议：定义还没检验过；账本建起来以后，新打法先观察、不给预算。" under the block.
- Book notes: only differences from the book, each citing passages (`P\d{4}`), no number taken from a definition's parameters.

## Review Focus

1. A definition shape the translator has no words for (an unknown feature, feature against feature, a constant on the left, a missing parameter, an unknown node) is shown as it is, never dropped. Pinned in Task 1.
2. Bounds merge only when both are inclusive (≥ and ≤), on the same feature with the same n and lag, inside the same "并且"; anything else stays two lines. Pinned in Task 1.
3. Text from the definitions (titles, notes, book notes) is escaped in the page. Pinned in Task 3.
4. A playbook with no note and no book note draws no "和书里不一样的地方" part; a partly unreadable definition file still lists what it could read, with its problem line. Pinned in Task 3.
5. The shared short exit wording changes everywhere it is shown (evolution page, ledger plan view) and nowhere else. Pinned in Task 4.

---

### Task 1: The rules in plain words (`mode-words.js`)

**Files:**
- Modify: `frontend/mode-words.js`
- Test: `frontend/test/mode-words.test.mjs`

**Interfaces:**
- Produces:
  - `conditionLines(when: Expr, params: Record<string, number> = {}): string[]`: one line per conjunct of a top-level `all` (after merging bounds), else one line.
  - `priorityText(priority: Term | null | undefined): string`: `同一天信号多时，按…从高到低排`, `""` for a constant, a parameter or nothing.
  - `buyRuleText(entry): string` and `sellRuleText(exit): string`, as the engine fills and settles (`packages/replay/src/fill.ts`, `settle.ts`); `""` for an entry it does not know.

- [ ] **Step 1: Write the failing tests** in `frontend/test/mode-words.test.mjs` (read the batch with `JSON.parse(readFileSync(new URL("../../packages/playbooks/data/batch-1.json", import.meta.url)))`):
  - `the four playbooks' conditions in plain words`: `conditionLines(def.when, def.params)` deep-equals, per id:
    - `S01-D-core-repair`: `["信号日之前 10 个交易日里，最高连板 3 板及以上", "信号日前一天跌 5% 及以上，或者前一天炸板", "信号日涨 2% 及以上", "信号日收盘不低于 5 日线", "信号日不是一字涨停", "信号日主板跌停不超过 15 家"]`
    - `R05-D-first-yin`: `["信号日前一天连板 2 板及以上", "信号日前一天不是一字涨停", "信号日跌 5% 及以上"]`
    - `R05-D-upper-shadow`: `["近 10 个交易日里（含信号日），最高连板 2 板及以上", "信号日上影线 5% 及以上（按昨收算）", "信号日涨幅不超过 3%（跌也算）", "信号日收盘没涨停"]`
    - `R06-D-old-dragon-platform`: `["近 60 个交易日里（含信号日），最高连板 5 板及以上", "信号日收盘比近 60 个交易日的最高收盘价低 25% 到 50%", "信号日收盘在 20 日线上下 3% 以内", "信号日收盘没涨停", "信号日收盘没跌停"]`
  - `bounds merge only when inclusive, on one quantity, in one 并且`: `pct_change` gte −0.02 and lte 0.03 → one line `信号日涨跌幅在 −2% 到 +3% 之间`; gte with lt → two lines; same feature with different `n` → two lines; the two bounds in different `any` branches → not merged.
  - `a 不 reads as the opposite and 或者 / 并且 nest`: `{not: {cmp:"lt", left: close_to_ma n=5, right: {const:0}}}` → `信号日收盘不低于 5 日线`; `{not: {cmp:"eq", left: is_broken_board, right:{const:1}}}` → `信号日没炸板`; an `any` holding an `all` → `（A，并且 B）`; `not` of an `all` → starts with `不是这样：`.
  - `what has no words here is shown as it is`: unknown feature `{feature:"mystery", n: 3}` gte 2 → `mystery（n=3） ≥ 2`; a missing param → the line contains `没给值`; an unknown node `{some:"thing"}` → contains `读不懂的条件`; feature against feature → `信号日的涨跌幅 高于 信号日前一天的涨跌幅`; const on the left `{const: 3} lte consecutive_boards` → `信号日连板 3 板及以上`.
  - `rises and falls by their sign`: pct_change gte −0.02 → `信号日跌幅不超过 2%（涨也算）`; lt 0 → `信号日收跌`; gt 0 → `信号日收涨`; `mkt_limit_up` gte 60 → `信号日主板涨停 60 家及以上`.
  - `the order among a day's signals`: `priorityText` of S01's → `同一天信号多时，按信号日之前 10 个交易日里的最高连板从高到低排`; of R05 first-yin's → `…按信号日前一天的连板数从高到低排`; of R06's → `…按近 60 个交易日里（含信号日）的最高连板从高到低排`; `{const: 1}` and `undefined` → `""`.
  - `how a playbook buys, as the engine fills it`: `buyRuleText` → `开盘买；开盘价高于信号日收盘 +5% 就不买`, `开盘买；开盘价高于信号日最高价就不买`, upperBound null → `开盘买，不限价`, PASSIVE_LIMIT −200 → `挂单买，价格是信号日收盘 −2%，只挂下一个交易日；那天最低价跌破挂单价才算买到`, unknown → `""`.
  - `how a playbook sells, as the engine settles it`: `sellRuleText` {2, −0.05, null} → `最晚买入后第 2 个交易日开盘卖；哪天收盘跌到买入价 −5% 及以下（买入当天也算），下一个交易日开盘卖`; {1, null, null} → `买入后的下一个交易日开盘卖`; {5, −0.07, 0.1} → `最晚买入后第 5 个交易日开盘卖；买入后第 1 到第 4 个交易日挂买入价 +10% 的卖单；哪天收盘跌到买入价 −7% 及以下（买入当天也算），下一个交易日开盘卖`; {2, null, 0.1} → `最晚买入后第 2 个交易日开盘卖；买入后第 1 个交易日挂买入价 +10% 的卖单`; {1, null, 0.1} → `买入后的下一个交易日开盘卖` (a take-profit never tried is not said).

- [ ] **Step 2: Run, see them fail**
  Run: `cd frontend && node --test test/mode-words.test.mjs`
  Expected: FAIL, the new exports are not defined.

- [ ] **Step 3: Implement** in `frontend/mode-words.js`. Approach:
  - Each term gets its scope: `lag` 0 is 信号日, 1 is 信号日前一天, k is 信号日往前第 k 个交易日. A window with `n` is 近 n 个交易日里（含信号日） at lag 0, 信号日之前 n 个交易日里 at lag 1, 信号日往前第 k 个交易日为止的 n 个交易日里 beyond.
  - A table keyed by feature gives each one a clause for (op, value), an optional `between(lo, hi)` (null when it cannot say it), and a noun with 的 (for priority and feature against feature). The table covers every `StockFeature` and `MarketFeature` in `packages/playbooks/src/types.ts`.
  - `not` of a comparison flips the operator (`gt`↔`lte`, `gte`↔`lt`); a flag's `eq` flips 0↔1; other `eq` reads `不等于`. A constant on the left swaps sides.
  - In an `any` whose first line starts with 信号日, the later lines drop a leading 信号日.
  - Percents use the existing `trim` / `signed`; amounts are 分 and read in 亿.

- [ ] **Step 4: Run, see them pass**
  Run: `cd frontend && node --test test/mode-words.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit** `feat(mode): a playbook's conditions, order, buying and selling in plain words`

### Task 2: The definitions carry their conditions and the book notes

**Files:**
- Create: `frontend/playbook-book-notes.mjs`
- Modify: `frontend/playbook-defs.mjs`
- Test: `frontend/test/playbook-defs.test.mjs`

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces: `readPlaybookDefs()` playbooks are `{ id, title, modes, entry, exit, when, params, priority, notes, book }`; `params` defaults to `{}`, `priority` to `null`, `notes` to `""`, `book` is `BOOK_NOTES[id] ?? null`. A definition without an object `when` is not one (left out and counted). `BOOK_NOTES` is a frozen object keyed by playbook id.

- [ ] **Step 1: Write the failing tests**:
  - Extend `the repo's own playbook definitions…`: every playbook has an object `when`, a `params` object, `notes` that is a non-empty string, and a `book` string; S01's `params.minCoreBoards === 3` and `priority.feature === "max_boards_within"`.
  - `a definition without its conditions is left out`: `def({ when: undefined })` is dropped and counted in `problem`.
  - `a playbook the book notes do not cover has none`: an id not in `BOOK_NOTES` gives `book: null`.
  - `the notes against the book cover the repo's playbooks and cite the book`: `Object.keys(BOOK_NOTES)` equals the four ids of batch-1, and each note matches `/P\d{4}/` and contains no `%`.

- [ ] **Step 2: Run, see them fail**
  Run: `cd frontend && node --test test/playbook-defs.test.mjs`
  Expected: FAIL (`when` undefined on the read playbooks; the module is missing).

- [ ] **Step 3: Implement.** Use the four notes from the spec's 对照原书的补充, with the definitions' numbers taken out ("上影线够长时", "按近期最高收盘价往下算", "定义不等反包板，到期开盘就卖"). Quotes inside are 「」.

- [ ] **Step 4: Run, see them pass**
  Run: `cd frontend && node --test test/playbook-defs.test.mjs test/mode-service.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit** `feat(mode): playbook definitions carry their conditions and a note against 轮回`

### Task 3: The mode tab draws each playbook's rules

**Files:**
- Modify: `frontend/mode-page.js` (`allowedHtml`), `frontend/workbench.css`
- Test: `frontend/test/mode-page.test.mjs` (the test `without a ledger the guidance lists the playbooks…`)

**Interfaces:**
- Consumes: Task 1's four functions; Task 2's playbook fields.

- [ ] **Step 1: Rewrite the failing test.** The fixture's S01 gains `when`, `params`, `priority`, `notes` and `book` (copy S01's from batch-1, `book: "书里……（P0264）"`). It also gets a third playbook allowed in 修复 with `notes: ""` and `book: null`. Assertions on the text of the 修复 page:
  - Present: `打法定义里允许在修复做的`, both head lines from the spec, and `核心分歧后的日线修复 定义允许：修复、发酵`.
  - Present: `看什么 信号日之前 10 个交易日里，最高连板 3 板及以上`, `怎么买 开盘买；开盘价高于信号日收盘 +5% 就不买。同一天信号多时，按信号日之前 10 个交易日里的最高连板从高到低排`, and `怎么卖 最晚买入后第 2 个交易日开盘卖；`.
  - Present: `和书里不一样的地方 定义自带：` and `对照原书：书里……（P0264）`, the foot line, and the caveat.
  - Not present: `老龙回撤`.
  - The third playbook's block has no `和书里不一样的地方`. Check it on the slice of the text after its title.
  - The 退潮 page still says `打法定义里没有一个打法允许在退潮做。` and has no `信号日是收盘后`.
  - A title `<b>` comes out escaped in the HTML.
  - A `defs.problem` with one readable playbook still draws that playbook and the problem line.

- [ ] **Step 2: Run, see it fail**
  Run: `cd frontend && node --test test/mode-page.test.mjs`
  Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement.**
  - Markup: each allowed playbook is a `.mode-rule` block. It has a top line (title; `定义允许：…` on the right), then a `<dl>` with 看什么 (`<ul>`, one `<li>` per line), 怎么买 (`buyRuleText` and `priorityText` joined by `。`) and 怎么卖. Under it goes a `.mode-rule-book` part with `定义自带：` and `对照原书：` paragraphs, only those that are non-empty.
  - The two head lines go above the blocks; the foot line and the caveat go below.
  - CSS: white ground, the rule lines at the page's body size, `dt` in `--ink2`, the book part at 13px in `--ink2`. Lines between blocks use `--line`, as `.mode-pb` does.

- [ ] **Step 4: Run, see it pass**
  Run: `cd frontend && node --test test/mode-page.test.mjs`
  Expected: PASS.

- [ ] **Step 5: Commit** `feat(mode): the mode tab writes out each allowed playbook's rules and how it differs from 轮回`

### Task 4: "收盘止损" in the shared short wording

**Files:**
- Modify: `frontend/mode-words.js` (`exitRuleText`)
- Test: `frontend/test/mode-words.test.mjs`, `frontend/test/mode-page.test.mjs:115`, `frontend/test/evolution-service.test.mjs:113`, `frontend/test/evolution-views.test.mjs:81`

- [ ] **Step 1: Change the expectations.** `最多持有 2 天，止损 −5%` becomes `最多持有 2 天，收盘止损 −5%`, and `止损 −7%` becomes `收盘止损 −7%`, in the four tests named above.
- [ ] **Step 2: Run, see them fail**
  Run: `cd frontend && node --test test/mode-words.test.mjs test/mode-page.test.mjs test/evolution-service.test.mjs test/evolution-views.test.mjs`
  Expected: FAIL on those four assertions.
- [ ] **Step 3: Implement**: in `exitRuleText`, `止损` becomes `收盘止损`.
- [ ] **Step 4: Run the whole suite**
  Run: `cd frontend && npm test`
  Expected: all pass.
- [ ] **Step 5: Commit** `fix(mode): the short selling rule says the stop is on the close`

### After the tasks

- Check in an isolated copy of the workbench (scratchpad start script, its own data dir, the stubs in memory `workbench-isolated-verify`): the mode tab shows the block for 修复 with real batch-1; nothing hits Tencent daily bars or Eastmoney beyond the gates.
- Final whole-branch review by a fresh reviewer.
