# tests/test_live_engine.py — live.db v1→v2 迁移 + LiveDecisionService 的 engine 双臂接线。
# 全离线:tmp live.db + FakeSource + MockLLM + FakeTransport(永不起 dsh 子进程)。
import json
import sqlite3
from datetime import date
from pathlib import Path

import pandas as pd
import pytest

from tests.conftest import FakeSource
from youzi.agent.dsh_policy import DshSessionPolicy, FakeTransport
from youzi.application.live_decision import (
    DIRECT_ENGINE,
    EngineNotAvailableError,
    LiveDecisionService,
)
from youzi.llm.client import MockLLMClient
from youzi.store.account_repo import AccountRepo
from youzi.store.agent_run_repo import AgentRunRepository
from youzi.store.db import SCHEMA_VERSION, connect
from youzi.store.ops_repo import OpsRepository
from youzi_mcp import ops_core

D = date(2024, 6, 26)
SEEDS = Path(__file__).resolve().parent.parent / "seeds"
PICK = ('{"regime_read":"主升","candidates":[{"code":"600000","pattern":"highest_board",'
        '"reason":"最高板","confidence":0.8}],"no_trade_reason":""}')

# v1 建表脚本的最小切片(engine/session_ref 尚不存在)——迁移测试的真实起点
_V1_AGENT_RUN = """
CREATE TABLE agent_run (
    run_id               TEXT PRIMARY KEY,
    trade_date           TEXT NOT NULL,
    market_as_of         TEXT,
    snapshot_ref         TEXT,
    strategy_id          TEXT NOT NULL,
    harness_snapshot_ref TEXT,
    account_id           TEXT NOT NULL DEFAULT '',
    account_context_json TEXT,
    model                TEXT NOT NULL DEFAULT '',
    temperature          REAL,
    prompt_fingerprint   TEXT NOT NULL DEFAULT '',
    status               TEXT NOT NULL
                         CHECK (status IN ('pending','running','succeeded','failed')),
    raw_output           TEXT,
    parsed_output_json   TEXT,
    error                TEXT,
    created_at           TEXT NOT NULL,
    finished_at          TEXT,
    adopted_at           TEXT
);
"""


def _columns(conn, table) -> set[str]:
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}


def _make_v1_db(p) -> None:
    """造一个 v1 形状的库。

    **落 WAL**:v1 的 `connect()` 本来就设了 `journal_mode=WAL`,真实旧库一定是
    WAL。留在默认 delete 模式会让并发测试去比"谁先把库切成 WAL"(切换要排他锁),
    那是 fixture 自己制造的噪声,不是被测的迁移竞态。
    """
    raw = sqlite3.connect(p)
    raw.execute("PRAGMA journal_mode=WAL")
    raw.executescript(_V1_AGENT_RUN)
    raw.execute("PRAGMA user_version = 1")
    raw.commit()
    raw.close()


# ── v1 → v2 迁移 ──────────────────────────────────────────────────────────

def test_v1_db_upgrades_and_old_rows_are_direct(tmp_path):
    """旧库升上来,既有行标 engine='direct' —— 它们确实是直连跑出来的。"""
    p = tmp_path / "live.db"
    raw = sqlite3.connect(p)
    raw.executescript(_V1_AGENT_RUN)
    raw.execute(
        "INSERT INTO agent_run (run_id, trade_date, strategy_id, status, created_at)"
        " VALUES ('old-1','2024-06-26','llm_agent','succeeded','2024-06-26T15:00:00')")
    raw.execute("PRAGMA user_version = 1")
    raw.commit()
    raw.close()

    conn = connect(p)
    assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION == 2
    assert {"engine", "session_ref"} <= _columns(conn, "agent_run")
    row = conn.execute("SELECT engine, session_ref FROM agent_run"
                       " WHERE run_id='old-1'").fetchone()
    assert row["engine"] == "direct" and row["session_ref"] is None
    # 旧数据没被迁移动过
    assert AgentRunRepository(conn).require("old-1").status == "succeeded"


