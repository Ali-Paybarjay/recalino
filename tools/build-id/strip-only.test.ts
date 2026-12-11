// P12-13: the web build runs tools/build-id with plain node (apps/web/package.json, script build),
// and next build loads tools/build-id/stages.ts from the adapter. Node only strips types there, so
// syntax it cannot strip (a parameter property, an enum, a namespace) or a type-only name imported
// without `type` breaks the build before next build. vitest and tsc translate the code in full and
// miss both, so this test runs every module of that chain through node's own strip-only mode and
// then loads each entry in a real node process.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { ROOT } from "./common.ts";

/** What node loads in the build chain: the two commands, and the adapter next build loads. */
const ENTRIES = [
  "tools/build-id/generate.ts",
  "tools/build-id/check.ts",
  "tools/build-id/stages.ts",
  "apps/web/tools/native-build-adapter.mjs",
];

const RELATIVE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;

/** Every repository module reachable through relative imports from the entries. */
function chainModules(): string[] {
  const seen = new Set<string>();
  const queue = ENTRIES.map((entry) => join(ROOT, entry));
  while (queue.length > 0) {
    const path = queue.pop() as string;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readFileSync(path, "utf8");
    for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
      const target = resolve(dirname(path), match[1] as string);
      if (/\.(ts|mjs|js)$/.test(target) && existsSync(target)) queue.push(target);
    }
  }
  return [...seen].map((path) => relative(ROOT, path)).sort();
}

describe("the build chain runs under node type stripping only", () => {
  const modules = chainModules();

  it("walks the generator, the checker, the stages and the adapter", () => {
    for (const path of [
      "tools/build-id/common.ts",
      "tools/build-id/generate.ts",
      "tools/build-id/check.ts",
      "tools/build-id/output.ts",
      "tools/build-id/runner-contexts.ts",
      "tools/build-id/stages.ts",
      "tools/build-id/state.ts",
      "apps/web/tools/native-build-adapter.mjs",
    ])
      expect(modules).toContain(path);
    expect(modules.filter((path) => path.endsWith(".test.ts"))).toEqual([]);
  });

  it("the strip-only check rejects a parameter property (the check is not vacuous)", () => {
    expect(() =>
      stripTypeScriptTypes("class A { constructor(private readonly b: number) {} }"),
    ).toThrow(/parameter property/i);
  });

  it.each(modules.filter((path) => path.endsWith(".ts")))(
    "%s has only erasable TypeScript syntax",
    (path) => {
      const text = readFileSync(join(ROOT, path), "utf8");
      expect(() => stripTypeScriptTypes(text, { mode: "strip" })).not.toThrow();
    },
  );

  it.each(ENTRIES)(
    "%s loads in a plain node process",
    (entry) => {
      const url = pathToFileURL(join(ROOT, entry)).href;
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 60_000 },
      );
      expect(result.stderr).not.toMatch(/ERR_|SyntaxError|does not provide an export/);
      expect(result.status).toBe(0);
    },
    90_000,
  );
});
