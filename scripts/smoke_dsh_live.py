#!/usr/bin/env python
"""真机 E2E:一次 live 决策跑在 headless dsh session 里(手动脚本,CI 永不跑)。

    DEEPSEEK_API_KEY=sk-... YOUZI_SNAPSHOT=data/snap_0526_0612 \
        .venv/bin/python scripts/smoke_dsh_live.py 20260605 [account_id]

干什么:用真 SDK + 真组合文件 + 三只真桥跑一次 `LiveDecisionService.run(engine='dsh')`,
落进一个**临时** live.db(不碰用户账本),打印决策、engine、session_ref,并顺手
核对 session 日志是否真落到了 session_ref 指的地方。

为什么要有它:离线测试用 FakeTransport 顶掉了整个 dsh 运行时——它测得了编排、
env 注入、解析兜底,**测不了** SDK API 有没有漂、组合文件还能不能起、桥进程在真
runtime 下拿不拿得到 env。SDK 仍是 rc 版,这个脚本就是漂移警报器。

无 key 也想验一部分?`docs/findings/2026-08-29-w2-recon.md` 记了本机假上游(SSE
回声 + 请求体截获)的手法,能在不花钱的前提下回答"模型现在能看到什么工具"。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
from datetime import date as Date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from youzi.application.live_decision import LiveDecisionService      # noqa: E402
from youzi.store.account_repo import AccountRepo                     # noqa: E402
from youzi.store.agent_run_repo import AgentRunRepository            # noqa: E402
from youzi.store.db import connect                                   # noqa: E402
from youzi.store.ops_repo import OpsRepository                       # noqa: E402
from youzi_web.api import dsh_available, dsh_cordis_path, dsh_factories  # noqa: E402


def _parse_day(s: str) -> Date:
    return Date(int(s[:4]), int(s[4:6]), int(s[6:8]))


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    day = _parse_day(sys.argv[1])
    account_id = sys.argv[2] if len(sys.argv) > 2 else "smoke"

    if not os.environ.get("DEEPSEEK_API_KEY"):
        print("✗ 未设 DEEPSEEK_API_KEY —— 真机 E2E 需要真 key(本脚本会真的花钱)")
        return 2
    snap = os.environ.get("YOUZI_SNAPSHOT")
    if not snap:
        print("✗ 未设 YOUZI_SNAPSHOT —— 请指向 PIT 快照目录(否则会走 akshare 实时取数)")
        return 2
    if not dsh_available():
        print(f"✗ dsh 臂未装配:组合文件={dsh_cordis_path()}(存在={dsh_cordis_path().is_file()});"
              " SDK 装法 uv pip install --prerelease=allow deepseek-harness-sdk")
        return 2

    print(f"· 组合文件 {dsh_cordis_path()}")
    print(f"· 快照 {snap} · 决策日 {day} · 账户 {account_id}")

    # 临时库:真机冒烟不往用户账本里写东西
    with tempfile.TemporaryDirectory() as tmp:
        conn = connect(Path(tmp) / "smoke.db")
        from youzi.data.cache import PITStore
        from youzi.data.snapshot_source import SnapshotSource
        from youzi.llm.client import DeepSeekClient

        svc = LiveDecisionService(
            source=SnapshotSource(PITStore(snap)), llm=DeepSeekClient(),
            agent_runs=AgentRunRepository(conn), accounts=AccountRepo(conn),
            ops=OpsRepository(conn), agent_factories=dsh_factories())
        svc.open_account(account_id=account_id, cash=200_000.0)

        print("· 跑 dsh 臂(会起 dsh 子进程 + 三只桥,可能要一两分钟)……")
        run = svc.run(day, "seed", account_id, engine="dsh")

    print(f"\nstatus      = {run.status}")
    print(f"engine      = {run.engine}")
    print(f"session_ref = {run.session_ref}")
    print(f"fingerprint = {run.prompt_fingerprint}")
    if run.error:
        print(f"error       = {run.error}")
    print(f"\nraw_output(前 500):\n{(run.raw_output or '')[:500]}")

    parsed = run.parsed_output().get("decision") or {}
    print(f"\nregime_read = {parsed.get('regime_read')!r}")
    for c in (parsed.get("candidates") or []):
        print(f"  · {c['code']} {c.get('name','')} pattern={c.get('pattern')}"
              f" conf={c.get('confidence')} — {c.get('reason','')[:60]}")
    if not parsed.get("candidates"):
        print(f"  (空仓:{parsed.get('no_trade_reason','')})")

    # session 日志核对:ref 指的地方真有东西吗
    if run.session_ref:
        p = Path(run.session_ref)
        print(f"\nsession 文件存在={p.exists()}"
              + (f" 大小={p.stat().st_size}B" if p.exists() else ""))
        print("  重放:npx -y @deepseek-ai/dsh-llm-replay@next  (见 W0 修正记录)")
    else:
        print("\n⚠ 无 session_ref —— 会话日志没找着(布局可能又变了),"
              "审计仍可靠 live.db 的 fingerprint/raw_output 自足")

    print("\n" + json.dumps({"run_id": run.run_id, "status": run.status,
                             "engine": run.engine, "session_ref": run.session_ref},
                            ensure_ascii=False))
    return 0 if run.status == "succeeded" else 1


if __name__ == "__main__":
    raise SystemExit(main())
