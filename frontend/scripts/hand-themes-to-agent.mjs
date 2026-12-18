// One-off: hand the three themes an agent session put on the list on
// 2026-12-17 (JEPA, 网络安全·AI安全, 端侧AI·消费电子) to the agent, as the
// owner decided (docs/superpowers/specs/2026-12-17-pipeline-runs-itself-design.md,
// section three). One request to the workbench: POST /api/lines/decisions,
// by "owner", one theme.link a theme, each with its reason. "物理AI·机器人"
// and the three hardtech themes stay the owner's.
//
// Safe to run again: a theme already the agent's is left as it is (the ledger
// takes it as done, not as an error). A theme not on the list is said plainly
// and the others still go.
//
//   node scripts/hand-themes-to-agent.mjs --base http://127.0.0.1:4174 [--dry]
//
// There is no default address, so it never reaches a workbench by mistake:
// name the one meant. --dry prints the request and sends nothing.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HANDOVER = Object.freeze([
  Object.freeze({ themeId: "auto-20261217-01", name: "JEPA" }),
  Object.freeze({ themeId: "auto-20261217-02", name: "网络安全·AI安全" }),
  Object.freeze({ themeId: "auto-20261217-03", name: "端侧AI·消费电子" }),
]);
const USAGE = "用法：node scripts/hand-themes-to-agent.mjs --base http://127.0.0.1:4174 [--dry]";
const why = (name) =>
  `所有者 12-17 定的（设计稿《让题材线流程自己转起来》第三节）：会话 12-17 手工加的“${name}”交给 agent 管，` +
  "按涨停跟着走，连续 5 个交易日没有涨停就撤；会话写了说明的股票，名单满时也不挤掉。";

function baseOf(base) {
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new RangeError(`要写明工作台的地址。${USAGE}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new RangeError(`工作台的地址要是 http 或 https。${USAGE}`);
  return url.origin;
}

/**
 * Send the handover. Resolves to the workbench's answer ({ applied, records,
 * refused: [{ index, themeId, name, reason }] }), or { dry: true, body } for
 * a dry run.
 * @throws {RangeError} without a usable address; {Error} when the workbench answers with an error.
 */
export async function handOver({ base, fetchImpl = fetch, dry = false, log = (line) => console.log(line) }) {
  const origin = baseOf(base);
  const body = {
    by: "owner",
    decisions: HANDOVER.map(({ themeId, name }) => ({ kind: "theme.link", themeId, owner: "agent", why: why(name) })),
  };
  if (dry) {
    log(`不发，只看要发什么（POST ${origin}/api/lines/decisions）：`);
    log(JSON.stringify(body, null, 2));
    return { dry: true, body };
  }
  const session = await fetchImpl(`${origin}/api/session`);
  if (!session.ok) throw new Error(`工作台的令牌没拿到：HTTP ${session.status}`);
  const { requestToken } = await session.json();
  const res = await fetchImpl(`${origin}/api/lines/decisions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workbench-Token": requestToken },
    body: JSON.stringify(body),
  });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`工作台没收：HTTP ${res.status} ${answer?.error?.message ?? ""}`.trim());
  const refused = (answer.refused ?? []).map((r) => ({ ...r, themeId: HANDOVER[r.index]?.themeId ?? null, name: HANDOVER[r.index]?.name ?? null }));
  for (const record of answer.records ?? []) log(`记下了：${record.text}（${record.id}）`);
  for (const r of refused) log(`没交上：${r.name ?? `第 ${r.index + 1} 条`}，${r.reason}`);
  if (!answer.applied && !refused.length) log("三个题材都已经归 agent 管了，这次没有改动。");
  return { applied: answer.applied, records: answer.records ?? [], refused };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let base = null;
  let dry = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base") base = args[++i] ?? null;
    else if (args[i] === "--dry") dry = true;
    else {
      console.error(`不认识的参数：${args[i]}\n${USAGE}`);
      process.exit(2);
    }
  }
  handOver({ base, dry })
    .then((result) => process.exit(result.refused?.length ? 1 : 0))
    .catch((error) => {
      console.error(error?.message ?? error);
      process.exit(error instanceof RangeError ? 2 : 1);
    });
}
