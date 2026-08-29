# youzi_mcp/ops.py — youzi-ops MCP server(冻结账户上下文桥;逻辑在 ops_core)。
# 启动:YOUZI_ACCOUNT_CTX=<冻结上下文 json 路径> PYTHONPATH=<repo> python -m youzi_mcp.ops
#
# 纪律:**零写工具**。confirm / record_fill / open_account 这些钱路径端点一个都不在
# 这里——它们只存在于 youzi_web 的表单与 API,由人操作。桥也不连 live.db:
# 只读 run() 冻结下来的那一份 JSON(R2:真相不进 dsh 侧)。
from __future__ import annotations

import json
import os

from mcp.server.mcpserver import MCPServer

from youzi_mcp import ops_core as core

mcp = MCPServer("youzi-ops")

_CTX_PATH = os.environ.get("YOUZI_ACCOUNT_CTX", "")


def _j(payload) -> str:
    return json.dumps(payload, ensure_ascii=False, default=str)


@mcp.tool()
def ping() -> str:
    """连通性测试:返回 youzi-ops 服务状态与冻结账户上下文是否可读。"""
    try:
        ctx = core.load_account_context(_CTX_PATH)
    except core.AccountContextMissing as exc:
        return _j({"status": "degraded", "server": "youzi-ops", "error": str(exc)})
    return _j({"status": "ok", "server": "youzi-ops",
               "account_id": ctx.get("account_id"), "frozen_at": ctx.get("as_of"),
               "writable": False})


@mcp.tool()
def account() -> str:
    """本次决策的**冻结**账户上下文:现金与其口径、持仓、已实现盈亏、异常提示。

    这是决策时刻的快照,不是实时账户;采纳校验读的是同一份,两边看到同一个世界。
    注意 cash_meaning:账户无基线快照时 cash 只是净变动,不能当购买力用。
    """
    try:
        return _j(core.account_view(core.load_account_context(_CTX_PATH)))
    except core.AccountContextMissing as exc:
        return _j({"error": str(exc)})


if __name__ == "__main__":
    mcp.run()
