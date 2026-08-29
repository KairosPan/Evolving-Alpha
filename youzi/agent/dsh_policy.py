# youzi/agent/dsh_policy.py
"""dsh 臂:把一次 live 决策跑在 headless DeepSeek Harness session 里。

与 `LLMAgentPolicy` **只差中间那一跳**——提示渲染(`agent/prompt.py`)与鲁棒解析
(`agent/parse.py`)是同两个模块,所以 direct 与 dsh 两臂可以放上同一把尺对比;
不同的只是"这段提示交给谁去跑":direct 交给一次 chat completion,dsh 交给一个
带只读工具面的 headless agent session,后者可以自己钻取 ≤as_of 的行情/H/账户。

**as-of 防火墙**:`YOUZI_AS_OF` 由 `decide()` 从 `state.date` **自己算出来**,不由
调用方传入——上界与决策日结构上同源,没有"调用方传错一个日期"的缝。它带外注入
桥进程(env),模型没有任何工具能改它。

**提示形状的诚实说明**:dsh 的 system prompt 归 agent spine 所有(实测
`DSH_SYSTEM_PROMPT` 在 0.1.1rc1 被忽略,见 `docs/findings/2026-08-29-w2-recon.md`),
所以 H 渲染与盘面**一起**作为 turn 输入送进去。两臂的**内容**逐字相同,差别只在
system/user 的角色边界——对比时这是已知且唯一的形状差异,不是随手的实现选择。

SDK 符号**只在 `SdkTransport` 一处出现且 lazy import**:SDK 仍是 rc 版、API 面随
上游浮动,漂移时只改这一个类;离线测试走 `FakeTransport`,永不触网、不需要 SDK。
"""
from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass, field
from datetime import date as Date
from pathlib import Path
from typing import Literal, Protocol

from youzi.agent.parse import parse_decision
from youzi.agent.prompt import build_system_prompt, build_user_prompt
from youzi.agent.retrieval import (
    DEFAULT_MEMORY_BUDGET,
    DEFAULT_SKILL_BUDGET,
    DEFAULT_TRIAL_SLOTS,
)
from youzi.eval.decision import DecisionPackage
from youzi.harness.harness import HarnessState
from youzi.schemas.market import MarketState
from youzi.universe.universe import CandidateUniverse


TURN_COMPLETED = "completed"


class TurnFailedError(RuntimeError):
    """turn 没有正常收尾(基础设施级失败),**不是**模型给了个坏答案。

    两者必须分开:模型胡说 → `parse_decision` 兜底成空仓,是一条合法的
    succeeded 运行;而 turn 本身炸了(流中断 / 超时 / 上游不可达)→ 这次决策
    根本没发生,必须落 failed。SDK 在后者不抛异常、照常返回一个
    `final_response=''` 的 RunResult,两种情形在返回值上长得一模一样——
    靠 `finish_reason` 才分得开。分不开的后果是 dsh 臂天天产出"假空仓",
    而 direct 臂同样故障下全是 failed,双臂对比被静默污染。
    """


@dataclass(frozen=True)
class TurnResult:
    """一次 dsh turn 的产物。

    `session_ref` 是**尽力定位**的会话日志路径(可能为 None):session 格式
    `version=0` 无兼容承诺,审计不能押在它身上——live.db 里的
    `prompt_fingerprint` / `raw_output` 才是自足的审计字段,session 只是加分项。
    """
    final_text: str
    session_ref: str | None = None
    finish_reason: str | None = None


def ensure_turn_completed(finish_reason: str | None, *,
                          session_ref: str | None = None) -> None:
    """turn 收尾状态闸门:非 `completed`(含 None)→ `TurnFailedError`。

    `completed` + 空 `final_text` **不在**本闸门管辖范围:那是模型确实回了空,
    交给 `parse_decision` 兜底成空仓,与 direct 臂的 malformed 语义对称。
    """
    if finish_reason == TURN_COMPLETED:
        return
    where = f";会话日志 {session_ref}" if session_ref else ""
    raise TurnFailedError(
        f"dsh turn 未正常收尾:finish_reason={finish_reason!r}"
        f"(期望 {TURN_COMPLETED!r}){where}")


class DshTransport(Protocol):
    """"把一段提示跑成一次 turn"的最小缝。实现体:SdkTransport / FakeTransport。"""

    def run_turn(self, system: str, user: str, *,
                 env: dict[str, str], session_id: str) -> TurnResult: ...


