# D1 日线回补改用 tushare pro 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `tools/ingest/export.py` 能用 tushare pro 按交易日回补和采集 D1 日线，写出与现有格式同构、能过 `validate-store` 的库，并留下每次运行的证据报告。

**Architecture:** 三个新模块：`tushare_day.py` 放纯函数（代码转换、换代码表、单日合并 `merge_day`）；`tushare_client.py` 是标准库 HTTP 客户端（限速、翻页、重试、token 不外泄）；`tushare_collect.py` 的 `DayCollector` 按日取数、接力上一收盘价、调用 `merge_day`。`export.py` 按 `client.source` 分派：baostock 仍走按票取的 `_collect`，tushare 走 `DayCollector`；写盘、日历不变量、断点续跑全部沿用。

**Tech Stack:** Python 3.13 标准库（`urllib`、`json`、`decimal`、`unittest`）；不引入 tushare SDK 或任何新依赖。Node 侧不改。

**Spec:** `docs/superpowers/specs/2026-12-04-tushare-d1-source-design.md`；侦察记录 `tools/ingest/SPIKE-tushare.md`（单位、停牌、换代码的全部事实出处）。

**执行位置：** worktree `/Users/pan/Desktop/self-evolve/evolving-alpha-e0`，分支 `codex/e0-ruler-ledger`。只在本地提交，不推送。主工作区里用户未提交的 `frontend/` 改动不要碰。

**不在本计划内：** 真正的全量回补（2018-01-02 起，约 35 分钟）、`cross-check`、D1 认证签字——这些在计划完成后由所有者决定库目录再跑；涨跌停价核对；删除 baostock 路径。

## Global Constraints

- Python 侧只用标准库；`requirements.txt` 不加东西。单元测试一律不联网（假 `urlopen`、假客户端）。
- token 只从环境变量 `TUSHARE_TOKEN` 或 `--token-file` 读；不得出现在任何日志、异常消息、报告、仓库文件里。token 放在 POST 体里，不放 URL。
- HTTP：`https://api.tushare.pro`，POST JSON `{"api_name", "token", "params", "fields"}`，超时 `retry.REQUEST_TIMEOUT_SECONDS`（30 秒），`json.loads(..., parse_float=Decimal)`；响应 `code != 0` 即错误。
- 限速：每次 HTTP 请求之间至少间隔 `60 / 180` 秒（`MAX_CALLS_PER_MINUTE = 180`），重试也计入。
- 重试：沿用 `retry.call_with_retry`，`delays=TUSHARE_BACKOFF_SECONDS = (5, 20, 60)`，relogin/logout 为空操作。
- 单位：`daily`/`index_daily` 的 `vol` 是手，`×100` 得股（必须是整数）；`amount` 是千元，`×1000` 得元，再由现有 `amount_to_fen` 转分。股票价格必须是整分（现有 `price_to_cents`）。
- manifest 的 `source` 取客户端的 `source` 属性：`"baostock"` 或 `"tushare"`；tushare 的 `source_version` 为 `"pro-http-api"`。
- 风险警示：股票当日在 `stock_st` 名单里为 `"1"`，否则 `"0"`；指数为 `""`。
- 换代码表 `tools/ingest/tushare_code_changes.csv` 的内容逐字为：
  ```
  old_code,new_code,change_date
  sz000022,sz001872,2018-12-26
  sz000043,sz001914,2019-12-16
  sz300114,sz302132,2025-02-17
  ```
- 一库一源：库里已有其他 `source` 的 manifest 时拒绝写入。
- D1 磁盘格式、`d1_format.py` 的现有函数行为、baostock 路径的现有行为都不变；现有 Python 测试和 Node 测试全部保持通过。

## Review Focus

- 断点续跑时，库里没有起始日前一天的文件、首日又有长期停牌股 → 应按代码查一次上一收盘价并记入报告，而不是报错或写错价（Task 4 `test_missing_close_is_looked_up_once_and_reported`）。
- 接口返回 `has_more=true` 却给出空页 → 应报错，不能死循环（Task 3 `test_has_more_with_empty_page_fails`）。
- 股票价格出现三位小数（数据源异常）→ 当天失败并点名代码，不能悄悄四舍五入（Task 2 `test_stock_price_not_whole_cents_fails`）。
- token 文件带 BOM、CRLF、首行 `token` 表头或尾随空格 → 都应读出同一个 token；空文件应报错且消息里没有路径以外的内容（Task 3 `test_read_token_formats`）。
- 回补跨月、跨年时，上一收盘价应在内存里连续接力，不重复查询（Task 4 `test_last_close_carries_across_chunks`）。

