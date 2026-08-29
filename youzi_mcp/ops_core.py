# youzi_mcp/ops_core.py — 冻结账户上下文的读模型(纯函数、零 MCP 依赖、离线可测)。
#
# **不连 live.db**(R2 + 最小攻击面):桥读的是 `LiveDecisionService.run()` 冻结下来
# 的那一份 JSON 快照。决策与 adopt 校验因此看到**同一个世界**——决策时说"现金够",
# 采纳时就不会因为账户在这几秒里被动过而翻脸。
from __future__ import annotations

import json
from pathlib import Path


class AccountContextMissing(RuntimeError):
    """冻结账户上下文不可读(未注入 / 文件缺失 / 内容损坏)——大声失败。

    降级成"当作空账户"会让模型在一个不存在的资金面上做计划,比拒答危险得多。
    """


def load_account_context(path: str | None) -> dict:
    """读 `YOUZI_ACCOUNT_CTX` 指向的冻结上下文。任何读不到都是 AccountContextMissing。"""
    if not path:
        raise AccountContextMissing(
            "未注入 YOUZI_ACCOUNT_CTX(冻结账户上下文文件路径)")
    p = Path(path)
    if not p.is_file():
        raise AccountContextMissing(f"冻结账户上下文文件不存在: {p}")
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as e:
        raise AccountContextMissing(f"冻结账户上下文损坏({p}): {e}") from e
    if not isinstance(data, dict):
        raise AccountContextMissing(f"冻结账户上下文顶层非对象({p})")
    return data


def account_view(ctx: dict) -> dict:
    """冻结上下文 → 给模型的账户投影。

    `cash_meaning` 是本投影里最要紧的一个字段:账户没有基线快照时,`cash` 只是
    **成交流水的净变动**而非可用资金。不标口径就把净变动递给模型,它会当成
    购买力去排计划——这正是 `check_candidate` 在同一情形下判 `unknown` 而非 `ok`
    的原因,两侧口径必须一致。
    """
    positions = ctx.get("positions") or {}
    absolute = bool(ctx.get("is_absolute_cash"))
    return {
        "account_id": ctx.get("account_id"),
        "frozen_at": ctx.get("as_of"),           # 账务时间轴(成交登记时刻),非行情 as_of
        "cash": ctx.get("cash"),
        "is_absolute_cash": absolute,
        "cash_meaning": ("绝对可用现金" if absolute else
                         "仅为成交流水净变动(账户无基线快照),**不是可用资金**,"
                         "不可据此判断买得起买不起"),
        "positions": [
            {"code": code, "qty": (p or {}).get("qty"), "avg_cost": (p or {}).get("avg_cost")}
            for code, p in sorted(positions.items())
        ],
        "n_positions": len(positions),
        "realized_pnl": ctx.get("realized_pnl"),
        "n_fills": ctx.get("n_fills"),
        "baseline_as_of": ctx.get("baseline_as_of"),
        "baseline_source": ctx.get("baseline_source"),
        "anomalies": list(ctx.get("anomalies") or []),
        "note": "只读冻结快照;下单与回报成交全程由人在 youzi_web 完成,本桥无写工具",
    }
