import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
  rmdir,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAnalysisContext,
  validateAnalysis,
} from "./analysis-contract.mjs";
import { loadAnalysisConfiguration } from "./analysis-config.mjs";
import { DEFAULT_SYMBOLS, validateSymbols } from "./market-service.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const activeStates = new Set(["queued", "collecting", "running"]);
const failure = (code, message, httpStatus = 400) =>
  Object.assign(new Error(message), { code, httpStatus });
export const safeErrors = {
  MISSING_CREDENTIAL: "未配置 DeepSeek 凭据，请在本机配置后重试。",
  CONFIG_INVALID: "本机 Harness 配置不可用，请检查设置。",
  HARNESS_UNAVAILABLE: "官方 Harness 依赖不可用，请运行 npm ci。",
  NO_MARKET_DATA: "未取得可用的真实报价，本轮未调用模型。",
  INVALID_ANALYSIS: "模型报告未通过证据或输出契约校验，本轮没有有效分析结果。",
  HARNESS_TIMEOUT: "分析超过时间预算，已停止本轮运行。",
  CANCELLED: "本轮分析已取消。",
  HARNESS_FAILED:
    "Harness 本轮执行失败，请检查本机凭据、网络或模型可用性后重试。",
  HARNESS_AUTH_ERROR: "DeepSeek 认证失败，请检查本机凭据。",
  HARNESS_RATE_LIMIT: "DeepSeek 服务限流或额度不足，请稍后检查账户后重试。",
  HARNESS_AUTH_FAILED: "DeepSeek 认证失败，请检查本机凭据。",
  HARNESS_BALANCE_REQUIRED: "DeepSeek 账户额度不足，本轮没有生成有效报告。",
  HARNESS_RATE_LIMITED: "DeepSeek 服务限流，请稍后重试。",
  HARNESS_NOT_INSTALLED:
    "未找到固定版本的官方 Harness，请在 frontend 执行 npm ci。",
  HARNESS_VERSION_MISMATCH:
    "Harness 版本与本项目锁定版本不匹配，请执行 npm ci。",
  HARNESS_INCOMPLETE: "Harness 未确认研究轮次完成，本轮结果未被接受。",
  HARNESS_BUDGET_EXCEEDED: "本轮已超过步骤或工具调用预算，未生成有效报告。",
  INVALID_CONTEXT: "行情证据未通过快照契约校验，本轮未调用模型。",
  INTERRUPTED: "服务重启中断了上一轮分析，未自动重新调用模型。",
  STORAGE_FAILED: "本轮记录保存失败，结果未标记为完成。",
};