---

### Task 1: 代码转换与换代码表

**Files:**
- Create: `tools/ingest/tushare_day.py`
- Create: `tools/ingest/tushare_code_changes.csv`（内容见 Global Constraints）
- Test: `tools/ingest/test_tushare_day.py`

**Interfaces:**
- Produces:
  - `ts_to_code(ts_code: str) -> str`：`"600000.SH" → "sh600000"`，`"430047.BJ" → "bj430047"`（不校验范围）。
  - `code_to_ts(code: str) -> str`：`"sz000001" → "000001.SZ"`。
  - `iso(yyyymmdd: str) -> str` 与 `compact(iso_date: str) -> str`。
  - `CodeChange = namedtuple("CodeChange", "old new date")`（D1 代码、ISO 日期）。
  - `CODE_CHANGES_PATH = Path(__file__).with_name("tushare_code_changes.csv")`
  - `load_code_changes(path: Path) -> list[CodeChange]`
  - `apply_code_changes(secs: list[dict], changes: list[CodeChange]) -> list[dict]`：不修改输入。新代码的 `list_date` 改为换代码日；追加旧代码 `{"code": old, "kind": "STOCK", "list_date": 新代码原上市日, "delist_date": 换代码日}`。新代码不在表里、旧代码已在表里、换代码日不晚于新代码原上市日 → `ValueError`，消息含 `old->new`。

- [ ] **Step 1: 先提交已批准的设计、侦察记录和本计划**

```bash
cd /Users/pan/Desktop/self-evolve/evolving-alpha-e0
git add docs/superpowers/specs/2026-12-04-tushare-d1-source-design.md tools/ingest/SPIKE-tushare.md docs/superpowers/plans/2026-12-04-tushare-d1-source.md
git commit -m "docs: tushare D1 source spike, design and plan"
```

- [ ] **Step 2: 写失败测试**

```python
class CodeTests(unittest.TestCase):
    def test_ts_code_round_trip(self):
        self.assertEqual(ts_to_code("600000.SH"), "sh600000")
        self.assertEqual(ts_to_code("300750.SZ"), "sz300750")
        self.assertEqual(ts_to_code("430047.BJ"), "bj430047")
        self.assertEqual(code_to_ts("sz000001"), "000001.SZ")
        self.assertEqual((iso("20181226"), compact("2018-12-26")), ("2018-12-26", "20181226"))

class CodeChangeTests(unittest.TestCase):
    def test_repo_table(self):
        self.assertEqual(load_code_changes(CODE_CHANGES_PATH), [
            CodeChange("sz000022", "sz001872", "2018-12-26"),
            CodeChange("sz000043", "sz001914", "2019-12-16"),
            CodeChange("sz300114", "sz302132", "2025-02-17")])

    def test_bad_line_is_named(self):  # 写一个临时文件，第 2 行日期是 20181226
        ...
        with self.assertRaisesRegex(ValueError, "line 2"):
            load_code_changes(path)

    def test_apply(self):
        secs = [{"code": "sz001872", "kind": "STOCK", "list_date": "1993-05-05", "delist_date": ""}]
        out = apply_code_changes(secs, [CodeChange("sz000022", "sz001872", "2018-12-26")])
        self.assertEqual(sorted((s["code"], s["list_date"], s["delist_date"]) for s in out),
                         [("sz000022", "1993-05-05", "2018-12-26"), ("sz001872", "2018-12-26", "")])
        self.assertEqual(secs[0]["list_date"], "1993-05-05")  # input untouched

    def test_apply_refuses_missing_new_or_present_old(self):
        change = CodeChange("sz000022", "sz001872", "2018-12-26")
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            apply_code_changes([], [change])
        both = [{"code": c, "kind": "STOCK", "list_date": "1993-05-05", "delist_date": ""} for c in ("sz000022", "sz001872")]
        with self.assertRaisesRegex(ValueError, "sz000022->sz001872"):
            apply_code_changes(both, [change])
```

`load_code_changes` 还要拒绝：表头不对、代码不符合 `^(sh|sz)\d{6}$`、新旧相同、同一代码出现两次。

- [ ] **Step 3: 运行确认失败**

Run: `cd tools/ingest && python3 -m unittest test_tushare_day -v`
Expected: FAIL（`ModuleNotFoundError: tushare_day`）

- [ ] **Step 4: 实现 `tushare_day.py` 的上述函数，建 CSV 文件**

- [ ] **Step 5: 运行确认通过**

