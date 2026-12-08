import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

// Ruling 2026-12-08 (AGENTS.md): every DENIED reply sets isError, so exit-status clients
// (mcpfs, scripts) fail on a denial. A new reply site that forgets the flag fails here.
test("deny flag: every one-line DENIED text return in the top-level sources also sets isError: true", () => {
  const missing: string[] = [];
  for (const file of readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    readFileSync(`${import.meta.dir}/${file}`, "utf8").split("\n").forEach((line, i) => {
      if (/content: \[\{ type: "text"(?: as const)?, text: [`"]DENIED: /.test(line) && !line.includes("isError: true")) missing.push(`${file}:${i + 1}`);
    });
  }
  expect(missing).toEqual([]);
});
