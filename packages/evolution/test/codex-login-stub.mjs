// Preloaded only by the E4/E5 child-process tests. Keep the real model and effort,
// but never inspect any login files or start a Codex subprocess.
import { registerHooks } from "node:module";
export { DEFAULT_MODEL, HARNESS_VERSION, REASONING_EFFORT } from "../../../apps/research-worker/lib/codex-runtime.mjs";

const cli = new URL("../src/cli.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === cli && specifier.endsWith("/lib/codex-runtime.mjs"))
      return { shortCircuit: true, url: import.meta.url };
    return nextResolve(specifier, context);
  },
});

export function checkCodexLogin() {
  if (!process.argv.some((arg) => ["--live", "--live-agent", "--live-proposer"].includes(arg))) process.exit(70);
  if (process.env.TEST_CODEX_LOGIN !== "yes") throw Object.assign(new Error("test-only"), { code: "MISSING_CREDENTIAL" });
  return { cliPath: "/unused", version: "test", home: "/unused" };
}
