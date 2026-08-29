# tests/test_mcp_as_of.py — 会话级 as-of 钳制(market_core 纯逻辑,离线、不 import MCP)。
from datetime import date

import pytest

from youzi_mcp import market_core as core

DAYS = [date(2024, 6, 25), date(2024, 6, 26), date(2024, 6, 27), date(2024, 6, 28)]


# ── YOUZI_AS_OF 解析 ───────────────────────────────────────────────────────

def test_as_of_unset_is_none():
    """未设 → None:交互 / web profile 场景行为不变(快照自身即上界)。"""
    for raw in (None, "", "   "):
        assert core.resolve_as_of(raw) is None


def test_as_of_parsed():
    assert core.resolve_as_of("2024-06-26") == date(2024, 6, 26)
    assert core.resolve_as_of("  2024-06-26  ") == date(2024, 6, 26)


def test_as_of_malformed_raises_not_ignored():
    """格式非法必须炸:静默忽略=以为有防火墙却没有,比没设更危险。"""
    for bad in ("2024-13-01", "yesterday", "2024/06/26", "2024-06-26T15:00"):
        with pytest.raises(ValueError, match="YOUZI_AS_OF"):
            core.resolve_as_of(bad)


def test_as_of_accepts_iso_basic_form():
    """`20240626` 是合法 ISO 8601 基本式,fromisoformat 收——由我方代码写入,宽容无害。"""
    assert core.resolve_as_of("20240626") == date(2024, 6, 26)


# ── 默认日 ────────────────────────────────────────────────────────────────

def test_default_day_is_latest_within_bound():
    assert core.resolve_day("", DAYS, date(2024, 6, 26)) == date(2024, 6, 26)
    assert core.resolve_day("", DAYS, None) == date(2024, 6, 28)   # 无上界=快照最新日


def test_default_day_on_non_trading_as_of_backs_off():
    """as_of 落在非交易日(周末)→ 回退到上界内最新交易日,而不是 min() 出一个空日。"""
    saturday = date(2024, 6, 29)
    assert core.resolve_day("", DAYS, saturday) == date(2024, 6, 28)
    sunday_before = date(2024, 6, 23)                              # 早于全部快照日
    with pytest.raises(Exception, match="上界"):
        core.resolve_day("", DAYS, sunday_before)


# ── 显式越界 ──────────────────────────────────────────────────────────────

def test_explicit_day_beyond_as_of_is_refused_not_clamped():
    """越界要**诚实报错**:悄悄换成上界日,模型拿到的是它没请求过的数据。"""
    with pytest.raises(core.AsOfViolation) as e:
        core.resolve_day("2024-06-28", DAYS, date(2024, 6, 26))
    assert "2024-06-26" in str(e.value)           # 错误文案报出 as_of
    assert "2024-06-28" in str(e.value)


def test_explicit_day_within_bound_ok():
    assert core.resolve_day("2024-06-25", DAYS, date(2024, 6, 26)) == date(2024, 6, 25)
    assert core.resolve_day("2024-06-26", DAYS, date(2024, 6, 26)) == date(2024, 6, 26)  # 等于上界可取
    assert core.resolve_day("2024-06-28", DAYS, None) == date(2024, 6, 28)   # 无上界不拦


def test_as_of_violation_is_a_value_error():
    """壳里既有的 except ValueError 兜底仍然接得住(不会漏成 500/裸崩)。"""
    assert issubclass(core.AsOfViolation, ValueError)


# ── K 线窗口:只守 end,start 任意早 ────────────────────────────────────────

def test_bars_end_guarded_start_free():
    core.check_end(date(2024, 6, 26), date(2024, 6, 26))        # 等于上界:放行
    core.check_end(date(2024, 6, 25), date(2024, 6, 26))
    core.check_end(date(2030, 1, 1), None)                      # 无上界:不拦
    with pytest.raises(core.AsOfViolation, match="end"):
        core.check_end(date(2024, 6, 27), date(2024, 6, 26))
