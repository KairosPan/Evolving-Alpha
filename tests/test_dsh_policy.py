# tests/test_dsh_policy.py — dsh 臂(DshSessionPolicy + Transport 缝),全离线。
# 用 FakeTransport 顶掉 dsh 运行时:不装 SDK、不起子进程、不触网。
from datetime import date, datetime

import pandas as pd
import pytest

from tests.conftest import FakeSource
from youzi.agent.agent import LLMAgentPolicy
from youzi.agent.dsh_policy import (
    DshSessionPolicy,
    FakeTransport,
    TurnResult,
    _discover_session_ref,
)
from youzi.data.source import GuardedSource
from youzi.features.builder import build_market_state
from youzi.harness.loader import load_seeds
from youzi.llm.client import MockLLMClient
from youzi.replay.firewall import AsOfGuard
from youzi.universe.universe import build_universe

D = date(2024, 6, 26)
SEEDS = __import__("pathlib").Path(__file__).resolve().parent.parent / "seeds"
PICK = ('{"regime_read":"主升","candidates":[{"code":"600000","pattern":"highest_board",'
        '"reason":"最高板","confidence":0.8}],"no_trade_reason":""}')


def _world():
    frames = {
        ("zt", D): pd.DataFrame({"code": ["600000"], "name": ["甲"],
                                 "boards": [3], "pct": [10.0]}),
        ("blowup", D): pd.DataFrame({"code": ["300001"], "name": ["乙"], "pct": [3.0]}),
        ("dt", D): pd.DataFrame(), ("prev", D): pd.DataFrame(),
    }
    src = FakeSource(frames, [D])
    guarded = GuardedSource(src, AsOfGuard(D))
    state = build_market_state(D, guarded, [], as_of=datetime.combine(D, datetime.min.time()))
    return state, build_universe(guarded, D)


def _policy(transport, **kw):
    return DshSessionPolicy(load_seeds(SEEDS), transport, **kw)


# ── 带外 env 注入 ─────────────────────────────────────────────────────────

def test_as_of_derived_from_state_not_caller():
    """YOUZI_AS_OF 由决策日自己算出,调用方**盖不掉**——防火墙不靠纪律的那一半。"""
    t = FakeTransport(default_reply=PICK)
    _policy(t, base_env={"YOUZI_AS_OF": "2099-01-01", "YOUZI_SNAPSHOT": "/snap"}).decide(*_world())
    env = t.calls[0]["env"]
    assert env["YOUZI_AS_OF"] == "2024-06-26"          # 决策日胜出,不是 2099
    assert env["YOUZI_SNAPSHOT"] == "/snap"            # 其余 base_env 原样透传


def test_base_env_carries_strategy_and_account_ctx():
    t = FakeTransport(default_reply=PICK)
    _policy(t, base_env={"YOUZI_STRATEGY": "snapshot:3",
                         "YOUZI_ACCOUNT_CTX": "/tmp/acct.json"}).decide(*_world())
    env = t.calls[0]["env"]
    assert env["YOUZI_STRATEGY"] == "snapshot:3"
    assert env["YOUZI_ACCOUNT_CTX"] == "/tmp/acct.json"


def test_session_id_unique_per_decide():
    """一次决策一个会话:同日重跑不复用会话状态。"""
    t = FakeTransport(replies=[PICK, PICK])
    p = _policy(t)
    p.decide(*_world())
    p.decide(*_world())
    ids = [c["session_id"] for c in t.calls]
    assert ids[0] != ids[1]
    assert all(i.startswith("youzi-2024-06-26-") for i in ids)


# ── 提示与 direct 臂同构 ──────────────────────────────────────────────────

def test_prompt_is_byte_identical_to_direct_arm():
    """两臂只差中间那一跳:提示内容必须逐字相同,否则对比不成立。"""
    state, uni = _world()
    t = FakeTransport(default_reply=PICK)
    _policy(t).decide(state, uni)

    recorded = {}
    class _Spy(MockLLMClient):
        def complete(self, system, user):
            recorded["system"], recorded["user"] = system, user
            return PICK
    LLMAgentPolicy(load_seeds(SEEDS), _Spy(PICK)).decide(state, uni)

    assert t.calls[0]["system"] == recorded["system"]
    assert t.calls[0]["user"] == recorded["user"]


