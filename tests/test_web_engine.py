# tests/test_web_engine.py — /api engine 参数与 dsh 装配探测(离线,FakeTransport)。
import os
from datetime import date
from pathlib import Path

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from tests.conftest import FakeSource
from youzi.agent.dsh_policy import DshSessionPolicy, FakeTransport
from youzi.application.live_decision import AgentRunContext, LiveDecisionService
from youzi.harness.loader import load_seeds
from youzi.llm.client import MockLLMClient
from youzi.store.account_repo import AccountRepo
from youzi.store.agent_run_repo import AgentRunRepository
from youzi.store.db import connect
from youzi.store.ops_repo import OpsRepository
from youzi_web import api as web_api
from youzi_web.api import get_service
from youzi_web.app import create_app

D = date(2024, 6, 26)
SEEDS = Path(__file__).resolve().parent.parent / "seeds"
_REPO_CORDIS = (Path(__file__).resolve().parent.parent
                / "configs" / "dsh" / "youzi-live.cordis.yml")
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


def test_stray_cordis_env_does_not_leak_into_tests(monkeypatch, tmp_path):
    """conftest 的 autouse 隔离必须清掉 YOUZI_DSH_CORDIS,否则 R1 锁会审错文件。"""
    assert "YOUZI_DSH_CORDIS" not in os.environ
    monkeypatch.setenv("YOUZI_DSH_CORDIS", str(tmp_path / "other.yml"))
    assert web_api.dsh_cordis_path() != _REPO_CORDIS     # 证明这根 env 确实有效力


# ── 生产工厂装配(真跑 _factory,不是手写替身) ────────────────────────────

def _prod_factory(monkeypatch, tmp_path, **env):
    """让 dsh_factories 认为装配齐,并真正执行它产出的 _factory。

    `SdkTransport.__init__` 只记参数(SDK 延迟到 run_turn),`DshSessionPolicy.__init__`
    只存 base_env —— 整条构造链零子进程、零网络,离线完全可断言。
    """
    cordis = tmp_path / "c.yml"
    cordis.write_text("[]", encoding="utf-8")
    monkeypatch.setenv("YOUZI_DSH_CORDIS", str(cordis))
    monkeypatch.setenv("YOUZI_DSH_WORKSPACE", str(tmp_path / "ws"))
    monkeypatch.setenv("DSH_SESSION_ROOT", str(tmp_path / "sess"))
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(web_api, "dsh_available", lambda: True)   # CI 未必装 SDK

    factories = web_api.dsh_factories()
    assert set(factories) == {"dsh"}
    ctx = AgentRunContext(run_id="run-abcdef123456", trade_date=D,
                          strategy_ref="snapshot:7", seeds_dir="/seeds/custom",
                          account_context_path="/tmp/acct-frozen.json")
    return factories["dsh"](load_seeds(SEEDS), MockLLMClient(PICK), ctx)


def test_production_factory_assembles_expected_base_env(monkeypatch, tmp_path):
    policy = _prod_factory(monkeypatch, tmp_path,
                           YOUZI_SNAPSHOT="/snap/dir",
                           YOUZI_HARNESS_SNAPSHOTS="/h/snaps")
    env = policy.base_env
    assert env["YOUZI_STRATEGY"] == "snapshot:7"          # 与 AgentRun 的 ref 同源
    assert env["YOUZI_ACCOUNT_CTX"] == "/tmp/acct-frozen.json"
    assert env["YOUZI_SEEDS"] == "/seeds/custom"          # 桥与提示用同一份种子
    assert env["YOUZI_SNAPSHOT"] == "/snap/dir"
    assert env["YOUZI_HARNESS_SNAPSHOTS"] == "/h/snaps"
    assert env["PYTHONPATH"] and env["YOUZI_PYTHON"].endswith("python")


def test_production_factory_never_hands_the_bridge_the_ledger(monkeypatch, tmp_path):
    """R2 的**装配级**回归锁:桥的 env 里不许出现任何通往 live.db 的东西。

    此前这条只写在 docstring 里——评审把 YOUZI_LIVE_DB 注进 _factory,669 个
    测试全绿。R1 有回归锁而 R2 没有,是这次补上的不对称。
    """
    monkeypatch.setenv("YOUZI_LIVE_DB", "/real/live.db")
    env = _prod_factory(monkeypatch, tmp_path).base_env
    assert "YOUZI_LIVE_DB" not in env
    assert not any("live.db" in v for v in env.values())