Run: `cd tools/ingest && python3 -m unittest test_tushare_day -v`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add tools/ingest/tushare_day.py tools/ingest/tushare_code_changes.csv tools/ingest/test_tushare_day.py
git commit -m "feat(ingest): tushare code conversion and code-change table"
```

---

### Task 2: 单日合并 `merge_day`

**Files:**
- Modify: `tools/ingest/tushare_day.py`
- Test: `tools/ingest/test_tushare_day.py`

**Interfaces:**
- Consumes: Task 1 的函数；`d1_format.normalize_k_row`、`in_scope`。
- Produces:
  - `PRICE_KEYS = ("open", "high", "low", "close", "pre_close", "vol", "amount")`
  - `suspended_codes(date: str, secs: list, daily: list) -> list[str]`：当日在世（`list_date <= date` 且 `delist_date == ""` 或 `date <= delist_date`）、却没有范围内 `daily` 行的股票代码，升序。只看股票。
  - `merge_day(date, *, secs, daily, suspensions, risk, index_rows, changes, last_close) -> tuple[list[dict], dict]`
    - `secs`：已过范围筛选、已应用换代码的证券表（D1 代码、ISO 日期，含指数）。
    - `daily`：tushare `daily` 行（键 `ts_code` 加 `PRICE_KEYS`，值为 `Decimal` 或字符串）。不在范围内的代码（北交所、B 股）忽略。
    - `suspensions`：`suspend_d` 行（`ts_code`、`suspend_type`、`suspend_timing`）。
    - `risk`：当日 `stock_st` 的 D1 代码集合。
    - `index_rows`：`{指数 D1 代码: index_daily 行}`（键 `PRICE_KEYS`）。
    - `changes`：`list[CodeChange]`。`last_close`：`{D1 代码: 收盘价（分）}`，只读。
    - 返回 `normalize_k_row` 输出的 D1 行（任意顺序，`format_bars_csv` 会排序）和计数 `{"rows", "traded", "suspend_d", "delist_day", "inferred": [代码...], "dropped": [新代码...]}`。
    - 所有错误抛 `ValueError`，消息以 `date` 开头并点名代码。

规则（全部来自设计"每日规则"和"换代码"两节）：
1. 换代码日之前：新代码有行则旧代码必须有行，且 `PRICE_KEYS` 七个字段按 `Decimal` 相等；相等则丢弃新代码那一行，记入 `dropped`；否则报错。换代码日及之后旧代码出现在 `daily` → 报错。
2. 范围内的 `daily` 代码不在证券表里、或当日不在世 → 报错。
3. `suspend_type == "S"` 且 `suspend_timing` 为空的代码同日又有 `daily` 行 → 报错；带时段的按交易处理。
4. 丢弃重复后，任意两只股票七个字段全部相等 → 报错，消息含两个代码。
5. 交易行拼成 baostock 形状交给 `normalize_k_row(raw, "STOCK", None)`：价格用 `str(Decimal)`，`volume = str(vol * 100)`，`amount = str(amount * 1000)`，`tradestatus "1"`，`isST` 按 `risk`。
6. `suspended_codes` 里的每只股票写停牌行：价格空串、`tradestatus "0"`，交给 `normalize_k_row(raw, "STOCK", last_close.get(code))`（缺收盘价时它会报错）。分类：在 S 集合里 → `suspend_d`；`date == delist_date` → `delist_day`；否则 → `inferred`。
7. 每个在世的指数必须有 `index_rows` 行，否则报错；指数行 `isST ""`，交给 `normalize_k_row(raw, "INDEX", None)`。

- [ ] **Step 1: 写失败测试**（每条一个测试；数值取自侦察记录）

```python
D = "2025-03-03"
def stock(code, list_date="2000-01-01", delist=""): return {"code": code, "kind": "STOCK", "list_date": list_date, "delist_date": delist}
def bar(ts, **kw):  # 默认值是一行合法的交易数据
    row = dict(ts_code=ts, open=Decimal("10.00"), high=Decimal("10.20"), low=Decimal("9.90"), close=Decimal("10.03"),
               pre_close=Decimal("10.00"), vol=Decimal("1000"), amount=Decimal("1003"))
    row.update(kw); return row
IDX = {"sh000001": dict(open=Decimal("3300.1"), high=Decimal("3320.5"), low=Decimal("3290.0"), close=Decimal("3316.9253"),
                        pre_close=Decimal("3300.0"), vol=Decimal("502417862.0"), amount=Decimal("643980682.9818"))}
