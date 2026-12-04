# D1 日线回补改用 tushare pro：设计

状态：所有者已批准（2026-12-04）；实施计划 `docs/superpowers/plans/2026-12-04-tushare-d1-source.md`
依据：决定 3（`docs/superpowers/advisor-2026-11-28.md`）；侦察记录 `tools/ingest/SPIKE-tushare.md`。

## 为什么

baostock 因并发被列入黑名单，D1 库里一天行情都没有，D1 认证和后面所有签字都卡在这里。所有者已买 tushare 3000 积分档（2026-12-04）。目标：用 tushare 回补 2018-01-02 起的日线，写出与现有 D1 格式逐字节同构的库，交给现有的 `validate-store`、`cross-check` 和 D1 认证流程。

**非目标：** 不改 D1 磁盘格式和 Node 侧加载、校验逻辑；不做分钟线、公告、题材；不用复权因子和涨跌停价接口（D1 不存这两项；涨跌停价核对以后单独做）；不删除 baostock 路径（解封后做交叉核对用）。

**反目标：** 同一只股票在同一天出现两次；把"没有数据"悄悄写成"停牌"而不留记录；一个库里混用两个数据源；token 出现在日志、报错或仓库里。

## 做法

考虑过三种：
1. **tushare 客户端仿 baostock 的"按票取"接口，`export.py` 不动。** 按票取全市场每月要几千次调用，全量超过 50 万次，不可行。
2. **按交易日取，新写一个合并模块，把一天的 tushare 数据拼成 baostock 形状的原始行，复用现有 `normalize_k_row` / `write_day`。**（采用）单位换算和停牌补行都集中在一个可单测的纯函数里，写盘、日历不变量、断点续跑全部沿用。
3. 引入 tushare 官方 SDK。它带 pandas 等依赖，且我们只需要一个 HTTP POST；不采用，改用标准库 `urllib`（带超时，吸取 akshare 无超时挂死的教训）。

## 设计

**模块**
- `tools/ingest/tushare_client.py`：HTTP 调用（`https://api.tushare.pro`，30 秒超时，`parse_float=Decimal`），客户端限速每分钟不超过 180 次，按 `has_more` 翻页，失败重试沿用 `retry.call_with_retry`（退避改长，适应按分钟的限流）。token 只从 `TUSHARE_TOKEN` 或命令行 `--token-file` 读取，任何报错和日志里都不带 token。
- `tools/ingest/tushare_day.py`：纯函数 `merge_day(...)`，输入一天的 `daily`、`suspend_d`、`stock_st`、指数行、证券表、换代码表和"上一收盘价"，输出 baostock 形状的原始行（交给 `normalize_k_row`）和本日分类计数。
- `export.py`：`backfill` / `capture` 加 `--source {baostock,tushare}`（必填）；tushare 走按日收集，baostock 路径行为不变。

**每日规则（来自侦察）**
- 有 `daily` 行 → 正常交易行；成交量 ×100（手→股），成交额 ×100000（千元→分）；股票价格必须是整分。
- 在世（`list_date ≤ 当日 ≤ delist_date`）但没有 `daily` 行 → 停牌行（五个价格 = 上一收盘价，量额 0）。来源分三类计数：`suspend_d` 有 S 记录、退市当日、两者皆无（"推断停牌"）。侦察显示第三类是暂停上市期和 2017 年起的长期停牌。
- 同一天既有 `daily` 行又有不带时段的 S 记录 → 该日报错。带时段的盘中停牌有 `daily` 行，按交易处理。
- 风险警示：股票当日在 `stock_st` 名单里为 1，否则为 0；指数留空（与现有夹具里 baostock 指数行的写法一致）。
- 四个指数用 `index_daily`，上市日期用 `index_basic`；交易日缺指数行 → 报错。

**换代码**
- 换代码表 `tools/ingest/tushare_code_changes.csv`（`old_code,new_code,change_date`，代码用 D1 格式）。预扫描 2018 年以来共三起，逐日核对过旧代码的每一行都与新代码同日的行完全相同：`sz000022,sz001872,2018-12-26`、`sz000043,sz001914,2019-12-16`、`sz300114,sz302132,2025-02-17`。换代码日 = 旧代码最后一行之后新代码第一次有行的交易日，三起都等于 baostock 给旧代码的退市日。回补时：旧代码进证券表（上市日 = 新代码在 `stock_basic` 里的原始上市日，退市日 = 换代码日）；新代码上市日改为换代码日，换代码日之前的重复行先核对与旧代码逐字段相同（不同则报错）再丢弃。
- 代价：新代码在换代码后前 5 个交易日会被现有规则当作新股排除，特征的历史窗口从换代码日重新累计。这是保守的，写进认证的已知局限。
- 两道防线，任何一道触发都让当天失败并点名代码：(a) 两个代码同日 OHLC、量、额完全相同（换代码表漏了）；(b) `daily` 里出现证券表和换代码表都没有的代码，或库里已有的代码从 `stock_basic` 里消失且不在换代码表里。

**上一收盘价**：按日顺序在内存里接力；第一天先读库里前一交易日的 CSV，仍缺的代码再按代码查一次 `daily`（截止前一日）；都没有 → 报错。

**一库一源**：库里已有其他来源的 manifest 时拒绝写入。tushare 回补写进新目录（不和现有 `market-store` 里 baostock 留下的证券表混）。

**证据**：每次运行在 `<store>/ingest-reports/` 写一份 JSON：每天的行数和三类停牌计数、全部推断停牌的（代码、日期）、应用了哪些换代码。Node 加载器不读这个目录。认证模板改为按来源填写，并加上 tushare 的侦察记录和已知局限（推断停牌、换代码、成交额精度到元）。

**测试**：`merge_day` 单测覆盖上面每条规则和每个报错；HTTP 层用假 `urlopen` 测翻页、错误码、限速、token 不外泄；`export` 用假客户端测断点续跑、上一收盘价接力、一库一源。全部不联网。

## 留给实现者

日志措辞、报告 JSON 的具体字段名、限速的实现方式（固定间隔即可）、翻页参数（`offset`/`limit`）。