def test_production_factory_omits_absent_optional_vars(monkeypatch, tmp_path):
    """没配的东西不要臆造成空串:桥拿到 YOUZI_SNAPSHOT='' 会当成"设了但为空"。"""
    monkeypatch.delenv("YOUZI_SNAPSHOT", raising=False)
    monkeypatch.delenv("YOUZI_HARNESS_SNAPSHOTS", raising=False)
    env = _prod_factory(monkeypatch, tmp_path).base_env
    assert "YOUZI_SNAPSHOT" not in env and "YOUZI_HARNESS_SNAPSHOTS" not in env


def test_production_factory_session_prefix_traces_to_run(monkeypatch, tmp_path):
    policy = _prod_factory(monkeypatch, tmp_path)
    assert policy._session_id(D).startswith("youzi-run-abcd-")   # run_id 前 8 位可溯


# ── R1:组合文件白名单 ────────────────────────────────────────────────────

# 本组合**允许**挂的全部插件,逐行对应 configs/dsh/youzi-live.cordis.yml。
# 这是**白名单**:任何新增行都会红,不管它叫什么——枚举禁单挡不住没被想到的
# 插件(如 dsh-skill-filesystem 会给惰性 skill 工具供上文件目录、
# dsh-web-search-* 给联网搜索),而危险插件的名字远比任何禁单长。
_ALLOWED_PLUGINS = sorted([
    "@deepseek-ai/dsh-sdk-jsonrpc-server",
    "@deepseek-ai/dsh-agent-spine-demo",
    "@deepseek-ai/dsh-llm-deepseek",
    "@deepseek-ai/dsh-session-persistence-jsonl",
    "@deepseek-ai/dsh-session-checkpoint-policy",
    "@deepseek-ai/dsh-mcp-client",          # ×3:market / harness / ops
    "@deepseek-ai/dsh-mcp-client",
    "@deepseek-ai/dsh-mcp-client",
])


def _load_cordis(path) -> list[dict]:
    """按真 YAML 解析组合文件(`!!js` 标量原样留成字符串)。

    不用逐行 startswith("name:") 的手搓解析:它被行尾注释、flow 式
    `- {id: bash, name: ...}` 两种合法 YAML 写法各绕过一次(评审实测)。
    解析器懂 YAML,手搓的不懂——R1 的锁不该建在一个假解析器上。
    """
    import yaml

    class _Loader(yaml.SafeLoader):
        """SafeLoader + 一个只会返回字符串的 `!!js` 构造器。

        仍然是安全加载:基类是 SafeLoader(`!!python/object` 之类一律拒绝),
        唯一的扩展把 `!!js <表达式>` 原样收成标量文本——我们只需要读 `name`,
        从不求值那些表达式。
        """

    _Loader.add_constructor(
        "tag:yaml.org,2002:js", lambda loader, node: loader.construct_scalar(node))
    return yaml.load(path.read_text(encoding="utf-8"), Loader=_Loader)


def test_cordis_mounts_exactly_the_allowed_plugins():
    """红线 R1 的**回归锁**:插件集合与白名单精确相等,多一行少一行都红。"""
    rows = _load_cordis(web_api.dsh_cordis_path())
    names = sorted(r["name"] for r in rows)
    assert names == _ALLOWED_PLUGINS, (
        f"组合文件插件集合变了。新增={sorted(set(names) - set(_ALLOWED_PLUGINS))} "
        f"缺失={sorted(set(_ALLOWED_PLUGINS) - set(names))};"
        "加任何插件前先跑 findings/2026-08-29-w2-recon.md 的假上游手法复验工具面")


@pytest.mark.parametrize("attack", [
    "- id: x\n  name: '@deepseek-ai/dsh-fs-local'  # 临时调试\n",   # 行尾注释
    "- {id: x, name: '@deepseek-ai/dsh-bash-local'}\n",              # flow 式
    "- id: x\n  name: '@deepseek-ai/dsh-skill-filesystem'\n",        # 不在任何禁单里
    "- id: x\n  name: '@deepseek-ai/dsh-web-search-deepseek'\n",
])
def test_whitelist_catches_what_a_blacklist_missed(tmp_path, attack):
    """这四行都能绕过旧的黑名单式静态锁(评审实测);白名单必须全部拦下。"""
    f = tmp_path / "attacked.cordis.yml"
    f.write_text(web_api.dsh_cordis_path().read_text(encoding="utf-8") + attack,
                 encoding="utf-8")
    names = sorted(r["name"] for r in _load_cordis(f))
    assert names != _ALLOWED_PLUGINS            # 精确相等断言会红 → R1 守住


def test_cordis_declares_all_three_readonly_bridges():
    """三只桥都在,且都是只读桥(serverName 精确)。"""
    rows = _load_cordis(web_api.dsh_cordis_path())
    servers = sorted(r["config"]["serverName"] for r in rows
                     if r["name"].endswith("dsh-mcp-client"))
    assert servers == ["youzi-harness", "youzi-market", "youzi-ops"]