def _discover_session_ref(session_root: str | None, session_id: str) -> str | None:
    """在 session_root 下找本次会话的日志文件。

    **发现而非拼接**:实测布局是 `{root}/{cwd 派生 slug}/{session_id}/session.jsonl.zstd`
    (zstd 压缩、按 workspace 分层),不是文档暗示的 `{root}/{id}.jsonl`。上游随时
    可能再改,所以这里 glob 而不是拼路径,找不到就诚实返回 None——审计不依赖它。
    """
    if not session_root:
        return None
    root = Path(session_root)
    if not root.is_dir():
        return None
    for pattern in (f"**/{session_id}/session.jsonl*", f"**/{session_id}.jsonl*"):
        for p in sorted(root.glob(pattern)):
            return str(p)
    return None


class SdkTransport:
    """薄适配 `deepseek_harness.DeepSeekHarness`(**唯一**出现 SDK 符号的地方)。

    每次决策起一个子进程实例:进程边界即会话边界,一次决策的工具面/env/会话状态
    不会漏进下一次。构造只记参数,`run_turn` 才 import + 起进程——没装 SDK 的
    离线环境 import 本模块不会炸。
    """

    def __init__(self, *, cordis: str | Path, cwd: str | Path,
                 session_root: str | Path, model: str = "deepseek-v4-flash",
                 provider: str = "deepseek-official",
                 base_url: str | None = None, api_key: str | None = None,
                 request_timeout_seconds: float | None = 600.0) -> None:
        self._cordis = str(cordis)
        self._cwd = str(cwd)
        self._session_root = str(session_root)
        self._model = model
        self._provider = provider
        self._base_url = base_url
        self._api_key = api_key
        self._timeout = request_timeout_seconds
        # 即便 run_turn 抛错也留下的会话定位:炸掉的 turn 最该被翻开,而异常路径
        # 没有 TurnResult 可以承载它,故走这条实例侧信道供编排层读。
        self.last_session_ref: str | None = None

    def run_turn(self, system: str, user: str, *,
                 env: dict[str, str], session_id: str) -> TurnResult:
        try:
            from deepseek_harness import DeepSeekHarness, DeepSeekHarnessConfig
        except ImportError as e:      # 诚实报错,不假装 dsh 臂可用
            raise RuntimeError(
                "未安装 deepseek-harness-sdk,dsh 臂不可用;"
                "装法:uv pip install --prerelease=allow deepseek-harness-sdk") from e

        cfg = DeepSeekHarnessConfig(
            cordis=self._cordis, cwd=self._cwd, session_root=self._session_root,
            model=self._model, provider=self._provider,
            base_url=self._base_url, api_key=self._api_key,
            env=dict(env), request_timeout_seconds=self._timeout)
        harness = DeepSeekHarness(cfg)
        harness.start()
        res = None
        try:
            # spine 拥有 system prompt(DSH_SYSTEM_PROMPT 实测无效),故整段一起送
            res = harness.run(f"{system}\n\n{user}", session_id=session_id)
        finally:
            harness.close()             # 先 close 让 sessions 插件 flush 完
            # 成功与失败都做一次发现:会话在 initialize 阶段就建立了,turn 炸掉
            # 不代表盘上没有日志。发现本身失败绝不能盖掉真正的错误。
            try:
                self.last_session_ref = _discover_session_ref(
                    (res.session_root if res else None) or self._session_root,
                    (res.session_id if res else None) or session_id)
            except OSError:
                self.last_session_ref = None

        ensure_turn_completed(res.finish_reason, session_ref=self.last_session_ref)
        return TurnResult(final_text=res.final_response or "",
                          session_ref=self.last_session_ref,
                          finish_reason=res.finish_reason)


@dataclass
class FakeTransport:
    """离线测试替身:回放预设 final_text,并把收到的每一跳原样记下来供断言。

    **忠实性要点**:它跑与 `SdkTransport` 同一个 `ensure_turn_completed` 闸门、
    同样在异常路径上留 `last_session_ref`。替身若比真身宽松,测试绿了也只是绿了
    替身——`finish_reason` 这条恰恰是真身身上出过问题的地方。

    `replies` 逐次弹出(耗尽后回落 `default_reply`);`raises` 非 None 时直接抛
    (测"transport 炸了 → 落 failed run 而不是裸抛");`finish_reason` 非
    `completed` 时按真身语义抛 `TurnFailedError`。
    """
    replies: list[str] = field(default_factory=list)
    default_reply: str = ""
    session_ref: str | None = "fake://session"
    finish_reason: str = TURN_COMPLETED
    raises: Exception | None = None
    calls: list[dict] = field(default_factory=list)
    last_session_ref: str | None = None

    def run_turn(self, system: str, user: str, *,
                 env: dict[str, str], session_id: str) -> TurnResult:
        self.calls.append({"system": system, "user": user,
                           "env": dict(env), "session_id": session_id})
        self.last_session_ref = self.session_ref      # 会话已建,抛错也留得下定位
        if self.raises is not None:
            raise self.raises
        ensure_turn_completed(self.finish_reason, session_ref=self.session_ref)
        reply = self.replies.pop(0) if self.replies else self.default_reply
        return TurnResult(final_text=reply, session_ref=self.session_ref,
                          finish_reason=self.finish_reason)


