# youzi_mcp/harness.py — youzi-harness MCP server(H 只读投影桥;逻辑在 harness_core)。
# 启动:YOUZI_STRATEGY=seed|snapshot:N [YOUZI_SEEDS=<dir>] [YOUZI_HARNESS_SNAPSHOTS=<dir>] \
#          PYTHONPATH=<repo> python -m youzi_mcp.harness
#
# 纪律:**全只读**。9 个 meta-tool 一个都不暴露——改打法只能经 Refiner 走 EditLog,
# 决策中的 agent 没有任何途径编辑自己的 H(不变量②观测/编辑边界的桥侧延伸)。
from __future__ import annotations

import json
import os
from pathlib import Path

from mcp.server.mcpserver import MCPServer

from youzi.config import PROJECT_ROOT
from youzi.harness.snapshot import SnapshotStore
from youzi_mcp import harness_core as core

mcp = MCPServer("youzi-harness")

_STRATEGY = os.environ.get("YOUZI_STRATEGY", core.SEED_VERSION)
_SEEDS = Path(os.environ.get("YOUZI_SEEDS") or (PROJECT_ROOT / "seeds"))
_SNAP_DIR = os.environ.get("YOUZI_HARNESS_SNAPSHOTS")

# H 版本由 env 带外钉死,**进程启动时载入一次**:agent 没有换版本的工具,
# 故桥里这份 H 在整个会话内不会漂,且其 ref 与 AgentRun.harness_snapshot_ref 同源。
#
# ⚠ 边界(别把它读成比实际更强的保证):同一个 ref 字符串只保证**版本标识**一致,
# 不保证**内容**一致——`seed` 指哪个目录取决于 YOUZI_SEEDS。装配方(见
# youzi_web.api.dsh_factories)必须把桥指到 service 实际用的那个种子目录,
# 否则两份都自称 "seed" 的 H 可以内容不同而全程零报错。
# 载入失败直接在 import 期炸掉(桥在 dsh initialize 阶段被拉起,配错立刻暴露)。
_H, _REF = core.load_strategy(
    _STRATEGY, seeds_dir=_SEEDS,
    snapshot_store=SnapshotStore(Path(_SNAP_DIR)) if _SNAP_DIR else None)


def _j(payload) -> str:
    return json.dumps(payload, ensure_ascii=False, default=str)


@mcp.tool()
def ping() -> str:
    """连通性测试:返回 youzi-harness 服务状态与本会话钉死的 H 版本、规模。"""
    return _j({
        "status": "ok", "server": "youzi-harness",
        "strategy": _REF,                       # 本会话的 H 版本(模型改不动)
        "n_skills": len(_H.skills.all()),
        "n_active": len(_H.skills.by_status("active")),
        "n_lessons": len(_H.memory.all()),
        "phases": [p.phase for p in _H.cycle.phases],
    })


@mcp.tool()
def skills(phase: str = "", status: str = "") -> str:
    """模式库(技能)清单:触发/买点/卖止/禁忌 + 实战战绩。

    phase 留空=全部相位;status 留空=全部状态(active/incubating/dormant/retired)。
    战绩里的 expectancy 语义为 advantage(相对池基线的超额),非绝对收益。
    """
    return _j({"strategy": _REF,
               "skills": core.skills_view(_H, phase or None, status or None)})


@mcp.tool()
def doctrine() -> str:
    """作战 doctrine:纪律红线(immutable,不可改)+ 按相位的可变条目。"""
    return _j({"strategy": _REF, **core.doctrine_view(_H)})


@mcp.tool()
def memory() -> str:
    """复盘记忆:口诀/失败签名/成功案例,按 importance 权重降序。"""
    return _j({"strategy": _REF, "lessons": core.memory_view(_H)})


@mcp.tool()
def cycle() -> str:
    """情绪周期状态机:7 个 canonical 相位的观察特征与转移信号。"""
    return _j({"strategy": _REF, "phases": core.cycle_view(_H)})


@mcp.tool()
def lens(phase: str) -> str:
    """相位透镜:该相位下**实际会被注入系统提示**的选集(预算内技能+试验位+记忆)。

    所见即注入——与 agent 的 select_for_prompt 同一函数,不是另一套近似展示。
    """
    if not phase:
        return _j({"error": "phase 不可为空",
                   "known_phases": [p.phase for p in _H.cycle.phases]})
    return _j({"strategy": _REF, **core.lens_view(_H, phase)})


if __name__ == "__main__":
    mcp.run()
