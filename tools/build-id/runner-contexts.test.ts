import { describe, expect, it } from "vitest";
import {
  type Analysis,
  analyzeRunnerContexts,
  diskTree,
  HEALTH_ENTRY,
  listHashHolds,
  outputKey,
  type SourceTree,
} from "./runner-contexts.ts";

// P12-13 AC-8: the runner-context list and the wiring table of every claim path, from the import
// graph of this commit's source.
const CRON = "apps/web/src/app/api/jobs/run/route.ts";
// The eleven server modules the reviewer's read-only audit of 2026-12-11 names (Not Verified there).
const KNOWN = [
  "admin-routes",
  "automatic-learning-routes",
  "capture-staging",
  "export-routes",
  "lesson-review-routes",
  "media-routes",
  "org-routes",
  "privacy-routes",
  "processing-routes",
  "source-routes",
  "voice-routes",
].map((name) => `apps/web/src/server/${name}.ts`);
const PROVIDER_CHECKS = "packages/core/src/eval/provider-checks.ts";

const real = analyzeRunnerContexts();

/** The disk tree with some files replaced or added. */
function overlay(files: Record<string, string>): SourceTree {
  const disk = diskTree();
  return {
    read: (path) => (path in files ? files[path] : disk.read(path)),
    list: (directory) => [
      ...new Set([
        ...disk.list(directory),
        ...Object.keys(files).filter((path) => path.startsWith(`${directory}/`)),
      ]),
    ],
  };
}

const CRON_TEXT = diskTree().read(CRON) as string;
/** Lines of the cron route: text appended to it starts on the next line. */
const CRON_LINES = CRON_TEXT.split("\n").length - 1;
const FIXTURE_NS = "apps/web/src/server/fixture-ns.ts";

/** The analysis with text appended to the cron route, and other files added. */
function withCron(extra: string, files: Record<string, string> = {}): Analysis {
  return analyzeRunnerContexts({ tree: overlay({ [CRON]: `${CRON_TEXT}${extra}`, ...files }) });
}

const providerRow = (analysis: Analysis) =>
  analysis.sites.find((site) => site.site.startsWith(`${PROVIDER_CHECKS}:`));

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