def test_prompt_carries_frozen_objects():
    t = FakeTransport(default_reply=PICK)
    _policy(t).decide(*_world())
    assert "纪律红线" in t.calls[0]["system"]          # H 渲染进去了
    assert "600000" in t.calls[0]["user"]              # 候选池渲染进去了


def test_fingerprint_matches_direct_arm_algorithm():
    """两臂指纹同算法 → 可直接比对;live.db 审计不依赖 session 日志。"""
    import hashlib
    t = FakeTransport(default_reply=PICK)
    p = _policy(t)
    p.decide(*_world())
    expect = hashlib.sha256(
        f"{t.calls[0]['system']}\x00{t.calls[0]['user']}".encode()).hexdigest()[:16]
    assert p.prompt_fingerprint == expect and len(p.prompt_fingerprint) == 16


# ── 输出仍然不可信 ────────────────────────────────────────────────────────

def test_hallucinated_code_filtered_same_as_direct():
    t = FakeTransport(default_reply=(
        '{"regime_read":"主升","candidates":['
        '{"code":"999999","pattern":"x","reason":"幻觉","confidence":0.9},'
        '{"code":"600000","pattern":"y","reason":"真","confidence":0.7}]}'))
    pkg = _policy(t).decide(*_world())
    assert [c.code for c in pkg.candidates] == ["600000"]


def test_malformed_output_falls_back_to_no_trade():
    pkg = _policy(FakeTransport(default_reply="模型开始讲故事,没有 JSON")).decide(*_world())
    assert pkg.candidates == [] and pkg.no_trade_reason


def test_empty_final_text_is_no_trade_not_crash():
    """RunResult.final_response 为空(turn 没产出)→ 空仓兜底,与 malformed 同语义。"""
    pkg = _policy(FakeTransport(default_reply="")).decide(*_world())
    assert pkg.candidates == []


def test_transport_error_propagates_for_orchestrator_to_record():
    """transport 炸了要抛出去 —— 由 service 落成 failed run(不在 policy 里吞掉)。"""
    with pytest.raises(RuntimeError, match="dsh 挂了"):
        _policy(FakeTransport(raises=RuntimeError("dsh 挂了"))).decide(*_world())


def test_phase_prior_carried_forward():
    t = FakeTransport(replies=[PICK, PICK])
    p = _policy(t, injection="retrieval")
    p.decide(*_world())          # 第一次输出 regime_read=主升
    p.decide(*_world())
    assert p._phase_prior == "主升"


# ── session_ref:发现而非拼接 ─────────────────────────────────────────────

def test_session_ref_exposed_for_orchestrator():
    p = _policy(FakeTransport(default_reply=PICK, session_ref="fake://s"))
    assert p.session_ref is None                       # decide 之前没有
    p.decide(*_world())
    assert p.session_ref == "fake://s"
    assert isinstance(p.last_turn, TurnResult)


def test_discover_session_ref_finds_real_nested_layout(tmp_path):
    """实测布局是 {root}/{cwd-slug}/{sid}/session.jsonl.zstd —— 必须 glob 到。"""
    sid = "youzi-2024-06-26-abcd1234"
    nested = tmp_path / "--some-workspace--" / sid
    nested.mkdir(parents=True)
    f = nested / "session.jsonl.zstd"
    f.write_bytes(b"x")
    assert _discover_session_ref(str(tmp_path), sid) == str(f)


def test_discover_session_ref_missing_is_none_not_fabricated(tmp_path):
    """找不到就诚实 None:审计靠 live.db 自足字段,不靠臆造一条路径。"""
    assert _discover_session_ref(str(tmp_path), "nope") is None
    assert _discover_session_ref(None, "nope") is None
    assert _discover_session_ref(str(tmp_path / "no-such-dir"), "nope") is None


def test_sdk_symbols_are_lazy_imported():
    """SDK 符号只出现在 run_turn 体内:没装 SDK 的离线环境 import 本模块不该炸。

    (本测试本身就是证据——它 import 了本模块,而 CI 环境不保证装了 SDK。)
    """
    import youzi.agent.dsh_policy as mod
    src = __import__("pathlib").Path(mod.__file__).read_text(encoding="utf-8")
    before_run_turn, _, inside = src.partition("    def run_turn(self, system")
    assert "deepseek_harness" in inside            # 确实用了 SDK
    assert "deepseek_harness" not in before_run_turn   # 但不在模块/构造期
