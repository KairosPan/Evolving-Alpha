# tests/conftest.py
"""共享 fixtures:FakeSource 返回内存样例帧,测试离线。"""
from __future__ import annotations

from datetime import date
import pandas as pd
import pytest


class FakeSource:
    """实现 MarketDataSource 协议的内存假源,用于离线测试。"""

    def __init__(self, frames: dict[tuple[str, date], pd.DataFrame],
                 calendar: list[date], ohlcv: dict[str, pd.DataFrame] | None = None):
        self._frames = frames
        self._calendar = calendar
        self._ohlcv = ohlcv or {}

    def trading_calendar(self) -> list[date]:
        return list(self._calendar)

    def daily_ohlcv(self, code: str, start: date, end: date) -> pd.DataFrame:
        df = self._ohlcv.get(code)
        if df is None or df.empty:
            return pd.DataFrame(columns=["date", "open", "high", "low", "close", "volume"])
        return df[(df["date"] >= start) & (df["date"] <= end)].copy()

    def _get(self, kind: str, day: date) -> pd.DataFrame:
        return self._frames.get((kind, day), pd.DataFrame())

    def zt_pool(self, day: date) -> pd.DataFrame:
        return self._get("zt", day)

    def zt_pool_previous(self, day: date) -> pd.DataFrame:
        return self._get("prev", day)

    def zt_pool_blowup(self, day: date) -> pd.DataFrame:
        return self._get("blowup", day)

    def dt_pool(self, day: date) -> pd.DataFrame:
        return self._get("dt", day)


@pytest.fixture
def sample_calendar() -> list[date]:
    return [date(2024, 6, 26), date(2024, 6, 27), date(2024, 6, 28)]


@pytest.fixture(autouse=True)
def _isolate_env(tmp_path, monkeypatch):
    """**结构性**隔离:测试不受开发机残留 env 影响,也碰不到真实 `live.db`(用户账本)。

    起因(W2):`test_web_strategy.py` 的 client fixture 只隔离了 `YOUZI_RUNS_DIR`,
    其路由经 `build_service()` → `connect()` 落到了默认路径,于是跑一次全量测试
    就会在用户的真账本上建表——本波把 SCHEMA_VERSION 抬到 2 时,它还顺手把真库
    迁移了。逐个 fixture 补 setenv 是靠纪律;autouse 是靠结构,新写的测试文件
    默认就在隔离里,不必记得这条。

    自带 `YOUZI_LIVE_DB` 的测试(如 test_web_account 的 env fixture)在本 fixture
    之后 setenv,仍然是它说了算。

    `YOUZI_DSH_CORDIS` 一并清掉:开发者跑完 smoke 后 shell 里常留着这根 export,
    留着它 R1 回归锁会去审**另一个文件**——指向不存在的文件是假红(还看得见),
    指向另一份干净组合则是**假绿**(看不见),后者更坏。
    """
    monkeypatch.setenv("YOUZI_LIVE_DB", str(tmp_path / "live.db"))
    monkeypatch.delenv("YOUZI_DSH_CORDIS", raising=False)
