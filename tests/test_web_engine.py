# tests/test_web_engine.py — /api engine 参数与 dsh 装配探测(离线,FakeTransport)。
from datetime import date

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from tests.conftest import FakeSource
from youzi.agent.dsh_policy import DshSessionPolicy, FakeTransport
from youzi.application.live_decision import LiveDecisionService
from youzi.llm.client import MockLLMClient
from youzi.store.account_repo import AccountRepo
from youzi.store.agent_run_repo import AgentRunRepository
from youzi.store.db import connect
from youzi.store.ops_repo import OpsRepository
from youzi_web import api as web_api
from youzi_web.api import get_service
from youzi_web.app import create_app

D = date(2024, 6, 26)
PICK = ('{"regime_read":"主升","candidates":[{"code":"600000","pattern":"highest_board",'
        '"reason":"最高板","confidence":0.8}]}')


def _source():
    frames = {("zt", D): pd.DataFrame({"code": ["600000"], "name": ["甲"],
                                       "boards": [3], "pct": [10.0]}),
              ("blowup", D): pd.DataFrame(), ("dt", D): pd.DataFrame(),
              ("prev", D): pd.DataFrame()}
    ohlcv = {"600000": pd.DataFrame({"date": [D], "open": [10.0], "high": [11.0],
                                     "low": [9.5], "close": [11.0], "volume": [1]})}
    return FakeSource(frames, [D], ohlcv)


def _client(transport=None):
    conn = connect(":memory:")
    factories = {}
    if transport is not None:
        factories["dsh"] = lambda h, llm, ctx: DshSessionPolicy(
            h, transport, base_env={"YOUZI_STRATEGY": ctx.strategy_ref})
    svc = LiveDecisionService(
        source=_source(), llm=MockLLMClient([PICK, PICK]),
        agent_runs=AgentRunRepository(conn), accounts=AccountRepo(conn),
        ops=OpsRepository(conn), model="mock", agent_factories=factories)
    app = create_app()
    app.dependency_overrides[get_service] = lambda: svc
    return TestClient(app)


def _post(client, **kw):
    body = {"trade_date": "2024-06-26", "strategy_version": "seed", "account_id": "A"}
    return client.post("/api/agent-runs", json={**body, **kw})


# ── engine 参数 ───────────────────────────────────────────────────────────

def test_default_engine_is_direct():
    body = _post(_client()).json()
    assert body["engine"] == "direct" and body["session_ref"] is None


def test_dsh_engine_round_trips_through_api():
    t = FakeTransport(default_reply=PICK, session_ref="/s/ws/sid/session.jsonl.zstd")
    client = _client(t)
    body = _post(client, engine="dsh").json()
    assert body["engine"] == "dsh"
    assert body["session_ref"] == "/s/ws/sid/session.jsonl.zstd"
    assert body["parsed_output"]["decision"]["candidates"][0]["code"] == "600000"
    # 详情端点同样带上两个新字段
    got = client.get(f"/api/agent-runs/{body['run_id']}").json()
    assert got["engine"] == "dsh" and got["session_ref"] == body["session_ref"]


def test_unconfigured_dsh_is_422_not_silent_direct():
    """本部署没装配 dsh → 诚实 422;绝不悄悄用 direct 跑完然后标 dsh。"""
    r = _post(_client(), engine="dsh")          # 只装了 direct
    assert r.status_code == 422
    assert r.json()["error"] == "EngineNotAvailableError"


def test_bogus_engine_rejected_by_schema():
    """engine 是白名单枚举:没听过的值在进 service 之前就被拦。"""
    assert _post(_client(), engine="anthropic").status_code == 422
    assert _post(_client(), engine="").status_code == 422


def test_dsh_failure_is_a_recorded_run_not_a_500():
    """dsh 炸了仍是 201 + failed 记录(失败也是审计记录,不是 HTTP 错误)。"""
    r = _post(_client(FakeTransport(raises=RuntimeError("子进程炸了"))), engine="dsh")
    assert r.status_code == 201
    body = r.json()
    assert body["status"] == "failed" and body["engine"] == "dsh"
    assert "子进程炸了" in body["error"]


# ── 装配探测 ──────────────────────────────────────────────────────────────

def test_engines_endpoint_reports_availability():
    rows = {e["engine"]: e for e in _client().get("/api/engines").json()}
    assert rows["direct"]["available"] is True
    assert isinstance(rows["dsh"]["available"], bool)   # 取决于本机是否装了 SDK


def test_dsh_unavailable_without_cordis_file(monkeypatch, tmp_path):
    """组合文件不在 → 不装配(缺 R1 白名单就不该起 dsh)。"""
    monkeypatch.setenv("YOUZI_DSH_CORDIS", str(tmp_path / "nope.yml"))
    assert web_api.dsh_available() is False
    assert web_api.dsh_factories() == {}


def test_repo_cordis_is_the_default_and_exists():
    assert web_api.dsh_cordis_path().name == "youzi-live.cordis.yml"
    assert web_api.dsh_cordis_path().is_file()          # 版本化在仓库里


# ── R1:组合文件白名单 ────────────────────────────────────────────────────

def test_cordis_composition_mounts_no_shell_or_fs_plugins():
    """红线 R1 的**回归锁**:任何人往组合里加一行 bash/fs/pty,这条立刻红。"""
    text = web_api.dsh_cordis_path().read_text(encoding="utf-8")
    rows = [l.split("name:")[1].strip().strip("'\"")
            for l in text.splitlines() if l.strip().startswith("name:")]
    forbidden = ("dsh-bash-local", "dsh-tool-bash", "dsh-tool-bash-persistent",
                 "dsh-fs-local", "dsh-tool-fs", "dsh-tool-fs-search",
                 "dsh-tool-str-replace-editor", "dsh-subprocess-local",
                 "dsh-terminal-bash", "dsh-pty", "dsh-tool-subagent",
                 "dsh-subagent", "dsh-tool-web", "dsh-tool-ralph")
    for row in rows:
        assert not any(row.endswith(f) for f in forbidden), f"组合里出现禁挂插件: {row}"
    # 三只只读桥都在
    assert sum(r.endswith("dsh-mcp-client") for r in rows) == 3


def test_cordis_declares_all_three_readonly_bridges():
    text = web_api.dsh_cordis_path().read_text(encoding="utf-8")
    for server in ("youzi-market", "youzi-harness", "youzi-ops"):
        assert f"serverName: {server}" in text