def merge(**kw):  # 只有一只指数、无停牌、无 ST、无换代码的默认参数
    args = dict(secs=[{"code": "sh000001", "kind": "INDEX", "list_date": "1991-07-15", "delist_date": ""}],
                daily=[], suspensions=[], risk=set(), index_rows=IDX, changes=[], last_close={})
    args.update(kw); return merge_day(D, **args)

class MergeDayTests(unittest.TestCase):
    def test_traded_row_units(self):
        rows, n = merge(secs=[stock("sh600000"), *IDX_SECS],
                        daily=[bar("600000.SH", vol=Decimal("430108.99"), amount=Decimal("436849.85"))])
        r = by_code(rows)["sh600000"]
        self.assertEqual((r["volume"], r["amount"], r["status"], r["risk_warning"]), (43010899, 43684985000, "T", "0"))
        self.assertEqual(n["traded"], 1)
    def test_risk_flag_from_stock_st(self): ...           # risk={"sh600000"} → risk_warning "1"
    def test_index_units_and_empty_risk(self): ...        # close 331693, volume 50241786200, amount 64398068298180, risk ""
    def test_missing_index_row_fails(self): ...           # index_rows={} → ValueError 含 "sh000001"
    def test_alive_without_row_is_suspended_and_classified(self):
        # sz000001 在 suspensions(S, 无时段) 里；sz000002 delist == D；sz000003 两者皆无；last_close 各 1000/500/700
        # → 三行 status "S"，五个价格 = 各自 last_close，volume 0；计数 suspend_d 1, delist_day 1, inferred ["sz000003"]
    def test_missing_last_close_fails_naming_code(self): ...
    def test_untimed_suspension_with_row_fails(self): ...
    def test_timed_suspension_with_row_is_traded(self): ...  # suspend_timing "09:30-10:30"
    def test_row_for_unlisted_code_fails(self): ...       # 不在 secs；以及 list_date 晚于 D 的两种情况
    def test_identical_rows_fail_naming_both(self): ...   # sh600000 与 sz000001 同值 → 消息含两个代码
    def test_out_of_scope_rows_ignored(self): ...         # 430047.BJ、900901.SH 不产出行、不报错
    def test_stock_price_not_whole_cents_fails(self): ... # close=Decimal("10.035") → ValueError 含 "sh600000"
    def test_code_change_drops_identical_new_row(self):
        # secs 已应用换代码（旧 sz000022 上市..2018-12-26，新 sz001872 自 2018-12-26）；日期 2018-12-20；
        # 两个代码同值 → 只产出 sz000022，dropped == ["sz001872"]
    def test_code_change_rows_differ_fails(self): ...
    def test_old_code_row_on_change_date_fails(self): ...
    def test_change_date_old_code_is_delist_day(self):
        # 2018-12-26 只有 sz001872 的行；last_close 有 sz000022 → sz000022 停牌行计入 delist_day，sz001872 交易行
    def test_suspended_codes_helper(self): ...
```

`IDX_SECS`、`by_code` 是测试文件里的小工具，执行者自定。

- [ ] **Step 2: 运行确认失败**

Run: `cd tools/ingest && python3 -m unittest test_tushare_day -v`
Expected: FAIL（`merge_day` 未定义）

- [ ] **Step 3: 在 `tushare_day.py` 实现 `PRICE_KEYS`、`suspended_codes`、`merge_day`**

- [ ] **Step 4: 运行确认通过**

Run: `cd tools/ingest && python3 -m unittest test_tushare_day -v`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add tools/ingest/tushare_day.py tools/ingest/test_tushare_day.py
git commit -m "feat(ingest): merge one tushare day into D1 rows"
```

---

### Task 3: HTTP 客户端 `tushare_client.py`

**Files:**
- Create: `tools/ingest/tushare_client.py`
- Test: `tools/ingest/test_tushare_client.py`