export function createAnalysisService({
  market,
  configure = loadAnalysisConfiguration,
  runHarness,
  directory = join(root, ".runtime/analysis"),
  now = () => new Date(),
  timeoutMs = 180000,
  storage = {},
} = {}) {
  if (!market) throw new TypeError("market service required");
  const files = {
    mkdir,
    readFile,
    writeFile,
    rename,
    unlink,
    rmdir,
    ...storage,
  };
  const runs = new Map();
  let activeRunId = null,
    latestRunId = null,
    starting = false,
    refreshPromise,
    saveQueue = Promise.resolve();
  let observedActiveId = null,
    ownedLock = null;
  const controllers = new Map();
  const finishing = new Map();
  const settledLocally = new Set();
  const lockPath = join(directory, ".analysis.lock.json");
  const recoveryPath = join(directory, ".analysis-recovery.lock");
  const stamp = () => now().toISOString();
  const publicRun = (run) => {
    if (!run) return null;
    const copy = structuredClone(run);
    delete copy.executionOwner;
    return copy;
  };
  const runtimeOnly = (config) => ({
    name: "DeepSeek Harness",
    version: config.runtime?.version || null,
    model: config.runtime?.model || "deepseek-flash",
    provider: "deepseek-official",
  });
  const busy = () =>
    failure(
      "ANALYSIS_BUSY",
      "已有分析正在运行，请等待原服务完成或在原服务取消。",
      409,
    );
  const storageFailure = () =>
    failure("STORAGE_FAILED", safeErrors.STORAGE_FAILED, 503);

  function ownerState(owner) {
    if (
      !owner ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      !/^[a-f0-9-]{36}$/.test(owner.token || "") ||
      !/^[a-f0-9-]{36}$/.test(owner.runId || "")
    )
      return "unknown";
    if (
      owner.workerPid !== undefined &&
      (!Number.isSafeInteger(owner.workerPid) || owner.workerPid <= 0)
    )
      return "unknown";
    const states = [owner.pid, owner.workerPid]
      .filter((pid) => pid !== undefined)
      .map((pid) => {
        try {
          process.kill(pid, 0);
          return "live";
        } catch (error) {
          return error.code === "ESRCH" ? "dead" : "unknown";
        }
      });
    return states.includes("live")
      ? "live"
      : states.includes("unknown")
        ? "unknown"
        : "dead";
  }
  async function inspectLock() {
    try {
      const text = await files.readFile(lockPath, "utf8");
      if (text.length > 2048) return { state: "unknown" };
      const owner = JSON.parse(text);
      return { state: ownerState(owner), owner };
    } catch (error) {
      return { state: error.code === "ENOENT" ? "none" : "unknown" };
    }
  }
  async function acquireLock(runId) {
    const owner = {
      pid: process.pid,
      token: randomUUID(),
      runId,
      createdAt: stamp(),
    };
    try {
      await files.mkdir(directory, { recursive: true, mode: 0o700 });
    } catch {
      throw storageFailure();
    }
    const claim = async () => {
      await files.writeFile(lockPath, JSON.stringify(owner), {
        flag: "wx",
        mode: 0o600,
      });
      ownedLock = owner;
    };
    try {
      await claim();
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw storageFailure();
    }
    let observed = await inspectLock();
    if (observed.state === "none") {
      try {
        await claim();
        return;
      } catch (error) {
        if (error.code !== "EEXIST") throw storageFailure();
      }
      throw busy();
    }
    if (observed.state !== "dead") throw busy();
    // Serialize stale-owner removal, so two contenders cannot unlink a newly acquired lock.
    try {
      await files.mkdir(recoveryPath, { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") throw busy();
      throw storageFailure();
    }
    try {
      observed = await inspectLock();
      if (observed.state === "dead") await files.unlink(lockPath);
      else if (observed.state !== "none") throw busy();
      try {
        await claim();
      } catch (error) {
        if (error.code === "EEXIST") throw busy();
        throw storageFailure();
      }
    } finally {
      await files.rmdir(recoveryPath);
    }
  }
  async function releaseLock() {
    if (!ownedLock) return;
    const expected = ownedLock;
    const observed = await inspectLock();
    if (observed.state !== "none") {
      if (observed.owner?.token !== expected.token) throw storageFailure();
      await files.unlink(lockPath);
    }
    ownedLock = null;
  }
  async function recordWorker(run, pid) {
    if (!ownedLock || !Number.isSafeInteger(pid) || pid <= 0)
      throw storageFailure();
    const owner = { ...ownedLock, workerPid: pid };
    const temporary = `${lockPath}.${randomUUID()}.tmp`;
    try {
      await files.writeFile(temporary, JSON.stringify(owner), {
        flag: "wx",
        mode: 0o600,
      });
      await files.rename(temporary, lockPath);
      ownedLock = owner;
      run.executionOwner = { ...owner };
    } catch {
      throw storageFailure();
    } finally {
      try {
        await files.unlink(temporary);
      } catch (error) {
        if (error.code !== "ENOENT") throw storageFailure();
      }
    }
  }
  async function readStored(path) {
    const text = await files.readFile(path, "utf8");
    if (text.length > 1024 * 1024) throw new Error("invalid persisted run");
    const run = JSON.parse(text);
    if (
      !/^[a-f0-9-]{36}$/.test(run.id) ||
      ![...activeStates, "completed", "failed", "cancelled"].includes(
        run.status,
      )
    )
      throw new Error("invalid persisted run");
    if (run.status === "completed")
      run.result = validateAnalysis(run.result, run.context);
    return run;
  }
  function failedRun(run, code) {
    const next = {
      ...run,
      status: code === "CANCELLED" ? "cancelled" : "failed",
      error: {
        code,
        message: code === "INVALID_CONTEXT" && run.researchDate
          ? `${run.researchDate} 的完整日线缺失或未通过证据校验，本轮未调用模型。`
          : safeErrors[code],
      },
      completedAt: stamp(),
    };
    delete next.result;
    return next;
  }

  async function initialize() {
    if (activeRunId || starting) return;
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      const lock = await inspectLock();
      observedActiveId = ["live", "unknown"].includes(lock.state)
        ? lock.owner?.runId || latestRunId
        : null;
      try {
        let run = await readStored(join(directory, "latest.json"));
        const localTerminal = settledLocally.has(run.id)
          ? runs.get(run.id)
          : null;
        // A terminal file is not published until its owner finishes all disk work and releases the lock.
        if (
          localTerminal &&
          activeStates.has(run.status) &&
          !activeStates.has(localTerminal.status)
        ) {
          // A failed disk cannot erase the explicit nondurable STORAGE_FAILED result in this process.
          run = localTerminal;
        } else if (
          ["live", "unknown"].includes(lock.state) &&
          lock.owner?.runId === run.id &&
          !activeStates.has(run.status)
        ) {
          run = {
            ...run,
            status: "running",
            completedAt: null,
            result: null,
            error: null,
          };
        } else if (activeStates.has(run.status)) {
          const previousState =
            lock.state === "none"
              ? ownerState(run.executionOwner)
              : lock.owner?.runId === run.id
                ? lock.state
                : "unknown";
          if (previousState === "dead") {
            try {
              await acquireLock(run.id);
              const current = await readStored(join(directory, "latest.json"));
              if (
                current.id === run.id &&
                activeStates.has(current.status) &&
                ownerState(current.executionOwner) === "dead"
              ) {
                run = failedRun(current, "INTERRUPTED");
                await persist(run);
              } else run = current;
              await releaseLock();
              observedActiveId = null;
            } catch (error) {
              if (ownedLock) {
                try {
                  await releaseLock();
                } catch {}
              }
              if (error.code !== "ANALYSIS_BUSY") throw storageFailure();
              observedActiveId = run.id;
            }
          } else observedActiveId ||= run.id;
        }
        runs.set(run.id, run);
        latestRunId = run.id;
      } catch {
        /* Missing or invalid stored output cannot become an invented report. */
      }
    })().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }
  function persist(run) {
    const body = JSON.stringify(run, null, 2) + "\n";
    const save = async () => {
      const temporary = [];
      try {
        await files.mkdir(join(directory, run.id), {
          recursive: true,
          mode: 0o700,
        });
        for (const destination of [
          join(directory, run.id, "report.json"),
          join(directory, "latest.json"),
        ]) {
          const path = `${destination}.${randomUUID()}.tmp`;
          temporary.push(path);
          await files.writeFile(path, body, { mode: 0o600, flag: "wx" });
          await files.rename(path, destination);
        }
      } catch {
        throw storageFailure();
      } finally {
        for (const path of temporary) {
          try {
            await files.unlink(path);
          } catch (error) {
            if (error.code !== "ENOENT") throw storageFailure();
          }
        }
      }
    };
    saveQueue = saveQueue.catch(() => {}).then(save);
    return saveQueue;
  }
  function progress(run, stage, message) {
    if (!activeStates.has(run.status)) return;
    run.progress.push({ at: stamp(), stage, message });
    if (run.progress.length > 40)
      run.progress.splice(0, run.progress.length - 40);
  }
  async function status() {
    await initialize();
    const config = await configure();
    return {
      configured: !!config.configured,
      runtime: runtimeOnly(config),
      credentialSource: config.credentialSource || null,
      activeRunId: activeRunId || observedActiveId,
      latestRun: publicRun(runs.get(activeRunId || latestRunId)),
      setupMessage:
        config.setupMessage || safeErrors[config.code] || "请检查本机配置。",
    };
  }
  async function start(input = {}) {
    await initialize();
    if (starting || activeRunId || observedActiveId) throw busy();
    starting = true;
    try {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((k) => !["symbols", "researchDate"].includes(k))
      )
        throw failure(
          "INVALID_REQUEST",
          "请求仅支持 symbols 和 researchDate 字段。",
        );
      const researchDate = input.researchDate;
      if (researchDate !== undefined) {
        const parsed =
          typeof researchDate === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(researchDate)
            ? Date.parse(`${researchDate}T00:00:00Z`)
            : NaN;
        const today = new Date(now().getTime() + 8 * 3600_000)
          .toISOString()
          .slice(0, 10);
        if (
          !Number.isFinite(parsed) ||
          new Date(parsed).toISOString().slice(0, 10) !== researchDate ||
          researchDate >= today
        )
          throw failure(
            "INVALID_REQUEST",
            "researchDate 必须为北京时间今天之前的有效日期（YYYY-MM-DD）。",
          );
      }
      const symbols = validateSymbols(input.symbols || DEFAULT_SYMBOLS);
      if (symbols.length > 8)
        throw failure(
          "INVALID_REQUEST",
          "每轮最多分析 4 个指数与前 4 只自选，共 8 个证券。",
        );
      const config = await configure();
      if (!config.configured)
        throw failure(
          config.code || "MISSING_CREDENTIAL",
          config.setupMessage || safeErrors.MISSING_CREDENTIAL,
          503,
        );
      const run = {
        id: randomUUID(),
        status: "queued",
        createdAt: stamp(),
        completedAt: null,
        symbols,
        runtime: runtimeOnly(config),
        progress: [],
        result: null,
        error: null,
      };
      if (researchDate !== undefined) run.researchDate = researchDate;
      try {
        await acquireLock(run.id);
      } catch (error) {
        if (ownedLock) {
          try {
            await releaseLock();
          } catch {}
        }
        throw error.code === "ANALYSIS_BUSY" ? error : storageFailure();
      }
      run.executionOwner = { ...ownedLock };
      progress(
        run,
        "queued",
        researchDate
          ? `已创建 ${researchDate} 历史日线研究任务，准备获取并冻结真实行情。`
          : "已创建只读研究任务，准备获取并冻结真实行情。",
      );
      runs.set(run.id, run);
      activeRunId = run.id;
      latestRunId = run.id;
      const controller = new AbortController();
      controllers.set(run.id, controller);
      try {
        await persist(run);
      } catch {
        runs.delete(run.id);
        activeRunId = null;
        controllers.delete(run.id);
        try {
          await releaseLock();
        } catch {}
        throw storageFailure();
      }
      for (const [id, item] of runs)
        if (runs.size > 30 && !activeStates.has(item.status) && id !== run.id)
          runs.delete(id);
      void execute(run, config, controller).catch(() => {});
      return publicRun(run);
    } finally {
      starting = false;
    }
  }
  async function execute(run, config, controller) {
    let timedOut = false;
    let resolveFinished;
    const lifecycle = {
      sealed: false,
      done: new Promise((resolve) => {
        resolveFinished = resolve;
      }),
    };
    finishing.set(run.id, lifecycle);
    const deadline = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const guard = () => {
      if (controller.signal.aborted)
        throw failure(timedOut ? "HARNESS_TIMEOUT" : "CANCELLED", "");
    };
    let terminal;
    try {
      guard();
      run.status = "collecting";
      progress(
        run,
        "collecting",
        run.researchDate
          ? `读取截至 ${run.researchDate} 的完整日 K；其他日期的报价不进入本轮证据。`
          : "读取报价及完整交易日日 K；不会发送模拟账户或订单。",
      );
      // Finish historical reads before freezing quote time; later evidence cannot enter this run.
      const histories = [];
      for (let i = 0; i < run.symbols.length; i += 4) {
        guard();
        const group = await Promise.allSettled(
          run.symbols.slice(i, i + 4).map((symbol) => market.history(symbol)),
        );
        for (const item of group)
          if (item.status === "fulfilled") histories.push(item.value);
      }
      guard();
      const snapshot = await market.snapshot(run.symbols);
      guard();
      if (
        !run.researchDate &&
        (snapshot.cache?.state === "unavailable" ||
          !snapshot.quotes?.some(
            (q) => Number.isFinite(q.last) && q.last > 0 && q.quotedAt,
          ))
      )
        throw failure("NO_MARKET_DATA", "");
      const context = buildAnalysisContext(snapshot, {
        histories,
        researchDate: run.researchDate,
      });
      run.snapshotId = context.snapshotId;
      run.context = context;
      run.status = "running";
      progress(
        run,
        "snapshot",
        run.researchDate
          ? `${run.researchDate} 历史日线已冻结，所有判断必须引用本轮证据编号。`
          : "行情已冻结，所有判断必须引用本轮证据编号。",
      );
      await persist(run);
      guard();
      const invoke =
        runHarness || (await import("./harness/runner.mjs")).runHarnessAnalysis;
      const output = await invoke({
        snapshot,
        context,
        apiKey: config.apiKey,
        signal: controller.signal,
        runDirectory: join(directory, run.id, "harness"),
        dshCliPath: config.cliPath,
        model: config.runtime.model,
        timeoutMs: Math.max(1000, timeoutMs - 20000),
        onWorkerStarted: ({ pid }) => recordWorker(run, pid),
        onEvent: (event) => {
          if (controller.signal.aborted) return;
          const type = event?.type || event?.stage;
          if (type === "tool_call" || type === "tool-call")
            progress(
              run,
              "tool",
              `Harness 工具调用：${["read_market_snapshot", "read_strategy_context", "submit_analysis"].includes(event.tool || event.name || event.toolName) ? event.tool || event.name || event.toolName : "证据工具"}`,
            );
          else if (type === "session")
            progress(
              run,
              "harness",
              "官方 Harness 会话已启动，正在基于冻结证据分析。",
            );
        },
      });
      guard();
      const result = validateAnalysis(output.analysis, context);
      progress(
        run,
        "validated",
        "报告已通过证券范围、证据引用与输出契约校验。",
      );
      terminal = {
        ...run,
        result,
        status: "completed",
        completedAt: stamp(),
        error: null,
      };
      if (output.harness)
        terminal.runtime = {
          ...run.runtime,
          sessionId: output.harness.sessionId || null,
          steps: output.harness.steps ?? null,
          toolCalls: output.harness.toolCalls ?? null,
        };
    } catch (error) {
      const code = timedOut
        ? "HARNESS_TIMEOUT"
        : controller.signal.aborted
          ? "CANCELLED"
          : safeErrors[error.code]
            ? error.code
            : error.code === "ABORT_ERR"
              ? "CANCELLED"
              : "HARNESS_FAILED";
      terminal = failedRun(run, code);
    }
    clearTimeout(deadline);
    try {
      await persist(terminal);
      // Cancellation while the final write was pending still wins before publication.
      if (controller.signal.aborted && terminal.status === "completed") {
        terminal = failedRun(run, timedOut ? "HARNESS_TIMEOUT" : "CANCELLED");
        await persist(terminal);
      }
    } catch {
      terminal = failedRun(run, "STORAGE_FAILED");
      try {
        await persist(terminal);
      } catch {
        /* Explicitly report nondurable failure; never publish the model result. */
      }
    }
    lifecycle.sealed = true;
    try {
      await releaseLock();
    } catch {
      terminal = failedRun(run, "STORAGE_FAILED");
      try {
        await persist(terminal);
      } catch {}
    }
    // No file writes or worker activity may remain after a terminal state becomes visible.
    delete run.result;
    Object.assign(run, terminal);
    settledLocally.add(run.id);
    controllers.delete(run.id);
    if (activeRunId === run.id) activeRunId = null;
    observedActiveId = null;
    finishing.delete(run.id);
    resolveFinished();
  }
  async function get(id) {
    await initialize();
    const run = runs.get(id);
    if (!run) throw failure("NOT_FOUND", "没有找到该分析记录。", 404);
    return publicRun(run);
  }
  async function cancel(id) {
    await initialize();
    const run = runs.get(id);
    if (!run) throw failure("NOT_FOUND", "没有找到该分析记录。", 404);
    if (!activeStates.has(run.status)) return publicRun(run);
    const controller = controllers.get(id);
    if (!controller) throw busy();
    const lifecycle = finishing.get(id);
    if (lifecycle?.sealed) {
      await lifecycle.done;
      return publicRun(run);
    }
    // Keep an active status until the worker stops and its terminal record is durable.
    if (!controller.signal.aborted) {
      run.cancelRequestedAt = stamp();
      progress(
        run,
        "cancelling",
        "已请求取消，正在等待本轮执行退出并保存最终状态。",
      );
      controller.abort();
    }
    return publicRun(run);
  }
  return { status, start, get, cancel };
}
