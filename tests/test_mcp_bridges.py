# tests/test_mcp_bridges.py — youzi-harness / youzi-ops 两桥读模型(离线、不 import MCP)。
import json
from pathlib import Path

import pytest

from youzi.harness.snapshot import SnapshotStore
from youzi_mcp import harness_core as hcore, ops_core as ocore

SEEDS = Path(__file__).resolve().parent.parent / "seeds"


# ── harness 桥:H 版本带外钉死 ─────────────────────────────────────────────

def test_load_strategy_seed():
    h, ref = hcore.load_strategy("seed", seeds_dir=SEEDS)
    assert ref == "seed"
    assert h.skills.all() and h.doctrine.immutable_core()


def test_load_strategy_blank_defaults_to_seed():
    _, ref = hcore.load_strategy("", seeds_dir=SEEDS)
    assert ref == "seed"


def test_load_strategy_snapshot_roundtrip(tmp_path):
    from youzi.harness.edit_log import EditLog
    store = SnapshotStore(tmp_path)
    seed, _ = hcore.load_strategy("seed", seeds_dir=SEEDS)
    v = store.save(seed, EditLog(), label="t")
    h, ref = hcore.load_strategy(f"snapshot:{v}", seeds_dir=SEEDS, snapshot_store=store)
    assert ref == f"snapshot:{v}"
    assert len(h.skills.all()) == len(seed.skills.all())


def test_load_strategy_rejects_unknown_and_unconfigured(tmp_path):
    for bad in ("latest", "snap:1", "v2"):
        with pytest.raises(ValueError, match="未知策略版本"):
            hcore.load_strategy(bad, seeds_dir=SEEDS)
    with pytest.raises(ValueError, match="非法快照版本号"):
        hcore.load_strategy("snapshot:abc", seeds_dir=SEEDS,
                            snapshot_store=SnapshotStore(tmp_path))
    with pytest.raises(ValueError, match="YOUZI_HARNESS_SNAPSHOTS"):
        hcore.load_strategy("snapshot:1", seeds_dir=SEEDS)      # 无 store → 诚实拒绝


def test_harness_views_are_read_only_projections():
    """桥暴露的是投影,不是 H 本体:改投影不会碰到 H(无 meta-tool 面)。"""
    h, _ = hcore.load_strategy("seed", seeds_dir=SEEDS)
    n_before = len(h.skills.all())
    rows = hcore.skills_view(h)
    rows.clear()
    assert len(h.skills.all()) == n_before
    doc = hcore.doctrine_view(h)
    assert doc["immutable"] and all(e["immutable"] for e in doc["immutable"])


def test_lens_view_matches_injected_selection():
    """相位透镜=select_for_prompt 的同一选集(所见即注入)。"""
    from youzi.agent.retrieval import select_for_prompt
    h, _ = hcore.load_strategy("seed", seeds_dir=SEEDS)
    phase = h.cycle.phases[0].phase
    sel = select_for_prompt(h, phase_prior=phase)
    view = hcore.lens_view(h, phase)
    assert [s["skill_id"] for s in view["skills"]] == [s.skill_id for s in sel.skills]
    assert [l["lesson_id"] for l in view["lessons"]] == [l.lesson_id for l in sel.lessons]


# ── ops 桥:只读冻结上下文,不连 live.db ───────────────────────────────────

_CTX = {
    "account_id": "sim-1", "as_of": "2026-08-29T09:30:00.000000",
    "cash": 100000.0, "is_absolute_cash": True,
    "positions": {"600002": {"qty": 200, "avg_cost": 12.5},
                  "600001": {"qty": 100, "avg_cost": 10.0}},
    "realized_pnl": 1234.5, "n_fills": 3,
    "baseline_as_of": "2026-08-01T00:00:00.000000", "baseline_source": "opening",
    "anomalies": ["示例异常"],
}


def _write(tmp_path, ctx) -> str:
    p = tmp_path / "acct.json"
    p.write_text(json.dumps(ctx, ensure_ascii=False), encoding="utf-8")
    return str(p)


def test_account_context_roundtrip(tmp_path):
    view = ocore.account_view(ocore.load_account_context(_write(tmp_path, _CTX)))
    assert view["account_id"] == "sim-1"
    assert view["cash"] == 100000.0 and view["is_absolute_cash"] is True
    assert view["cash_meaning"] == "绝对可用现金"
    assert [p["code"] for p in view["positions"]] == ["600001", "600002"]   # code 排序,可复现
    assert view["n_positions"] == 2 and view["anomalies"] == ["示例异常"]


def test_net_change_cash_is_labelled_not_passed_as_buying_power(tmp_path):
    """无基线快照时 cash 只是净变动 —— 必须标口径,与 check_candidate 判 unknown 同源。"""
    ctx = {**_CTX, "is_absolute_cash": False, "baseline_source": None}
    view = ocore.account_view(ocore.load_account_context(_write(tmp_path, ctx)))
    assert view["is_absolute_cash"] is False
    assert "不是可用资金" in view["cash_meaning"]


def test_missing_context_fails_loud(tmp_path):
    """未注入 / 缺失 / 损坏 一律大声失败,绝不降级成空账户。"""
    with pytest.raises(ocore.AccountContextMissing, match="未注入"):
        ocore.load_account_context("")
    with pytest.raises(ocore.AccountContextMissing, match="不存在"):
        ocore.load_account_context(str(tmp_path / "nope.json"))
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    with pytest.raises(ocore.AccountContextMissing, match="损坏"):
        ocore.load_account_context(str(bad))
    arr = tmp_path / "arr.json"
    arr.write_text("[1,2]", encoding="utf-8")
    with pytest.raises(ocore.AccountContextMissing, match="顶层非对象"):
        ocore.load_account_context(str(arr))


def test_ops_view_carries_no_write_surface(tmp_path):
    """钱路径不在桥的工具面:投影里连字段都不该出现下单/成交的动作。"""
    view = ocore.account_view(ocore.load_account_context(_write(tmp_path, _CTX)))
    blob = json.dumps(view, ensure_ascii=False)
    for forbidden in ("record_fill", "confirm", "operation_id", "decision_id"):
        assert forbidden not in blob


def test_frozen_context_matches_live_decision_shape(tmp_path):
    """桥读的就是 LiveDecisionService 冻结的那份结构——字段名对不上会静默丢信息。"""
    from youzi.application.live_decision import _account_context
    from youzi.store.account_repo import AccountView
    view = AccountView(account_id="sim-1", as_of=None, cash=5000.0, positions=[],
                       realized_pnl=0.0, n_fills=0)
    produced = _account_context(view, "2026-08-29T09:30:00.000000")
    rendered = ocore.account_view(produced)
    assert rendered["account_id"] == "sim-1"
    assert rendered["cash"] == 5000.0
    assert set(produced) >= {"account_id", "as_of", "cash", "is_absolute_cash",
                             "positions", "realized_pnl", "n_fills", "anomalies"}