**Interfaces:**
- Consumes: `retry.call_with_retry`、`retry.REQUEST_TIMEOUT_SECONDS`、`retry.RequestFailed`；Task 1 的 `ts_to_code`、`code_to_ts`、`iso`、`compact`、`apply_code_changes`；`d1_format.INDEX_CODES`。
- Produces:
  - 常量 `API_URL`、`MAX_CALLS_PER_MINUTE = 180`、`TUSHARE_BACKOFF_SECONDS = (5, 20, 60)`、`SOURCE_VERSION = "pro-http-api"`。
  - `class TushareError(RuntimeError)`：`code != 0` 的响应，消息 `f"{api_name}: code {code}: {msg}"`。
  - `read_token(path: Path) -> str`：去 BOM、去空白；首行是 `token` 时取第二行；结果为空 → `ValueError`。
  - `token_from(env: Mapping[str, str], token_file: Path | None) -> str`：优先 `env["TUSHARE_TOKEN"]`（去空白后非空），其次 `read_token(token_file)`，都没有 → `ValueError("no tushare token: set TUSHARE_TOKEN or pass --token-file")`。
  - `class TushareClient`，属性 `source = "tushare"`、`source_version = SOURCE_VERSION`、`changes`；支持 `with`（空操作）：
    - `__init__(self, token, changes, *, urlopen=urllib.request.urlopen, sleep=time.sleep, monotonic=time.monotonic, log=None)`
    - `query(api_name, fields="", **params) -> list[dict]`：按 `has_more` 翻页（下一页参数 `offset = 已取行数`）；`has_more` 为真但本页为空 → `TushareError(f"{api_name}: empty page with has_more")`。每一页一次 HTTP，经限速和重试；重试的 `what` 为 `f"{api_name} {params}"`（不含 token）。
    - `trade_dates(start, end) -> list[str]`：`trade_cal`，`exchange="SSE"`、`is_open="1"`，ISO 升序。
    - `securities() -> list[dict]`：`stock_basic` 的 `L`、`D`、`P` 三次（字段 `ts_code,list_date,delist_date`，无 `list_date` 的跳过）记为 `STOCK`，加 `index_basic` 查 `INDEX_CODES` 四个指数记为 `INDEX`；代码转 D1、日期转 ISO（`None` → `""`）；最后 `apply_code_changes(..., self.changes)`。不在这里过滤范围（`export._scoped` 会过滤）。
    - `daily(date) -> list[dict]`、`suspensions(date) -> list[dict]`：按 `trade_date`。
    - `risk_codes(date) -> set[str]`：`stock_st` 按 `trade_date`，返回 D1 代码。
    - `index_daily(code, start, end) -> dict[str, dict]`：`{ISO 日期: 行}`。
    - `last_close_before(code, date) -> str | None`：`daily` 按 `ts_code`，`end_date` = `date` 前一天，取 `trade_date` 最大的一行的 `close`（字符串）；无行 → `None`。

- [ ] **Step 1: 写失败测试**（假 `urlopen` 记录请求、按 `api_name` 回放响应；假 `monotonic` 只在假 `sleep` 被调用时前进）

```python
class QueryTests(unittest.TestCase):
    def test_posts_token_in_body_and_decodes_decimals(self):
        # 响应 {"code":0,"msg":"","data":{"fields":["ts_code","close"],"items":[["600000.SH",10.03]],"has_more":false}}
        # → [{"ts_code": "600000.SH", "close": Decimal("10.03")}]；请求 URL == API_URL 且不含 token；请求体含 token、api_name、params、fields
    def test_follows_has_more_with_offset(self): ...       # 两页 → 合并；第二次请求 params["offset"] == 第一页行数
    def test_has_more_with_empty_page_fails(self): ...     # 每次都返回 has_more=true 的空页 → 重试用尽后 RequestFailed，消息含 "empty page"
    def test_api_error_never_shows_token(self):
        # 始终返回 {"code":40203,"msg":"没有权限"} → assertRaises(RequestFailed)；str(异常) 与所有 log 行都不含 token，含 "40203"
    def test_retries_transient_failure_with_backoff(self): ...  # 第一次 urlopen 抛 URLError，第二次成功；sleep 调用里出现 5
    def test_rate_limit_spaces_calls(self): ...            # 连续 3 次 query → 假时钟前进总量 >= 2 * 60 / 180

class TokenTests(unittest.TestCase):
    def test_read_token_formats(self):
        # "abc\n"、"﻿token\r\nabc  \r\n"、"token\nabc\n" 都读出 "abc"；空文件 → ValueError
    def test_token_from_prefers_env(self): ...             # env 有值用 env；env 为空白用文件；都没有 → ValueError

class EndpointTests(unittest.TestCase):
    def test_securities_maps_codes_and_applies_changes(self): ...
        # stock_basic L 返回 001872.SZ 19930505；D 返回 600070.SH 20000101/20250430；index_basic 返回 4 个指数
        # → 含 sz000022(1993-05-05..2018-12-26)、sz001872(2018-12-26..)、sh600070(..2025-04-30)、sh000001 INDEX
    def test_trade_dates_iso_sorted(self): ...
    def test_last_close_before_picks_latest_earlier_row(self): ...  # 请求 end_date == "20180101"（date="2018-01-02"）
```

