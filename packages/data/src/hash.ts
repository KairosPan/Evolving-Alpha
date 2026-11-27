import { createHash } from "node:crypto";

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function canon(value: unknown, path: string): string {
  if (value === undefined) throw new Error(`canonicalJson: undefined at ${path}`);
  if (value === null) return "null";
  switch (typeof value) {
    case "number":
      if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number at ${path}`);
      return JSON.stringify(value);
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v, i) => canon(v, `${path}[${i}]`)).join(",")}]`;
      }
      const obj = value as Record<string, unknown>;
      const parts = Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canon(obj[k], `${path}.${k}`)}`);
      return `{${parts.join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson: unsupported ${typeof value} at ${path}`);
  }
}

/** Deterministic JSON: keys sorted recursively, no whitespace; rejects non-finite numbers and undefined. */
export function canonicalJson(value: unknown): string {
  return canon(value, "$");
}
