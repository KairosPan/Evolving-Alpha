# youzi_mcp/market_core.py — youzi-market 桥的纯逻辑层(零 MCP 依赖,离线可测)。
# market 槽位:v1 只接 cn;其它市场值诚实报未接入(槽位在,机器不在——见 specs/2026-08-26)。
from __future__ import annotations

import re
from datetime import date as Date
from pathlib import Path

from youzi.data.snapshot_source import SnapshotMissingError
from youzi.data.source import GuardedSource
from youzi.replay.firewall import AsOfGuard
from youzi.universe.universe import build_universe

KNOWN_MARKETS = ("cn",)
_CN_CODE = re.compile(r"^\d{6}$")
_MAX_CANDIDATES = 80


class AsOfViolation(ValueError):
    """工具参数显式越过会话上界 `YOUZI_AS_OF`。

    **诚实报错,不静默钳制**:悄悄把 day 改成上界,模型拿到的是一份日期与它
    所请求的不同的数据,却毫不知情——那比拒绝更危险。错误文案里带上 as_of,
    让越界在审计里一眼可见。
    """


def market_error(market: str) -> str | None:
    """market 槽位守卫:未接入的市场给明确指引,不臆造数据。"""
    if market not in KNOWN_MARKETS:
        return (f"市场 '{market}' 尚未接入(当前仅 cn;us/crypto 槽位已留,"
                "接入 checklist 见 docs/superpowers/specs/2026-08-26-youzi-market-framework.md)")
    return None


def parse_symbol(symbol: str) -> tuple[str, str]:
    """'cn:600519' → ('cn','600519');无前缀默认 cn(前缀是留给未来市场的槽位)。"""
    s = str(symbol).strip()
    market, sep, code = s.partition(":")
    if not sep:
        return "cn", s
    return market, code


def validate_cn_code(code: str) -> str | None:
    """模型可控输入,进任何取数路径前先验(6 位数字)。"""
    if not _CN_CODE.match(code):
        return f"非法 cn 代码 '{code}'(须 6 位数字)"
    return None


def available_days(snapshot_root: str) -> list[Date]:
    """快照里有 zt 池的交易日(YYYYMMDD.parquet 文件名),升序。"""
    days: list[Date] = []
    for p in sorted(Path(snapshot_root).glob("zt/*.parquet")):
        stem = p.stem
        try:
            days.append(Date(int(stem[:4]), int(stem[4:6]), int(stem[6:8])))
        except ValueError:
            continue
    return days


def resolve_as_of(raw: str | None) -> Date | None:
    """`YOUZI_AS_OF` → 会话级数据上界(带外注入,模型改不动)。

    未设(交互 / web profile 场景)→ None,行为不变:快照自身即上界。
    设了但格式非法 → **抛错**。一个读不懂的上界比没有上界更危险:静默忽略
    等于在以为有防火墙的时候悄悄把它拆了。
    """
    s = (raw or "").strip()
    if not s:
        return None
    try:
        return Date.fromisoformat(s)
    except ValueError:
        raise ValueError(f"YOUZI_AS_OF 格式非法: {raw!r}(须 YYYY-MM-DD)") from None


def resolve_day(day: str, available: list[Date], as_of: Date | None) -> Date:
    """工具参数 `day` → 交易日,并施加会话上界。

    - 显式 `day` > as_of → `AsOfViolation`;
    - `day` 留空 → **上界内最新的快照交易日**(as_of 未设时即快照最新日)。
      不写成 `min(快照最新日, as_of)`:as_of 落在周末或非交易日时,min 会返回
      一个根本没有数据的日期,把"上界"变成"空结果"。
    """
    if day:
        d = Date.fromisoformat(day)
        if as_of is not None and d > as_of:
            raise AsOfViolation(
                f"请求日 {d.isoformat()} 越过本会话数据上界 as_of={as_of.isoformat()};"
                "决策时刻只能看 ≤as_of 的信息")
        return d
    usable = [d for d in available if as_of is None or d <= as_of]
    if not usable:
        bound = f"(上界 as_of={as_of.isoformat()})" if as_of is not None else ""
        raise SnapshotMissingError(f"快照在上界内无任何交易日数据{bound}")
    return usable[-1]


