import http from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createMarketService, validateSymbols } from "./market-service.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4173);
const market = createMarketService();
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};
const allowed = new Set([
  "index.html",
  "app.js",
  "data.js",
  "market-ui.js",
  "styles.css",
  "favicon.svg",
]);
const server = http.createServer(async (req, res) => {
  if (!["GET", "HEAD"].includes(req.method)) {
    res.writeHead(405);
    res.end();
    return;
  }
  try {
    const url = new URL(req.url, "http://localhost");
    const pathname = decodeURIComponent(url.pathname);
    if (
      pathname === "/api/market/snapshot" ||
      pathname === "/api/market/history"
    ) {
      // HEAD never performs an upstream request. All symbols pass the fixed market allowlist.
      const symbols = validateSymbols(
        pathname.endsWith("history")
          ? [url.searchParams.get("symbol") || "sh000001"]
          : url.searchParams.get("symbols") || undefined,
      );
      if (pathname.endsWith("history") && symbols.length !== 1)
        throw new RangeError("Expected one symbol");
      if (req.method === "HEAD") {
        res.writeHead(200, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      const data = pathname.endsWith("snapshot")
        ? await market.snapshot(symbols)
        : await market.history(symbols[0]);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(data));
      return;
    }
    const name = pathname === "/" ? "index.html" : pathname.slice(1);
    const file = resolve(root, name);
    if (!file.startsWith(root + sep) || !allowed.has(name)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      "Content-Type": types[extname(file)] || "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch (error) {
    const invalid =
      error instanceof RangeError ||
      error instanceof URIError ||
      error instanceof TypeError;
    res.writeHead(invalid ? 400 : 503, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        error: invalid ? "无效请求或不支持的证券代码" : "行情服务暂不可用",
      }),
    );
  }
});
server.listen(port, "127.0.0.1", () =>
  console.log(`Lunhui frontend preview: http://127.0.0.1:${port}`),
);
