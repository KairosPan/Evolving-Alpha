// Counts the book paragraphs the running app cites. No argument: show how the
// list in references/lunhui/in-app.json differs from the code. --write: rewrite it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, scanInApp } from "./memory-book.mjs";

const dir = join(REPO_ROOT, "references", "lunhui");
const bookIds = new Set(JSON.parse(readFileSync(join(dir, "paragraphs.json"), "utf8")).map((p) => p.id));
const scan = scanInApp(REPO_ROOT, bookIds);
const target = join(dir, "in-app.json");

if (process.argv.includes("--write")) {
  writeFileSync(target, `${JSON.stringify(scan, null, 2)}\n`);
  console.log(`写入 ${target}：${Object.keys(scan.paragraphs).length} 段。`);
} else {
  let old = {};
  try {
    old = JSON.parse(readFileSync(target, "utf8")).paragraphs ?? {};
  } catch {
    console.log("清单读不到。");
  }
  const now = scan.paragraphs;
  const gone = Object.keys(old).filter((id) => !(id in now));
  const added = Object.keys(now).filter((id) => !(id in old));
  console.log(`清单里有、代码里没有：${gone.join("、") || "无"}`);
  console.log(`代码里有、清单里没有：${added.join("、") || "无"}`);
}
