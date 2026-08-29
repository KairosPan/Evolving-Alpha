# youzi_mcp/market.py — youzi-market MCP server(transport 壳,最薄;逻辑在 market_core)。
# 启动:YOUZI_SNAPSHOT=<snap_dir> [YOUZI_AS_OF=YYYY-MM-DD] PYTHONPATH=<repo> \
#          python -m youzi_mcp.market
from __future__ import annotations

import json
import os
from datetime import date as Date

from mcp.server.mcpserver import MCPServer

from youzi.data.cache import PITStore
from youzi.data.snapshot_source import SnapshotMissingError, SnapshotSource
from youzi_mcp import market_core as core

mcp = MCPServer("youzi-market")

_ROOT = os.environ.get("YOUZI_SNAPSHOT", "")

# 会话级数据上界:**进程启动时一次性读定**,模型没有任何工具可以改它。
# 格式非法直接在 import 期炸掉——桥在 dsh initialize 阶段就被拉起,配错会在会话
# 启动时立刻暴露,而不是等决策跑到一半。
_AS_OF = core.resolve_as_of(os.environ.get("YOUZI_AS_OF"))


def _source() -> SnapshotSource:
    if not _ROOT:
        raise SnapshotMissingError("未设 YOUZI_SNAPSHOT(PIT 快照目录)")
    return SnapshotSource(PITStore(_ROOT))


def _days() -> list[Date]:
    return core.available_days(_ROOT) if _ROOT else []


def _day(day: str) -> Date:
    if not day and not _days():
        raise SnapshotMissingError(f"快照 {_ROOT or '(未设)'} 无任何交易日数据")
    return core.resolve_day(day, _days(), _AS_OF)


def _j(payload: dict) -> str:
    return json.dumps(payload, ensure_ascii=False, default=str)


def _err(msg: str) -> str:
    avail = _days()
    rng = f"{avail[0]}..{avail[-1]}(共 {len(avail)} 个交易日)" if avail else "无"
    out = {"error": msg, "snapshot_days": rng}
    if _AS_OF is not None:
        out["as_of"] = _AS_OF.isoformat()
    return _j(out)


@mcp.tool()
def ping() -> str:
    """连通性测试:返回 youzi-market 服务状态、快照覆盖范围与本会话数据上界。"""
    avail = _days()
    return _j({
        "status": "ok", "server": "youzi-market", "markets": list(core.KNOWN_MARKETS),
        "snapshot": _ROOT or None,
        "days": f"{avail[0]}..{avail[-1]}" if avail else None,
        "n_days": len(avail),
        # 会话上界一眼可见:审计时不必去翻是谁用什么 env 起的进程
        "as_of": _AS_OF.isoformat() if _AS_OF else None,
    })


@mcp.tool()
def market_brief(day: str = "", market: str = "cn") -> str:
    """盘面简报:涨停/炸板/跌停计数、炸板率、最高板、连板梯队。

    数据为 PIT 快照、经防火墙(≤day)。day 格式 YYYY-MM-DD,留空=上界内最新交易日。
    market 默认 cn(us/crypto 为预留槽位,尚未接入)。
    """
    if (e := core.market_error(market)) is not None:
        return _err(e)
    try:
        return _j(core.market_brief(_source(), _day(day)))
    except SnapshotMissingError as exc:
        return _err(str(exc))
    except core.AsOfViolation as exc:
        return _err(str(exc))
    except ValueError as exc:
        return _err(f"参数错误:{exc}")


@mcp.tool()
def candidates(day: str = "", market: str = "cn", min_boards: int = 1) -> str:
    """当日涨停候选池(代码/名称/连板数/行业/封单),按连板数降序。

    day 留空=上界内最新交易日;min_boards 过滤最低连板数。market 默认 cn(其余为预留槽位)。
    """
    if (e := core.market_error(market)) is not None:
        return _err(e)
    try:
        return _j(core.candidates(_source(), _day(day), min_boards=min_boards))
    except SnapshotMissingError as exc:
        return _err(str(exc))
    except core.AsOfViolation as exc:
        return _err(str(exc))
    except ValueError as exc:
        return _err(f"参数错误:{exc}")


@mcp.tool()
def get_bars(symbol: str, start: str, end: str) -> str:
    """日 K 线(OHLCV)。symbol 形如 'cn:600519'(无前缀默认 cn;前缀是未来市场的槽位)。

    start/end 格式 YYYY-MM-DD(end 不可越过本会话上界;start 可任意早)。
    注意:价格为 qfq 前复权(采集时点基准),仅比值安全。
    """
    market, code = core.parse_symbol(symbol)
    if (e := core.market_error(market)) is not None:
        return _err(e)
    if (e := core.validate_cn_code(code)) is not None:
        return _err(e)
    try:
        s, e2 = Date.fromisoformat(start), Date.fromisoformat(end)
        core.check_end(e2, _AS_OF)
        return _j(core.bars(_source(), code, s, e2))
    except SnapshotMissingError as exc:
        return _err(str(exc))
    except core.AsOfViolation as exc:
        return _err(str(exc))
    except ValueError as exc:
        return _err(f"参数错误:{exc}")


if __name__ == "__main__":
    mcp.run()
