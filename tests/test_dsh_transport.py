# tests/test_dsh_transport.py — SdkTransport 本体(用桩 SDK 模块,零子进程、零网络)。
# 此前 SdkTransport 在离线测试里从未被构造过,finish_reason 闸门与失败路径的
# session 发现都只存在于真机;这里用 sys.modules 注入桩把它们拉进离线覆盖。
import sys
import types
from pathlib import Path

import pytest

from youzi.agent.dsh_policy import SdkTransport, TurnFailedError


class _StubRunResult:
    def __init__(self, *, final_response="", finish_reason="completed",
                 session_id="sid", session_root=None):
        self.final_response = final_response
        self.finish_reason = finish_reason
        self.session_id = session_id
        self.session_root = session_root


class _StubHarness:
    """桩 DeepSeekHarness:记录 config、按脚本返回或抛错。"""
    last_config = None

    def __init__(self, config):
        type(self).last_config = config
        self.closed = False

    def start(self):
        pass

    def run(self, prompt, *, session_id=None):
        type(self).last_prompt = prompt
        type(self).last_session_id = session_id
        if _StubHarness.raises is not None:
            raise _StubHarness.raises
        r = _StubHarness.result
        r.session_id = session_id
        return r

    def close(self):
        self.closed = True
        type(self).closed_count += 1


@pytest.fixture
def stub_sdk(monkeypatch):
    """把桩注册成 `deepseek_harness`,让 run_turn 的 lazy import 拿到它。"""
    _StubHarness.raises = None
    _StubHarness.result = _StubRunResult()
    _StubHarness.closed_count = 0
    mod = types.ModuleType("deepseek_harness")
    mod.DeepSeekHarness = _StubHarness
    mod.DeepSeekHarnessConfig = lambda **kw: kw          # config = 原样 dict,便于断言
    monkeypatch.setitem(sys.modules, "deepseek_harness", mod)
    return _StubHarness


def _transport(tmp_path, **kw):
    return SdkTransport(cordis=tmp_path / "c.yml", cwd=tmp_path / "ws",
                        session_root=tmp_path / "sess", **kw)


def _session_file(root: Path, sid: str) -> Path:
    """造出实测的真实布局:{root}/{cwd-slug}/{sid}/session.jsonl.zstd。"""
    d = root / "--some-workspace--" / sid
    d.mkdir(parents=True)
    f = d / "session.jsonl.zstd"
    f.write_bytes(b"x")
    return f


# ── finish_reason 闸门 ────────────────────────────────────────────────────

def test_completed_turn_returns_result(stub_sdk, tmp_path):
    stub_sdk.result = _StubRunResult(final_response="hello", finish_reason="completed")
    turn = _transport(tmp_path).run_turn("sys", "usr", env={}, session_id="s1")
    assert turn.final_text == "hello" and turn.finish_reason == "completed"


def test_completed_but_empty_is_returned_not_raised(stub_sdk, tmp_path):
    """空输出 + 正常收尾 = 模型回了空,交给 parse 兜底,**不是**基础设施失败。"""
    stub_sdk.result = _StubRunResult(final_response="", finish_reason="completed")
    assert _transport(tmp_path).run_turn("s", "u", env={}, session_id="s1").final_text == ""


def test_stream_closed_raises_instead_of_empty_result(stub_sdk, tmp_path):
    """recon 实证的 STREAM_CLOSED:SDK 不抛异常、返回空 final_response——必须拦。"""
    stub_sdk.result = _StubRunResult(final_response="", finish_reason="error")
    with pytest.raises(TurnFailedError, match="未正常收尾"):
        _transport(tmp_path).run_turn("s", "u", env={}, session_id="s1")


def test_missing_finish_reason_raises(stub_sdk, tmp_path):
    stub_sdk.result = _StubRunResult(finish_reason=None)
    with pytest.raises(TurnFailedError):
        _transport(tmp_path).run_turn("s", "u", env={}, session_id="s1")


# ── 失败路径仍做 session 发现 ─────────────────────────────────────────────

def test_session_discovered_when_run_raises(stub_sdk, tmp_path):
    """turn 抛错时会话日志通常已在盘上——侧信道必须指得到它。"""
    f = _session_file(tmp_path / "sess", "s-boom")
    stub_sdk.raises = RuntimeError("超时")
    t = _transport(tmp_path)
    with pytest.raises(RuntimeError, match="超时"):
        t.run_turn("s", "u", env={}, session_id="s-boom")
    assert t.last_session_ref == str(f)
    assert stub_sdk.closed_count == 1                # 子进程照样收干净


def test_session_discovered_when_finish_reason_bad(stub_sdk, tmp_path):
    f = _session_file(tmp_path / "sess", "s-bad")
    stub_sdk.result = _StubRunResult(finish_reason="error")
    t = _transport(tmp_path)
    with pytest.raises(TurnFailedError) as e:
        t.run_turn("s", "u", env={}, session_id="s-bad")
    assert t.last_session_ref == str(f)
    assert "session.jsonl.zstd" in str(e.value)      # 错误文案直接给出去处


def test_no_session_on_disk_is_none_not_fabricated(stub_sdk, tmp_path):
    stub_sdk.raises = RuntimeError("起不来")
    t = _transport(tmp_path)
    with pytest.raises(RuntimeError):
        t.run_turn("s", "u", env={}, session_id="never-created")
    assert t.last_session_ref is None


# ── 配置装配 ──────────────────────────────────────────────────────────────

def test_env_and_prompt_reach_the_sdk(stub_sdk, tmp_path):
    stub_sdk.result = _StubRunResult(final_response="ok")
    _transport(tmp_path, model="m1", api_key="k").run_turn(
        "SYSTEM", "USER", env={"YOUZI_AS_OF": "2024-06-26"}, session_id="s1")
    cfg = stub_sdk.last_config
    assert cfg["env"] == {"YOUZI_AS_OF": "2024-06-26"}
    assert cfg["model"] == "m1" and cfg["api_key"] == "k"
    # spine 拥有 system prompt,故两段合并送入(DSH_SYSTEM_PROMPT 实测无效)
    assert stub_sdk.last_prompt == "SYSTEM\n\nUSER"
    assert stub_sdk.last_session_id == "s1"


def test_missing_sdk_is_an_honest_error(monkeypatch, tmp_path):
    """没装 SDK → 明确告知装法,不是 ModuleNotFoundError 裸奔。"""
    monkeypatch.setitem(sys.modules, "deepseek_harness", None)
    with pytest.raises(RuntimeError, match="未安装 deepseek-harness-sdk"):
        _transport(tmp_path).run_turn("s", "u", env={}, session_id="s1")