- [ ] **Step 2: 运行确认失败**

Run: `cd tools/ingest && python3 -m unittest test_tushare_client -v`
Expected: FAIL（`ModuleNotFoundError: tushare_client`）

- [ ] **Step 3: 实现 `tushare_client.py`**

限速用固定间隔：记下上次请求的 `monotonic()`，不足 `60 / MAX_CALLS_PER_MINUTE` 秒就 `sleep` 补足。

- [ ] **Step 4: 运行确认通过**

Run: `cd tools/ingest && python3 -m unittest test_tushare_client -v`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add tools/ingest/tushare_client.py tools/ingest/test_tushare_client.py
git commit -m "feat(ingest): stdlib tushare pro HTTP client with rate limit and retry"
```

---

### Task 4: 按日收集 `DayCollector` 与假客户端

**Files:**
- Create: `tools/ingest/tushare_collect.py`
- Create: `tools/ingest/tushare_fixture.py`（假 tushare 客户端，Task 5 复用）
- Test: `tools/ingest/test_tushare_collect.py`

**Interfaces:**
- Consumes: Task 2 的 `suspended_codes`、`merge_day`；Task 3 客户端的方法签名（假客户端实现同一组方法）；`d1_format.day_paths`、`price_to_cents`、`BARS_HEADER`。
- Produces:
  - `read_closes(store: Path, date: str) -> dict[str, int]`：读某日 CSV 的 `code → close`；文件不存在 → `{}`。
  - `class DayCollector`：
    - `__init__(self, client, store: Path, secs: list, *, log=None)`；`secs` 是 `export._scoped` 之后的表。
    - `collect(self, chunk: list[str], todo: set[str]) -> tuple[dict, dict]`：返回值与 `export._collect` 同形——`({date: [D1 行]}, {date: 错误消息})`。
    - `report: dict`，键 `days`（`{date: {"rows","traded","suspend_d","delist_day","inferred"(个数)}}`）、`inferred`（`[[date, code], ...]`）、`lookups`（`[[date, code], ...]`）、`dropped`（`[[date, code], ...]`）。
  - `tushare_fixture.FakeTushare`：内存数据驱动的假客户端，`source = "tushare"`、`source_version = "pro-http-api"`、`changes`；记录每次 `daily`、`last_close_before` 调用，供测试断言。

行为：
- `last_close` 在整个运行（多次 `collect`）里常驻内存。
- 第一次 `collect` 时，用 `client.trade_dates` 往前 30 天找起始日前一个交易日，若库里有它的 CSV 就用 `read_closes` 预置。
- 不在 `todo` 里的日子不取数，只用 `read_closes(store, day)` 更新 `last_close`。
- 每个块对每个在世指数调一次 `client.index_daily(code, chunk[0], chunk[-1])`。
- 每个待取日：`daily`、`suspensions`、`risk_codes` 各一次；`suspended_codes` 里缺收盘价的代码逐个 `last_close_before`，有值则 `price_to_cents` 后存入并记入 `lookups`；再 `merge_day`；用产出行的 `close` 更新 `last_close`。
- `merge_day` 抛 `ValueError` → 记入错误字典并停止本块剩余日子（之后的日子不会被写）；客户端异常（如 `RequestFailed`）直接抛出。

- [ ] **Step 1: 写失败测试**

```python
class CollectTests(unittest.TestCase):
    def test_merges_days_and_reports_counts(self): ...
    def test_last_close_carries_across_chunks(self):
        # 1 月最后一天 sz000001 收 10.00；2 月第一天它没有行 → 停牌行价格 1000 分，且 last_close_before 从未被调用
    def test_first_day_seeds_from_store_previous_day(self):
        # 先用 write_day 写入前一交易日 CSV（sz000001 close 1234）；首日它停牌 → 价格 1234，无查询
    def test_missing_close_is_looked_up_once_and_reported(self):
        # 库为空、首日 sz000001 停牌 → last_close_before 被调一次；report["lookups"] == [[首日, "sz000001"]]；次日仍停牌不再查
    def test_skipped_days_feed_closes_without_fetching(self): ...  # todo 不含第一天 → 该日不调 daily
    def test_merge_error_stops_chunk(self): ...  # 第二天有未知代码 → errors 只含第二天，第三天不取数