// The source analysis of the whole web app takes a few seconds per run.
describe("runner-context list (AC-8)", { timeout: 120_000 }, () => {
  it("has the cron route, the health route and a member for each known runner module", () => {
    const { list, closure } = real;
    const runners = list.members.filter((member) => member.kind === "runner");
    expect(runners.map((member) => member.entry)).toContain(CRON);
    expect(list.members).toContainEqual({
      entry: HEALTH_ENTRY,
      kind: "health",
      output: "/api/health/route",
    });
    for (const module of KNOWN)
      expect(
        runners.some((member) => closure(member.entry).has(module)),
        `a route that loads ${module}`,
      ).toBe(true);
    // Presence, not a count: every route that loads one of the eleven is a member.
    const entries = new Set(runners.map((member) => member.entry));
    for (const entry of [...new Set(list.members.map((member) => member.entry))]) {
      if (KNOWN.some((module) => closure(entry).has(module))) expect(entries.has(entry)).toBe(true);
    }
  });

  it("wires every claim path of every member to the generated value or sets it aside with a reason", () => {
    const { list } = real;
    // The delivery report quotes this line: members, wiring rows and failures on the real tree.
    console.info(
      `runner-context list: ${list.members.length} members, ${list.wiring.length} wiring rows, ${list.failures.length} failures`,
    );
    expect(list.failures).toEqual([]);
    for (const row of list.wiring) {
      expect(["connected", "set aside"]).toContain(row.result);
      expect(row.reason.length).toBeGreaterThan(20);
      expect(row.route[0]).toBe(row.member);
    }
    const sites = new Set(list.wiring.map((row) => `${row.site} ${row.result}`));
    expect([...sites].filter((site) => site.startsWith("apps/web/src/server/jobs.ts"))).toEqual([
      expect.stringMatching(/^apps\/web\/src\/server\/jobs\.ts:\d+ connected$/),
      expect.stringMatching(/^apps\/web\/src\/server\/jobs\.ts:\d+ connected$/),
    ]);
  });

  it("sets evaluateAuxiliaryProvider aside with its written reason: no caller in the release domain", () => {
    const exclusion = real.list.exclusions.find((site) => site.site.startsWith(PROVIDER_CHECKS));
    expect(exclusion).toMatchObject({
      destination: "runDueJobs",
      enclosing: "evaluateAuxiliaryProvider",
      result: "set aside",
    });
    expect(exclusion?.reason).toMatch(/has no reference in the release domain.*found 0/s);
  });

  it("finds an added caller of that helper in the release domain and fails the path", () => {
    const route = "apps/web/src/app/api/fixture-evaluate/route.ts";
    const analysis = analyzeRunnerContexts({
      tree: overlay({
        [route]: `import { evaluateAuxiliaryProvider } from "@recalino/core/eval";
export async function GET() { await evaluateAuxiliaryProvider(undefined as never); return new Response(); }
`,
      }),
    });
    const site = analysis.sites.find((item) => item.site.startsWith(PROVIDER_CHECKS));
    expect(site?.result).toBe("unconnected");
    expect(site?.reason).toContain(`${route}:2`);
    expect(analysis.list.failures.join("\n")).toContain(`unconnected claim path ${site?.site}`);
    expect(analysis.list.members.map((member) => member.entry)).toContain(route);
  });

  it("fails a listed route whose second claim path gives no build, or one from another source", () => {
    for (const [build, expected] of [
      ["", "no build option"],
      ["build: process.env.SOME_BUILD,", "process.env.SOME_BUILD"],
    ] as const) {
      const helper = "apps/web/src/server/fixture-helper.ts";
      const route = "apps/web/src/app/api/fixture-run/route.ts";
      const analysis = analyzeRunnerContexts({
        tree: overlay({
          [helper]: `import { runDueJobs } from "@recalino/core/plt";
import { runJobsSoon } from "./jobs";
export async function helper(db: never) {
  runJobsSoon(["x"], 1);
  await runDueJobs(db, [], { deadline: new Date(), ${build} });
}
`,
          [route]: `import { helper } from "../../../server/fixture-helper";
export async function GET() { await helper(undefined as never); return new Response(); }
`,
        }),
      });
      const failed = analysis.list.wiring.filter(
        (row) => row.member === route && row.result === "unconnected",
      );
      expect(failed.map((row) => row.site)).toEqual([`${helper}:5`]);
      expect(failed[0]?.build).toContain(expected);
      expect(analysis.list.failures.join("\n")).toContain(`unconnected claim path ${helper}:5`);
      // The same route's other path is connected through runJobsSoon.
      expect(
        analysis.list.wiring.some((row) => row.member === route && row.result === "connected"),
      ).toBe(true);
    }
  });

  it("keeps the head's own dynamic imports resolved: no failure, the helper still set aside", () => {
    expect(real.list.failures).toEqual([]);
    expect(providerRow(real)?.result).toBe("set aside");
    // The reason claims only what the search resolves.
    expect(providerRow(real)?.reason).toContain("by a literal key in brackets");
    expect(providerRow(real)?.reason).toContain(
      "any other use of a namespace object, an imported name that names no export, a require made by createRequire that loads a source path, import = and export = are analysis failures",
    );
    expect(providerRow(real)?.reason).toContain("export default of a name");
  });

  // S1 (review 051): every way of reaching evaluateAuxiliaryProvider from the cron route, by the
  // real analysis on the head's tree with the cron route changed in memory.
  // Each shape appends two lines: an import (or an empty line), then the use.
  const USE = `${CRON}:${CRON_LINES + 2}`;
  const NS = `import * as ev from "@recalino/core/eval";\n`;
  const call = (callee: string) =>
    `export async function POST() { await ${callee}(undefined as never); return new Response(); }\n`;
  const resolvedShapes: Array<[string, string, Record<string, string>]> = [
    [
      "V1 named import and a direct call",
      `import { evaluateAuxiliaryProvider } from "@recalino/core/eval";\n${call("evaluateAuxiliaryProvider")}`,
      {},
    ],
    ["V2 namespace import read by a dot", `${NS}${call("ev.evaluateAuxiliaryProvider")}`, {}],
    [
      "V3 namespace import read by a literal key in brackets",
      `${NS}${call('ev["evaluateAuxiliaryProvider"]')}`,
      {},
    ],
    [
      "V4 namespace import destructured with a literal key",
      `${NS}export async function POST() { const { evaluateAuxiliaryProvider: f } = ev; await f(undefined as never); return new Response(); }\n`,
      {},
    ],
    [
      "V6 namespace import of a module that has export * as",
      `import * as b from "../../../../server/fixture-ns";\n${call("b.evns.evaluateAuxiliaryProvider")}`,
      { [FIXTURE_NS]: `export * as evns from "@recalino/core/eval";\n` },
    ],
    [
      "V7 named import of an export * as, read by a dot",
      `import { evns } from "../../../../server/fixture-ns";\n${call("evns.evaluateAuxiliaryProvider")}`,
      { [FIXTURE_NS]: `export * as evns from "@recalino/core/eval";\n` },
    ],
    [
      "V10 awaited dynamic import read by a dot",
      `\n${call('(await import("@recalino/core/eval")).evaluateAuxiliaryProvider')}`,
      {},
    ],
    [
      "V11 awaited dynamic import destructured",
      `\nexport async function POST() { const { evaluateAuxiliaryProvider } = await import("@recalino/core/eval"); await evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
      {},
    ],
    [
      "dynamic import handed to then, read by a dot",
      `\nexport async function POST() { await import("@recalino/core/eval").then((m) => m.evaluateAuxiliaryProvider(undefined as never)); return new Response(); }\n`,
      {},
    ],
  ];
  for (const [name, extra, files] of resolvedShapes)
    it(`fails the helper's claim path when the cron route reaches it: ${name}`, () => {
      const analysis = withCron(extra, files);
      const row = providerRow(analysis);
      expect(row?.result).toBe("unconnected");
      expect(row?.reason).toContain(
        `evaluateAuxiliaryProvider is referenced from the release domain at ${USE}`,
      );
      expect(analysis.list.failures.join("\n")).toContain(`unconnected claim path ${row?.site}`);
    });

  const opaqueShapes: Array<[string, string]> = [
    [
      "V5 namespace object bound to another name",
      `${NS}export async function POST() { const e2 = ev; await e2.evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
    ],
    [
      "V8 namespace object read by a key that is not a literal",
      `${NS}export async function POST() { const k = "evaluateAuxiliaryProvider" as const; await ev[k](undefined as never); return new Response(); }\n`,
    ],
    [
      "V9 namespace object passed as an argument",
      `${NS}export async function POST() { const run = (m: typeof ev) => m.evaluateAuxiliaryProvider(undefined as never); await run(ev); return new Response(); }\n`,
    ],
    [
      "dynamic import whose promise is passed on",
      `\nexport async function POST() { const p = import("@recalino/core/eval"); await (await p).evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
    ],
    [
      "namespace object destructured with a rest element",
      `${NS}export async function POST() { const { ...all } = ev; await all.evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
    ],
  ];
  for (const [name, extra] of opaqueShapes)
    it(`fails, with the file and line of the use, a namespace use it cannot resolve: ${name}`, () => {
      const analysis = withCron(extra);
      const failures = analysis.list.failures.join("\n");
      expect(failures).toMatch(
        new RegExp(`${escapeRegExp(USE)}: .*(namespace object|rest element)`),
      );
      // Not set aside for "zero references": the unresolved use may reach the helper.
      const row = providerRow(analysis);
      expect(row?.result).toBe("unconnected");
      expect(row?.reason).toContain(`may be reached through a module namespace object`);
      expect(row?.reason).toContain(USE);
      expect(failures).toContain(`unconnected claim path ${row?.site}`);
    });

  // S1 (review 052): a module namespace object handed on as a default export, a module loaded by a
  // require made with createRequire, and the TypeScript-only `import x = require` and `export =`.
  // Each shape puts the use in a middle module and a real call in the cron route; the result is
  // either "resolved" (the helper's path fails with the caller's line) or an explicit failure at
  // the file and line of the use.
  const MID = "apps/web/src/server/fixture-mid.ts";
  const MID2 = "apps/web/src/server/fixture-mid2.ts";
  const FROM_CRON = (path: string) =>
    `../../../../server/${path.split("/").pop()?.replace(/\.ts$/, "")}`;
  const nsDefault = (expression: string) =>
    `import * as ev from "@recalino/core/eval";\nexport default ${expression};\n`;
  const defaultCallers: Array<[string, string, Record<string, string>]> = [
    [
      "a default import read by a literal key",
      `import d from "${FROM_CRON(MID)}";\n${call('d["evaluateAuxiliaryProvider"]')}`,
      {},
    ],
    [
      "import { default as d }, read by a dot",
      `import { default as d } from "${FROM_CRON(MID)}";\n${call("d.evaluateAuxiliaryProvider")}`,
      {},
    ],
    [
      "export { default } from the middle module, then a default import",
      `import d from "${FROM_CRON(MID2)}";\n${call("d.evaluateAuxiliaryProvider")}`,
      { [MID2]: `export { default } from "./fixture-mid";\n` },
    ],
  ];
  const wrapped: Array<[string, string]> = [
    ["parentheses", "(ev)"],
    ["as", "ev as typeof ev"],
    ["satisfies", "ev satisfies typeof ev"],
    ["non-null", "ev!"],
    ["type assertion", "<typeof ev>ev"],
    ["nested wrappers", "((ev as typeof ev)!)"],
  ];
  for (const [wrapper, expression] of wrapped)
    for (const [caller, extra, files] of defaultCallers)
      it(`S1 G1: resolves a namespace default export under ${wrapper}, through ${caller}`, () => {
        const analysis = withCron(extra, { [MID]: nsDefault(expression), ...files });
        const row = providerRow(analysis);
        expect(row?.result).toBe("unconnected");
        expect(row?.reason).toContain(
          `evaluateAuxiliaryProvider is referenced from the release domain at ${USE}`,
        );
        expect(analysis.list.failures.join("\n")).toContain(`unconnected claim path ${row?.site}`);
      });

  const explicitShapes: Array<[string, string, string, number]> = [
    ["G2 export default require()", `export default require("@recalino/core/eval");\n`, "d", 1],
    ["G2 export default (require())", `export default (require("@recalino/core/eval"));\n`, "d", 1],
    [
      "G2 export default await import()",
      `export default await import("@recalino/core/eval");\n`,
      "d",
      1,
    ],
    [
      "G2 export default (await import())",
      `export default (await import("@recalino/core/eval"));\n`,
      "d",
      1,
    ],
    [
      "G3 const require = createRequire()",
      `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const run = () => require("@recalino/core/eval").evaluateAuxiliaryProvider(undefined as never);\n`,
      "run",
      3,
    ],
    [
      "G3 const q = createRequire(); q()",
      `import { createRequire } from "node:module";\nconst q = createRequire(import.meta.url);\nexport const run = () => q("@recalino/core/eval").evaluateAuxiliaryProvider(undefined as never);\n`,
      "run",
      3,
    ],
    [
      "G3 createRequire() called at once with a relative path",
      `import { createRequire } from "node:module";\n\nexport const run = () => createRequire(import.meta.url)("./lesson-review-routes");\n`,
      "run",
      3,
    ],
    [
      "G4 import x = require()",
      `import x = require("@recalino/core/eval");\nexport const run = () => x.evaluateAuxiliaryProvider(undefined as never);\n`,
      "run",
      1,
    ],
    ["G4 export = ev", `import * as ev from "@recalino/core/eval";\nexport = ev;\n`, "d", 2],
  ];
  for (const [name, mid, binding, line] of explicitShapes)
    it(`S1: fails explicitly, with the file and line of the use: ${name}`, () => {
      const importLine =
        binding === "d"
          ? `import d from "${FROM_CRON(MID)}";\n${call("d.evaluateAuxiliaryProvider")}`
          : `import { run } from "${FROM_CRON(MID)}";\n${call("run")}`;
      const analysis = withCron(importLine, { [MID]: mid });
      const failures = analysis.list.failures.join("\n");
      expect(failures).toContain(`${MID}:${line}: `);
      // Not "set aside" for zero references: the unresolved use may reach the helper.
      const row = providerRow(analysis);
      expect(row?.result).toBe("unconnected");
      expect(failures).toContain(`unconnected claim path ${row?.site}`);
    });

  // S1 (rework 6): the other ways to reach a require function. Each shape puts a real call of
  // evaluateAuxiliaryProvider in the cron route (or in a middle module the route loads); the result
  // is an explicit failure at the file and line of the use, with "any module" as its target, so the
  // helper's claim path is unconnected. The names are the review's.
  const EVAL = `"@recalino/core/eval"`;
  const loadThen = (loader: string) =>
    `export async function POST() { await ${loader}.evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`;
  const requireShapes: Array<[string, string, Record<string, string>, string]> = [
    [
      "63 const q = require; q(...)",
      `\nexport async function POST() { const q = require; await q(${EVAL}).evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
      {},
      USE,
    ],
    ["64 (0, require)(...)", `\n${loadThen(`(0, require)(${EVAL})`)}`, {}, USE],
    ["65 require.call(null, ...)", `\n${loadThen(`require.call(null, ${EVAL})`)}`, {}, USE],
    ["66 module.require(...)", `\n${loadThen(`module.require(${EVAL})`)}`, {}, USE],
    [
      "77 process.getBuiltinModule('module').createRequire(...)",
      `\n${loadThen(`process.getBuiltinModule("module").createRequire(import.meta.url)(${EVAL})`)}`,
      {},
      USE,
    ],
    [
      "79 createRequire re-exported through a module of the source",
      `import { createRequire } from "${FROM_CRON(MID)}";\n${loadThen(`createRequire(import.meta.url)(${EVAL})`)}`,
      { [MID]: `export { createRequire } from "node:module";\n` },
      `${MID}:1`,
    ],
    [
      "80 require('node:module').createRequire(...)",
      `\n${loadThen(`require("node:module").createRequire(import.meta.url)(${EVAL})`)}`,
      {},
      USE,
    ],
    [
      "81 createRequire by destructuring the default import of node:module",
      `import nm from "node:module";\nexport async function POST() { const { createRequire } = nm; await createRequire(import.meta.url)(${EVAL}).evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
      {},
      USE,
    ],
    [
      "82 const cr = createRequire; cr(...)",
      `import { createRequire } from "node:module";\nexport async function POST() { const cr = createRequire; await cr(import.meta.url)(${EVAL}).evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
      {},
      USE,
    ],
    ["83 globalThis.require(...)", `\n${loadThen(`globalThis.require(${EVAL})`)}`, {}, USE],
    [
      "84 createRequire from an awaited import of node:module",
      `\nexport async function POST() { const { createRequire } = await import("node:module"); await createRequire(import.meta.url)(${EVAL}).evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
      {},
      USE,
    ],
    ['85 eval("require")(...)', `\n${loadThen(`eval("require")(${EVAL})`)}`, {}, USE],
    [
      "89 a createRequire result loads the source through a path with a node_modules segment",
      `import { createRequire } from "node:module";\n${loadThen(`createRequire(import.meta.url)("pdfjs-dist/../../node_modules/@recalino/core/src/eval/index.ts")`)}`,
      {},
      USE,
    ],
    [
      '92 ["@recalino/core/eval"].map(require)',
      `\n${loadThen(`[${EVAL}].map(require)[0]`)}`,
      {},
      USE,
    ],
    [
      "93 const o = { require }; o.require(...)",
      `\nexport async function POST() { const o = { require }; await o.require(${EVAL}).evaluateAuxiliaryProvider(undefined as never); return new Response(); }\n`,
      {},
      USE,
    ],
    ["94 require.main.require(...)", `\n${loadThen(`require.main.require(${EVAL})`)}`, {}, USE],
    [
      "the Function constructor",
      `\n${loadThen(`new Function("return require")()(${EVAL})`)}`,
      {},
      USE,
    ],
    [
      "__non_webpack_require__ called with a source path",
      `\n${loadThen(`__non_webpack_require__(${EVAL})`)}`,
      {},
      USE,
    ],
  ];
  for (const [name, extra, files, where] of requireShapes)
    it(`S1 rework 6: fails explicitly, with the file and line of the use, for any module: ${name}`, () => {
      const analysis = withCron(extra, files);
      const failures = analysis.list.failures.join("\n");
      expect(failures).toContain(`${where}: `);
      // The use may load any module: the helper's path is not set aside for zero references.
      const row = providerRow(analysis);
      expect(row?.result).toBe("unconnected");
      expect(row?.reason).toContain("may be reached through");
      expect(row?.reason).toContain(where);
      expect(failures).toContain(`unconnected claim path ${row?.site}`);
    });

  it("S1: fails an imported name that reaches no export, and keeps the head's own createRequire use", () => {
    const analysis = withCron(
      `import { notThere } from "${FROM_CRON(MID)}";\n${call("notThere")}`,
      { [MID]: `export const here = 1;\n` },
    );
    expect(analysis.list.failures.join("\n")).toContain(
      `${USE}: "notThere" is imported from ${MID} as "notThere", which names no export`,
    );
    // apps/web/src/server/pdf-preparer.ts uses createRequire only as nativeRequire.resolve.bind.
    expect(real.list.failures).toEqual([]);
    expect(
      real.list.members.some((member) =>
        real.closure(member.entry).has("apps/web/src/server/pdf-preparer.ts"),
      ),
    ).toBe(true);
  });

  it("follows aliases, namespace access and values passed on, conservatively", () => {
    const route = "apps/web/src/app/api/fixture-alias/route.ts";
    const analysis = analyzeRunnerContexts({
      tree: overlay({
        [route]: `import * as plt from "@recalino/core/plt";
const run = plt.runDueJobs;
export async function GET() { await run(undefined as never, [], { deadline: new Date() }); return new Response(); }
`,
      }),
    });
    const row = analysis.list.wiring.find((item) => item.site === `${route}:2`);
    expect(row).toMatchObject({ result: "unconnected", call: false });
  });

  it("has a stable sha256 over the canonical list, bound to its content", () => {
    const again = analyzeRunnerContexts();
    expect(again.list.sha256).toBe(real.list.sha256);
    expect(real.list.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(listHashHolds(real.list)).toBe(true);
    expect(listHashHolds({ ...real.list, exclusions: [] })).toBe(false);
  });

  it("maps a source entry to its build output key", () => {
    expect(outputKey(CRON)).toBe("/api/jobs/run/route");
    expect(outputKey("apps/web/src/app/(learner)/today/page.tsx")).toBe("/(learner)/today/page");
  });
});