class DshSessionPolicy:
    """`DecisionPolicy` 实现:一次 decide = 一个 headless dsh session。

    `base_env` 由调用方给(`YOUZI_SNAPSHOT` / `YOUZI_STRATEGY` / `YOUZI_ACCOUNT_CTX`
    / `DEEPSEEK_API_KEY` 之类),`YOUZI_AS_OF` 由本类按 `state.date` 覆盖写入——
    调用方**改不掉**决策日的上界,这是防火墙不靠纪律的那一半。
    """

    def __init__(self, harness: HarnessState, transport: DshTransport, *,
                 base_env: dict[str, str] | None = None,
                 session_prefix: str = "youzi",
                 injection: Literal["full", "retrieval"] = "full",
                 skill_budget: int = DEFAULT_SKILL_BUDGET,
                 memory_budget: int = DEFAULT_MEMORY_BUDGET,
                 trial_slots: int = DEFAULT_TRIAL_SLOTS) -> None:
        self._harness = harness
        self._transport = transport
        self._base_env = dict(base_env or {})
        self._session_prefix = session_prefix
        self._injection: Literal["full", "retrieval"] = injection
        self._skill_budget = skill_budget
        self._memory_budget = memory_budget
        self._trial_slots = trial_slots
        self._phase_prior: str | None = None
        self.last_turn: TurnResult | None = None      # 供编排层取 session_ref 落库
        # 与 direct 臂 `_RecordingLLM` 同一算法、同一截断:两臂指纹可直接对比,
        # 且 live.db 的审计不依赖 session 日志还读不读得动
        self.prompt_fingerprint: str = ""

    @property
    def base_env(self) -> dict[str, str]:
        """带外注入给桥进程的基础环境(只读副本;供装配层测试与审计断言)。"""
        return dict(self._base_env)

    @property
    def session_ref(self) -> str | None:
        """会话定位。turn 抛错时没有 TurnResult,回落 transport 的侧信道——
        炸掉的那次会话日志通常**已经在盘上**,不该因为异常就报告成 NULL。"""
        if self.last_turn is not None:
            return self.last_turn.session_ref
        return getattr(self._transport, "last_session_ref", None)

    def _session_id(self, day: Date) -> str:
        """一次决策一个会话:同日重跑不会污染上一次的会话状态。"""
        return f"{self._session_prefix}-{day.isoformat()}-{uuid.uuid4().hex[:8]}"

    def _env_for(self, day: Date) -> dict[str, str]:
        # as_of 最后写,盖掉 base_env 里任何同名值(带外钳制不可被调用方绕过)
        return {**self._base_env, "YOUZI_AS_OF": day.isoformat()}

    def decide(self, state: MarketState, universe: CandidateUniverse) -> DecisionPackage:
        system = build_system_prompt(self._harness, injection=self._injection,
                                     phase_prior=self._phase_prior,
                                     skill_budget=self._skill_budget,
                                     memory_budget=self._memory_budget,
                                     trial_slots=self._trial_slots)
        user = build_user_prompt(state, universe)
        self.prompt_fingerprint = hashlib.sha256(
            f"{system}\x00{user}".encode("utf-8")).hexdigest()[:16]
        turn = self._transport.run_turn(system, user, env=self._env_for(state.date),
                                        session_id=self._session_id(state.date))
        self.last_turn = turn
        # 与 direct 臂同一个解析器:幻觉 code 过滤、malformed → 空仓兜底
        pkg = parse_decision(turn.final_text, state.date, universe)
        self._phase_prior = pkg.regime_read or None
        return pkg


__all__ = ["DshSessionPolicy", "DshTransport", "FakeTransport", "SdkTransport",
           "TurnResult", "TurnFailedError", "ensure_turn_completed",
           "TURN_COMPLETED"]