```

- [ ] **Step 2: 运行确认失败**

Run: `cd tools/ingest && python3 -m unittest test_tushare_collect -v`
Expected: FAIL（`ModuleNotFoundError`）

- [ ] **Step 3: 实现 `tushare_fixture.py` 与 `tushare_collect.py`**

- [ ] **Step 4: 运行确认通过**

Run: `cd tools/ingest && python3 -m unittest test_tushare_collect -v`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add tools/ingest/tushare_collect.py tools/ingest/tushare_fixture.py tools/ingest/test_tushare_collect.py
git commit -m "feat(ingest): day-by-day tushare collector with last-close relay"
```

---

### Task 5: `export.py` 接入：`--source`、一库一源、证据报告

**Files:**
- Modify: `tools/ingest/export.py`
- Modify: `tools/ingest/make_fixture.py`（`FakeClient` 加 `source = "baostock"`）
- Modify: `tools/ingest/baostock_client.py`（`BaostockClient` 加 `source = "baostock"`）
- Test: `tools/ingest/test_export.py`（补 baostock 侧新行为）、`tools/ingest/test_tushare_export.py`（新建）

**Interfaces:**
- Consumes: `DayCollector`、`FakeTushare`、`TushareClient`、`token_from`、`load_code_changes`、`CODE_CHANGES_PATH`、`TushareError`。
- Produces:
  - 删除常量 `SOURCE`；`_write_chunk` 增加关键字参数 `source`，manifest 的 `source` 取 `client.source`。
  - `_check_store(store: Path, source: str, secs: list) -> None`：已有 manifest 的 `source` 不等于 `source` → `ValueError`，消息含两个来源名和 "new store directory"；已有 `securities.csv` 里的代码不在新的 `secs` 里 → `ValueError`，列出最多 10 个代码。`backfill` 和 `capture` 在 `write_securities` 之前调用它。
  - `backfill`/`capture`：`client.source == "tushare"` 时用一个 `DayCollector`（整个运行共用一个），否则沿用 `_collect`。
  - `write_report(store: Path, report: dict) -> Path`：写 `<store>/ingest-reports/<UTC 时间 YYYYMMDDTHHMMSSZ>-<command>.json`（同名已存在则加 `-2`、`-3`）。`backfill`/`capture` 在 `finally` 里写，成功和失败都写。字段：`schema "ingest-report/1"`、`source`、`source_version`、`command`、`start`、`end`、`started_at`、`finished_at`、`status`（`"ok"`/`"failed"`）、`error`（失败时为异常消息，否则 `null`）、`written`、`skipped`、`code_changes`（`[[old, new, date], ...]`，baostock 为 `[]`）、以及 `DayCollector.report` 的四个键（baostock 时 `days` 只有 `rows`，其余为空表）。
  - CLI：两个子命令都加必填 `--source {baostock,tushare}` 和可选 `--token-file PATH`。tushare 分支：`TushareClient(token_from(os.environ, args.token_file), load_code_changes(CODE_CHANGES_PATH), log=stderr_log)`。`main` 的 `except` 加上 `TushareError`；缺 token 的 `ValueError` 返回 1 并打印 `error: ...`。
  - 模块文档字符串更新为新的命令行（含 `--source`）和 token 说明。

- [ ] **Step 1: 写失败测试**

```python
# test_export.py（baostock 侧）
    def test_manifest_source_comes_from_client(self): ...         # FakeClient 回补后 manifest["source"] == "baostock"
    def test_store_with_other_source_is_refused(self): ...        # 先 baostock 回补一天，再用 FakeTushare 回补 → ValueError 含 "baostock"
    def test_vanished_security_is_refused(self): ...              # securities.csv 预置一个 FakeClient 没有的代码 → ValueError 含该代码
    def test_report_written_on_success_and_failure(self): ...     # 成功一次 status "ok"；覆盖一天为坏价格再跑 → status "failed"、error 含代码

# test_tushare_export.py
class TushareExportTests(unittest.TestCase):
    def test_backfill_writes_days_securities_and_report(self):
        # FakeTushare 两个月的数据，含一个换代码和一个退市日 → 每天 manifest source "tushare"、source_version "pro-http-api"；
        # securities.csv 有旧代码（delist = 换代码日）；报告 days/inferred/dropped/code_changes 与数据一致；调用 assert_calendar_invariant
    def test_resume_skips_days_and_reads_closes_from_store(self): ...  # 第二次运行不再调 daily，written 为空
    def test_capture_one_day(self): ...                                # basis 规则与 baostock 相同
class CliTests(unittest.TestCase):
    def test_source_is_required(self): ...                 # main(["backfill", "--store", d, "--start", ..., "--end", ...]) → SystemExit(2)
    def test_tushare_without_token_fails_cleanly(self): ...  # 清空 TUSHARE_TOKEN、不给 --token-file → 返回 1，stderr 含 "no tushare token"
```