def check_end(end: Date, as_of: Date | None) -> None:
    """K 线窗口右端的上界校验。

    只守 `end`,`start` 任意早——与 `GuardedSource.daily_ohlcv` 的语义一致
    (历史窗口本就该能往回拉,越界的只有未来那一侧)。
    """
    if as_of is not None and end > as_of:
        raise AsOfViolation(
            f"K 线 end={end.isoformat()} 越过本会话数据上界 as_of={as_of.isoformat()};"
            "start 可任意早,end 不可越界")


def market_brief(source, day: Date) -> dict:
    """当日盘面简报——全部取数经 GuardedSource(as_of=day),≤day 之外结构上够不到。"""
    gs = GuardedSource(source, AsOfGuard(day))
    uni = build_universe(gs, day)
    ups = uni.by_status("limit_up")
    blows = uni.by_status("blowup")
    downs = uni.by_status("limit_down")
    boards = [s.boards for s in ups if s.boards]
    tiers: dict[int, list[str]] = {}
    for s in ups:
        if s.boards and s.boards >= 2:
            tiers.setdefault(s.boards, []).append(s.name)
    n_up, n_blow = len(ups), len(blows)
    return {
        "market": "cn",
        "day": day.isoformat(),
        "limit_up_count": n_up,
        "blowup_count": n_blow,
        "limit_down_count": len(downs),
        "blowup_rate": round(n_blow / (n_up + n_blow), 3) if n_up + n_blow else None,
        "max_board_height": max(boards) if boards else None,
        "echelon": [{"boards": b, "count": len(ns), "names": ns[:5]}
                    for b, ns in sorted(tiers.items(), reverse=True)],
    }


def candidates(source, day: Date, min_boards: int = 1) -> dict:
    """当日涨停候选(按连板数降序)。boards 缺失诚实 None,min_boards>1 时不臆造为 0 保留。"""
    gs = GuardedSource(source, AsOfGuard(day))
    uni = build_universe(gs, day)
    ups = uni.by_status("limit_up")
    if min_boards > 1:
        ups = [s for s in ups if (s.boards or 0) >= min_boards]
    rows = sorted(ups, key=lambda s: -(s.boards or 0))
    return {
        "market": "cn",
        "day": day.isoformat(),
        "count": len(rows),
        "truncated": len(rows) > _MAX_CANDIDATES,
        "candidates": [{
            "code": s.code, "name": s.name, "boards": s.boards,
            "industry": s.industry, "pct": s.pct,
            "seal_amount": s.seal_amount, "first_seal_time": s.first_seal_time,
        } for s in rows[:_MAX_CANDIDATES]],
    }


def bars(source, code: str, start: Date, end: Date) -> dict:
    """日 K(经 GuardedSource,as_of=end)。空结果是诚实空(停牌/退市/未捕获),不伪造。"""
    gs = GuardedSource(source, AsOfGuard(end))
    df = gs.daily_ohlcv(code, start, end)
    rows = [{"date": str(r["date"]), "open": r["open"], "high": r["high"],
             "low": r["low"], "close": r["close"], "volume": r["volume"]}
            for _, r in df.iterrows()]
    out = {
        "market": "cn",
        "symbol": f"cn:{code}",
        "start": start.isoformat(),
        "end": end.isoformat(),
        "n": len(rows),
        "bars": rows,
        "adjust_note": "qfq 前复权、基准=采集时点;仅比值安全(ratio-only-safe),勿当绝对历史价",
    }
    if not rows:
        out["note"] = "无数据:停牌/退市/或快照未捕获该代码(诚实空,非零)"
    return out