def test_v2_reconnect_is_idempotent(tmp_path):
    """重连不该撞 duplicate column —— 迁移按"缺才加",不是无脑 ALTER。"""
    p = tmp_path / "live.db"
    connect(p).close()
    for _ in range(3):
        conn = connect(p)
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 2
        conn.close()


def test_half_migrated_db_self_heals(tmp_path):
    """戳还没打、列加了一半 → 重连自愈,而不是让整个 web 层起不来。"""
    p = tmp_path / "live.db"
    raw = sqlite3.connect(p)
    raw.executescript(_V1_AGENT_RUN)
    raw.execute("ALTER TABLE agent_run ADD COLUMN engine TEXT NOT NULL DEFAULT 'direct'")
    raw.execute("PRAGMA user_version = 1")           # session_ref 还没加就崩了
    raw.commit()
    raw.close()

    conn = connect(p)
    assert {"engine", "session_ref"} <= _columns(conn, "agent_run")
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 2


def test_future_version_refused_loudly(tmp_path):
    p = tmp_path / "live.db"
    connect(p).execute("PRAGMA user_version = 99")
    with pytest.raises(RuntimeError, match="高于本代码支持"):
        connect(p)


def test_concurrent_first_connect_does_not_duplicate_column(tmp_path, monkeypatch):
    """"查列→ALTER"非原子:web 每请求一条连接,首次面对旧库会并发迁移。

    **确定性复现**:在"查列"返回之后、ALTER 之前放一道屏障,逼两条连接都看到
    "engine 列不存在",然后先后 ALTER。裸靠线程赛跑只有约四成命中率,那种测试
    抓不抓得到 bug 全看运气,不配当回归锁。
    """
    import threading
    import youzi.store.db as db_mod

    p = tmp_path / "live.db"
    _make_v1_db(p)

    real = db_mod._table_columns
    barrier = threading.Barrier(2, timeout=10)
    seen = threading.local()

    def _synced(conn, table):
        cols = real(conn, table)
        seen.n = getattr(seen, "n", 0) + 1
        if seen.n == 2:          # 第 2 次 = engine 的存在性判定刚刚返回"不存在"
            barrier.wait()
        return cols

    monkeypatch.setattr(db_mod, "_table_columns", _synced)

    errors: list[Exception] = []

    def _open():
        try:
            connect(p).close()
        except Exception as e:                       # noqa: BLE001
            errors.append(e)

    threads = [threading.Thread(target=_open) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors, f"并发首次连接报错: {errors}"

    monkeypatch.setattr(db_mod, "_table_columns", real)
    conn = connect(p)
    assert {"engine", "session_ref"} <= _columns(conn, "agent_run")


def test_engine_column_rejects_dirty_values(tmp_path):
    """engine 列的存在意义就是"两臂历史可分",脏值直接毁掉它——约束进 schema。"""
    conn = connect(tmp_path / "live.db")
    repo = AgentRunRepository(conn)
    for bad in ("DSH", "dsh ", "anthropic", ""):
        with pytest.raises(Exception):               # SQL CHECK 或读回 Literal 校验
            repo.create(trade_date=D, strategy_id="s", engine=bad)
    for good in ("direct", "dsh"):
        assert repo.create(trade_date=D, strategy_id="s", engine=good).engine == good


def test_migrated_db_gets_the_same_check_as_a_fresh_one(tmp_path):
    """旧库 ALTER 上来也要带 CHECK —— 不留"老库没约束"的分叉(SQLite 实测支持)。"""
    p = tmp_path / "live.db"
    _make_v1_db(p)

    conn = connect(p)
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(
            "INSERT INTO agent_run (run_id, trade_date, strategy_id, status,"
            " created_at, engine) VALUES ('x','2024-06-26','s','pending','t','BOGUS')")


# ── engine 双臂接线 ───────────────────────────────────────────────────────

def _source():
    frames = {
        ("zt", D): pd.DataFrame({"code": ["600000"], "name": ["甲"],
                                 "boards": [3], "pct": [10.0]}),
        ("blowup", D): pd.DataFrame({"code": ["300001"], "name": ["乙"], "pct": [3.0]}),
        ("dt", D): pd.DataFrame(), ("prev", D): pd.DataFrame(),
    }
    ohlcv = {"600000": pd.DataFrame({"date": [D], "open": [10.0], "high": [11.0],
                                     "low": [9.5], "close": [11.0], "volume": [1]})}
    return FakeSource(frames, [D], ohlcv)


def _service(transport=None, seen=None, **kw):
    conn = connect(":memory:")
    factories = {}
    if transport is not None:
        def _dsh(harness, llm, ctx):
            if seen is not None:
                seen.append(ctx)
            return DshSessionPolicy(harness, transport, base_env={
                "YOUZI_STRATEGY": ctx.strategy_ref,
                **({"YOUZI_ACCOUNT_CTX": ctx.account_context_path}
                   if ctx.account_context_path else {})})
        factories["dsh"] = _dsh
    return LiveDecisionService(
        source=_source(), llm=MockLLMClient(PICK), agent_runs=AgentRunRepository(conn),
        accounts=AccountRepo(conn), ops=OpsRepository(conn), model="mock",
        agent_factories=factories, **kw)


def test_direct_arm_unchanged_and_labelled(tmp_path):
    """R3:direct 臂零改动,只是多了一个如实记录的 engine 标签。"""
    run = _service().run(D, "seed", "A")
    assert run.status == "succeeded" and run.engine == DIRECT_ENGINE
    assert run.session_ref is None and run.raw_output == PICK
    assert len(run.prompt_fingerprint) == 16


def test_dsh_arm_records_engine_and_session_ref():
    t = FakeTransport(default_reply=PICK, session_ref="/sessions/ws/sid/session.jsonl.zstd")
    run = _service(t).run(D, "seed", "A", engine="dsh")
    assert run.status == "succeeded"
    assert run.engine == "dsh"
    assert run.session_ref == "/sessions/ws/sid/session.jsonl.zstd"
    assert run.raw_output == PICK                 # dsh 臂原文也落库(不经 LLMClient)
    assert len(run.prompt_fingerprint) == 16      # 审计字段两臂都自足
    assert [c["code"] for c in run.parsed_output()["decision"]["candidates"]] == ["600000"]


def test_unconfigured_engine_refused_before_run_is_created():
    """dsh 未装配 → 诚实拒绝,且**不留下**一条污染历史的运行记录。"""
    svc = _service()                              # 只装了 direct
    with pytest.raises(EngineNotAvailableError, match="未装配"):
        svc.run(D, "seed", "A", engine="dsh")
    assert svc.list_runs(D) == []


def test_unknown_engine_never_falls_back_to_direct():
    svc = _service(FakeTransport(default_reply=PICK))
    with pytest.raises(EngineNotAvailableError):
        svc.run(D, "seed", "A", engine="anthropic")
    assert svc.list_runs(D) == []


def test_transport_failure_becomes_failed_run_not_raise():
    t = FakeTransport(raises=RuntimeError("dsh 子进程炸了"), session_ref=None)
    run = _service(t).run(D, "seed", "A", engine="dsh")
    assert run.status == "failed"
    assert "dsh 子进程炸了" in (run.error or "")
    assert run.engine == "dsh"                    # 失败也要如实记 engine


def test_failed_run_after_a_good_turn_still_records_session_ref():
    """turn 成功、后续步骤炸了 → 会话依然存在,session_ref 必须落库供翻查。"""
    t = FakeTransport(default_reply=PICK,
                      session_ref="/sessions/ws/sid/session.jsonl.zstd")
    svc = _service(t)
    def _boom(*a, **k):
        raise RuntimeError("取价炸了")
    svc._entry_context = _boom          # decide 之后的一步
    run = svc.run(D, "seed", "A", engine="dsh")
    assert run.status == "failed" and "取价炸了" in (run.error or "")
    assert run.session_ref == "/sessions/ws/sid/session.jsonl.zstd"


def test_transport_raise_still_records_the_session_that_did_start():
    """turn 抛错 ≠ 没有会话:桥/会话在 initialize 阶段就建立了,日志通常已在盘上。

    没有 TurnResult 可承载 ref,故经 transport 的 last_session_ref 侧信道取——
    否则最该被翻开的那份日志在 live.db 里恒为 NULL,只能手工 glob 去找。
    """
    t = FakeTransport(raises=RuntimeError("起不来"),
                      session_ref="/sessions/ws/sid/session.jsonl.zstd")
    run = _service(t).run(D, "seed", "A", engine="dsh")
    assert run.status == "failed"
    assert run.session_ref == "/sessions/ws/sid/session.jsonl.zstd"


def test_no_session_at_all_is_honest_null_not_fabricated():
    """会话真没建起来(如 SDK 未装/组合文件坏)→ 诚实 NULL,不臆造一条路径。"""
    run = _service(FakeTransport(raises=RuntimeError("起不来"), session_ref=None)).run(
        D, "seed", "A", engine="dsh")
    assert run.status == "failed" and run.session_ref is None


def test_uncompleted_turn_lands_a_failed_run_not_a_fake_no_trade():
    """基础设施级 turn 失败必须记成 failed,不能伪装成"系统看过盘后选择空仓"。

    否则 dsh 臂天天产出假空仓、direct 臂同故障全是 failed,双臂对比被静默污染。
    """
    run = _service(FakeTransport(default_reply="", finish_reason="error")).run(
        D, "seed", "A", engine="dsh")
    assert run.status == "failed"
    assert "未正常收尾" in (run.error or "") and "'error'" in (run.error or "")


def test_completed_empty_turn_stays_a_succeeded_no_trade():
    """对照组:正常收尾 + 空输出 = 合法空仓 succeeded(与 direct 臂 malformed 对称)。"""
    run = _service(FakeTransport(default_reply="", finish_reason="completed")).run(
        D, "seed", "A", engine="dsh")
    assert run.status == "succeeded"
    assert run.parsed_output()["decision"]["candidates"] == []


# ── 失败路径的自足审计(session 格式无兼容承诺,live.db 必须自己站得住) ────

def test_failed_run_keeps_the_paid_turn_output_and_fingerprint():
    """turn 成功、后续炸掉:已花钱拿到的模型原文与提示指纹都不许丢。"""
    svc = _service(FakeTransport(default_reply=PICK))
    def _boom(*a, **k):
        raise RuntimeError("取价炸了")
    svc._entry_context = _boom
    run = svc.run(D, "seed", "A", engine="dsh")
    assert run.status == "failed"
    assert run.raw_output == PICK                    # 此前恒为 None
    assert len(run.prompt_fingerprint) == 16         # 此前恒为 ''


def test_direct_arm_failed_run_also_keeps_fingerprint():
    """direct 臂同样:LLM 抛错前提示已渲染完,指纹算得出就该落库。"""
    class _BoomLLM:
        def complete(self, system, user):
            raise RuntimeError("上游 502")
    conn = connect(":memory:")
    svc = LiveDecisionService(
        source=_source(), llm=_BoomLLM(), agent_runs=AgentRunRepository(conn),
        accounts=AccountRepo(conn), ops=OpsRepository(conn), model="mock")
    run = svc.run(D, "seed", "A")
    assert run.status == "failed" and "502" in (run.error or "")
    assert len(run.prompt_fingerprint) == 16


def test_never_ran_turn_records_none_not_empty_string():
    """"压根没拿到输出"与"模型回了空串"是两件事,别用同一个值表示。"""
    run = _service(FakeTransport(raises=RuntimeError("起不来"))).run(
        D, "seed", "A", engine="dsh")
    assert run.raw_output is None


# ── 冻结上下文文件建不出来时(⑤) ─────────────────────────────────────────

def test_unwritable_tmpdir_lands_a_failed_run_not_a_stuck_running(monkeypatch):
    """mkstemp 在 __enter__ 期执行:它炸掉不能让 run 永久停在 running。"""
    import youzi.application.live_decision as mod
    def _boom(*a, **k):
        raise OSError("No space left on device")
    monkeypatch.setattr(mod.tempfile, "mkstemp", _boom)
    run = _service(FakeTransport(default_reply=PICK)).run(D, "seed", "A", engine="dsh")
    assert run.status == "failed"                    # 不是 running,也不是裸抛
    assert "No space left" in (run.error or "")


def test_direct_arm_unaffected_by_tmpdir(monkeypatch):
    """direct 臂根本不写这个文件(enabled=False 在 mkstemp 之前短路)。"""
    import youzi.application.live_decision as mod
    def _boom(*a, **k):
        raise OSError("不该被调用")
    monkeypatch.setattr(mod.tempfile, "mkstemp", _boom)
    assert _service().run(D, "seed", "A").status == "succeeded"


# ── 种子目录一致性(⑥) ───────────────────────────────────────────────────

def test_context_carries_the_services_actual_seeds_dir(tmp_path):
    """桥必须被指到 service 实际用的种子目录,而不是各自默认值恰好相同。"""
    seen: list = []
    _service(FakeTransport(default_reply=PICK), seen=seen).run(
        D, "seed", "A", engine="dsh")
    assert seen[0].seeds_dir == str(SEEDS)


# ── 冻结账户上下文文件(R2:桥不连 live.db) ───────────────────────────────

def test_dsh_arm_hands_bridge_a_frozen_context_file():
    """ops 桥读到的,必须与 adopt 校验读的是同一份冻结世界。"""
    seen: list = []
    captured: dict = {}

    class _Peek(FakeTransport):
        def run_turn(self, system, user, *, env, session_id):
            path = env["YOUZI_ACCOUNT_CTX"]
            # 桥在 turn 期间读它 —— 用真的 ops_core 读,证明格式对得上
            captured["view"] = ops_core.account_view(ops_core.load_account_context(path))
            captured["path"] = path
            return super().run_turn(system, user, env=env, session_id=session_id)

    svc = _service(_Peek(default_reply=PICK), seen=seen)
    svc.record_fill(operation_id="op-1", account_id="A", trade_date=D,
                    code="600000", side="buy", price=10.0, qty=100)
    run = svc.run(D, "seed", "A", engine="dsh")

    assert captured["view"]["account_id"] == "A"
    assert captured["view"]["positions"] == [{"code": "600000", "qty": 100,
                                              "avg_cost": 10.0}]
    # 与落库的冻结上下文逐字同源
    assert run.account_context()["positions"]["600000"]["qty"] == 100
    # 用完即删:账户明细不留在磁盘上
    assert not Path(captured["path"]).exists()
    assert seen[0].strategy_ref == "seed" and seen[0].run_id == run.run_id


def test_direct_arm_writes_no_account_file():
    """direct 臂不写临时文件(R3 零改动:它压根不需要这条路径)。"""
    seen: list = []
    svc = _service(FakeTransport(default_reply=PICK), seen=seen)
    svc.run(D, "seed", "A", engine=DIRECT_ENGINE)
    assert seen == []            # dsh 工厂根本没被调用


def test_account_file_cleaned_up_even_on_failure():
    captured: dict = {}

    class _Peek(FakeTransport):
        def run_turn(self, system, user, *, env, session_id):
            captured["path"] = env["YOUZI_ACCOUNT_CTX"]
            raise RuntimeError("turn 炸了")

    run = _service(_Peek()).run(D, "seed", "A", engine="dsh")
    assert run.status == "failed"
    assert not Path(captured["path"]).exists()


def test_frozen_file_is_not_world_readable():
    """账户明细落盘必须 0600,不给同机其它用户看。"""
    captured: dict = {}

    class _Peek(FakeTransport):
        def run_turn(self, system, user, *, env, session_id):
            p = Path(env["YOUZI_ACCOUNT_CTX"])
            captured["mode"] = p.stat().st_mode & 0o077
            return super().run_turn(system, user, env=env, session_id=session_id)

    _service(_Peek(default_reply=PICK)).run(D, "seed", "A", engine="dsh")
    assert captured["mode"] == 0          # group/other 无任何权限


def test_bridge_env_never_carries_money_path_handles():
    """钱路径不进桥:env 里不该出现库路径之类能写账本的东西。"""
    t = FakeTransport(default_reply=PICK)
    _service(t).run(D, "seed", "A", engine="dsh")
    env = t.calls[0]["env"]
    assert "YOUZI_LIVE_DB" not in env
    blob = json.dumps(env)
    assert "live.db" not in blob