`assert_calendar_invariant` 从 `test_export` 导入。

- [ ] **Step 2: 运行确认失败**

Run: `cd /Users/pan/Desktop/self-evolve/evolving-alpha-e0 && npm run test:py`
Expected: FAIL（新测试失败；原有测试此时仍通过）

- [ ] **Step 3: 按 Interfaces 修改 `export.py`、`make_fixture.py`、`baostock_client.py`**

- [ ] **Step 4: 运行确认全部通过**

Run: `npm run test:py`
Expected: PASS（全部 Python 测试，含原有 `test_export`、`test_d1_format`、`test_retry`）

- [ ] **Step 5: 提交**

```bash
git add tools/ingest/export.py tools/ingest/make_fixture.py tools/ingest/baostock_client.py tools/ingest/test_export.py tools/ingest/test_tushare_export.py
git commit -m "feat(ingest): export --source tushare, one source per store, run reports"
```

---

### Task 6: 认证模板按来源填写

**Files:**
- Modify: `docs/data-certification/d1-certification.md`

内容（设计"证据"一节）：
- 第 1 节"Data source and version"一行改为二选一填写：baostock `0.9.4`（原文保留）或 tushare pro HTTP API（`source_version` `pro-http-api`；`daily` 不复权、`suspend_d`、`stock_st`、`index_daily`；日历 `trade_cal` SSE；证券表 `stock_basic` L/D/P 加 `index_basic`，换代码来自 `tools/ingest/tushare_code_changes.csv`）。
- 第 2 节证据 1 按来源指向 `tools/ingest/SPIKE.md` 或 `tools/ingest/SPIKE-tushare.md`（2026-12-04）；新增一条证据：`<store>/ingest-reports/` 里各次运行报告，填写停牌三类合计、推断停牌个数、按代码查收盘价的次数，并说明推断停牌的抽查结论。
- 第 3 节已知局限中，风险警示一条按来源写（tushare 来自 `stock_st` 日名单）；新增 tushare 专属三条：推断停牌（数据源没有停牌记录、按"在世却无行"补的停牌行）；换代码（三起，新代码自换代码日起算上市，头 5 个交易日按新股排除、特征窗口重新累计）；成交额精度到元（末两位分恒为 0）。

- [ ] **Step 1: 改模板**
- [ ] **Step 2: 自查**：`grep -n "tushare" docs/data-certification/d1-certification.md` 能看到上面每一处；"Status: TEMPLATE" 与签字区不变。
- [ ] **Step 3: 提交**

```bash
git add docs/data-certification/d1-certification.md
git commit -m "docs: D1 certification template covers the tushare source"
```

---

### Task 7: 全量测试与真接口小样冒烟

**Files:** 无代码改动；冒烟库放在会话 scratchpad，不进仓库。

- [ ] **Step 1: 全部测试**

Run: `cd /Users/pan/Desktop/self-evolve/evolving-alpha-e0 && npm run test:py && npm test`
Expected: 两者都 PASS。

- [ ] **Step 2: 真接口冒烟（需要 token；用 `--token-file ~/tk.csv`，所有者已允许读取）**

两段各写一个新的临时库：
- 2018-12-19..2018-12-27（覆盖 000022→001872 换代码与其停牌空档）
- 2025-04-28..2025-05-06（覆盖 2025-04-30 四只股票的退市日）

```bash
python3 tools/ingest/export.py backfill --source tushare --token-file ~/tk.csv --store <scratch>/smoke-2018 --start 2018-12-19 --end 2018-12-27
npm run validate-store -- --store <scratch>/smoke-2018
```

Expected：
- `validate-store` 输出 `missing rows: 0 across 0 days`，无异常。
- 2018 报告里 `sz000022` 在 12-21、12-24、12-25 为推断停牌，12-26 计入 `delist_day`；`sz001872` 在 12-26 起为交易行；`dropped` 含 12-19、12-20 的 `sz001872`。
- 2025 报告里 2025-04-30 的 `delist_day` 含 `sh600070`、`sh600811`、`sz000040`、`sz300117`。
- 抽 2025-04-28 任意三只股票，库里的 `close`（分）等于 tushare `daily` 原值 ×100。

- [ ] **Step 3: 记录**：把两段冒烟的命令、`validate-store` 输出摘要写进 `tools/ingest/SPIKE-tushare.md` 末尾新小节 "Smoke run (client)"，提交：

```bash
git add tools/ingest/SPIKE-tushare.md
git commit -m "docs: record tushare client smoke runs"
```
