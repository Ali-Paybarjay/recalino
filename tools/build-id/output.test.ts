import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GENERATED, PLACEHOLDER, ROOT, sha256 } from "./common.ts";
import { buildIdModule, type RunRecord } from "./generate.ts";
import { checkOutputs, findClaimCalls, fingerprintProblems, markerValues } from "./output.ts";
import {
  analyzeRunnerContexts,
  diskTree,
  type RunnerList,
  type SourceTree,
} from "./runner-contexts.ts";
import { localOutputs } from "./stages.ts";
import {
  CRON,
  fixtureList,
  HEALTH,
  heldShapes,
  loadShapes,
  makeRoot,
  markerChunk,
  markerChunkAt,
  OTHER_SHA,
  routes,
  SHA,
  startShapes,
  writeOutput,
} from "./test/fixture.ts";

// P12-13 AC-9 and AC-13: the checker rules on a build output, with the named negative cases.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const disk = { read: (path: string) => readFileSync(path, "utf8") };
const reader = {
  read(path: string) {
    try {
      return disk.read(path);
    } catch {
      return undefined;
    }
  },
};

function run(value: string, list: RunnerList): RunRecord {
  return {
    runId: "run-1",
    method: "fixture",
    tool: "1.0.0",
    startedAt: 0,
    rowId: value === PLACEHOLDER ? "R07" : "R01",
    mode: value === PLACEHOLDER ? "no-identifier" : "release",
    value,
    generatedSha256: sha256(buildIdModule(value)),
    listSha256: list.sha256,
    listMembers: list.members.length,
    closed: false,
  };
}

function check(
  pages: Record<string, string>,
  options: {
    value?: string;
    list?: RunnerList;
    generated?: string;
    edge?: string[];
    trace?: boolean;
    runValue?: string;
    chunk310?: string;
  } = {},
) {
  const root = makeRoot();
  roots.push(root);
  const value = options.value ?? SHA;
  const list = options.list ?? fixtureList();
  const output = writeOutput(root, pages, {
    edge: options.edge,
    trace: options.trace,
    chunk310: options.chunk310,
  });
  const local = localOutputs(output.distDir);
  const result = checkOutputs({
    list,
    run: run(options.runValue ?? value, list),
    generatedText: options.generated ?? buildIdModule(options.runValue ?? value),
    outputs: local.outputs,
    unknownGroups: local.unknownGroups,
    reader,
    fingerprintProblems: fingerprintProblems(diskTree(root)),
    baseDir: output.distDir,
  });
  return {
    ...result,
    reasons: [...local.problems.map((p) => `output_read: ${p}`), ...result.reasons],
  };
}

const good = (value = SHA) => ({
  [CRON]: routes.cron(value),
  [HEALTH]: routes.health(value),
  "/api/profile/route": routes.definitionOnly(),
});

// The source analysis of the whole web app takes a few seconds per run.
describe("checker rules on the build output (AC-9)", { timeout: 120_000 }, () => {
  it("passes a complete release output and a complete no-identifier output", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check(good(value), { value });
      expect(result.reasons).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.outputsChecked).toBe(2);
      expect(result.markerOccurrences).toBe(2);
      expect(result.mappingSha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("(a) fails a stale generated file and a stale output", () => {
    const staleFile = check(good(), { generated: buildIdModule(OTHER_SHA) });
    expect(staleFile.reasons).toContain("generated_file_not_from_this_run");
    const staleOutput = check(good(OTHER_SHA), { runValue: SHA });
    expect(staleOutput.reasons).toContain(`marker_value_not_generated: ${OTHER_SHA}`);
  });

  it("(b) fails a required output whose marker was removed", () => {
    const result = check({ ...good(), [CRON]: routes.cronWithoutMarker() });
    expect(result.ok).toBe(false);
    expect(result.reasons).toContain(`marker_missing: ${CRON}`);
  });

  // S2 (review 051): rule 2 counts a marker only in executable code the entrypoint reaches.
  const CRON_FILE = "server/app/api/jobs/run/route.js";
  it("(b) shape A: fails a listed output whose only marker is in a function nothing calls", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check({ ...good(value), [CRON]: routes.cronDeadMarker(value) }, { value });
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(
        `marker_unreachable: ${CRON} (no marker in code reached from ${CRON_FILE}; not reached: ${CRON_FILE}:1)`,
      );
      expect(result.markerOccurrences).toBe(1);
    }
  });

  it("(b) shape B: fails a listed output whose only marker is in a module no module loads", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check(
        { ...good(value), [CRON]: routes.cronWithoutMarker() },
        { value, chunk310: markerChunk(value) },
      );
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(
        `marker_unreachable: ${CRON} (no marker in code reached from ${CRON_FILE}; not reached: server/chunks/310.js:1)`,
      );
      // The same module, loaded by the cron module and read by its build value, counts.
      const loaded = check(
        { ...good(value), [CRON]: routes.cronThroughModule() },
        { value, chunk310: markerChunk(value) },
      );
      expect(loaded.reasons).toEqual([]);
      // The health output loads chunk 310 too, without module 220: its own marker counts, not 220's.
      expect(loaded.markerOccurrences).toBe(2);
    }
  });

  // S2 (review 052): only the bootstrap's `<runtime>.s = <literal>` is a root, only a load on the
  // factory's own require (r(id), r.t(id, mode), r.bind(r, id), r.t.bind(r, id, mode)) is an edge,
  // and a load counts only in code the module reaches.
  const negatives: Array<[string, () => string, (value: string) => string]> = [
    [
      "V1 a number in another bootstrap call is not a root",
      routes.cronWithoutMarker,
      (value) => markerChunkAt(value, "0"),
    ],
    ["V2 a load inside a function nobody references", loadShapes.V2, markerChunk],
    ["V3 a chunk id in r.e() is not a module id", loadShapes.V3, markerChunk],
    [
      "X1 the mode number of r.t() is not a module id",
      loadShapes.X1,
      (value) => markerChunkAt(value, "19"),
    ],
    ["X2 a nested parameter with the require name", loadShapes.X2, markerChunk],
    ["X3 a nested module table that nothing uses", loadShapes.X3, markerChunk],
    ["X4 a load inside a factory nothing loads", loadShapes.X4, markerChunk],
    ["X5 a load in a function only an unreferenced function calls", loadShapes.X5, markerChunk],
    ["X6 the id in another bootstrap call", loadShapes.X6, markerChunk],
    ["X7 a lazy load in a variable nobody reads", loadShapes.X7, markerChunk],
    ["X8 a string equal to the id in a helper call", loadShapes.X8, markerChunk],
  ];
  for (const [name, cron, chunk] of negatives)
    it(`(b) S2 ${name}: the marker module does not run, so its marker does not count`, () => {
      for (const value of [SHA, PLACEHOLDER]) {
        const result = check({ ...good(value), [CRON]: cron() }, { value, chunk310: chunk(value) });
        expect(result.ok).toBe(false);
        expect(result.reasons).toContain(
          `marker_unreachable: ${CRON} (no marker in code reached from ${CRON_FILE}; not reached: server/chunks/310.js:1)`,
        );
        expect(result.reasons.filter((reason) => !reason.startsWith("marker_unreachable"))).toEqual(
          [],
        );
      }
    });

  it("(b) S2 C1: fails a marker module in the entry file that the known root does not load", () => {
    const result = check({ ...good(), [CRON]: loadShapes.C1(SHA) });
    expect(result.reasons).toContain(
      `marker_unreachable: ${CRON} (no marker in code reached from ${CRON_FILE}; not reached: ${CRON_FILE}:1)`,
    );
  });

  it("(b) S2 V4 and V4b: fails an entry whose root is not a literal, or names no factory", () => {
    for (const [cron, detail] of [
      [loadShapes.V4(SHA), "no `<runtime>.s = <literal>` start outside the module factories"],
      [loadShapes.V4b(SHA), "start 11 names no module factory of its files"],
    ] as const) {
      const result = check({ ...good(), [CRON]: cron });
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(`entry_root_unknown: ${CRON} (${detail})`);
    }
  });

  // S2 (rework 6): the start counts only as the one `.s = <literal>` outside the factories, on the
  // name bound to require("…webpack-runtime.js"), as the only argument of a call of that name, in
  // code the bootstrap reaches. Anything else is entry_root_unknown, and nothing is taken to run.
  const starts: Array<[string, () => string, string]> = [
    [
      "Y8 a second <runtime>.s=220 in a bootstrap function nothing references",
      startShapes.Y8,
      "more than one `.s =` start outside the module factories: t.s=220, t.s=10",
    ],
    [
      "Y9 .s=220 on another object of the bootstrap, beside the real start",
      startShapes.Y9,
      "more than one `.s =` start outside the module factories: q.s=220, t.s=10",
    ],
    [
      "Y9b the only .s start on another object, the runtime starting module 10 without .s",
      startShapes.Y9b,
      "the start q.s=220 is not on the runtime name t",
    ],
    [
      "Y10 a second .s=220 on the runtime object, not given to the runtime call",
      startShapes.Y10,
      "more than one `.s =` start outside the module factories: t.s=220, t.s=10",
    ],
    [
      "Y11 the only start in a function nothing references",
      startShapes.Y11,
      "the start t.s=220 is in code the bootstrap does not reach",
    ],
  ];
  for (const [name, cron, detail] of starts)
    it(`(b) S2 rework 6 ${name}: fails with entry_root_unknown for that output`, () => {
      for (const value of [SHA, PLACEHOLDER]) {
        const result = check(
          { ...good(value), [CRON]: cron() },
          { value, chunk310: markerChunk(value) },
        );
        expect(result.ok).toBe(false);
        expect(result.reasons).toContain(`entry_root_unknown: ${CRON} (${detail})`);
        // Nothing is taken to run: module 220's marker does not count.
        expect(result.markerOccurrences).toBe(1);
      }
    });

  it("(b) S2 rework 6: a start that is not the only argument of a runtime call fails", () => {
    const result = check({
      ...good(),
      [CRON]: routes.cron(SHA).replace("()=>t(t.s=10)", "()=>(t.s=10,t(10))"),
    });
    expect(result.reasons).toContain(
      `entry_root_unknown: ${CRON} (the start t.s=10 is not the only argument of a call of the runtime t)`,
    );
  });

  // Class B (rework 6): a function in an object or array literal that is a variable's value runs
  // only when that variable is read in code that runs.
  for (const [name, cron] of [
    ["Y4 r(220) in a method of an object literal held by a variable nothing reads", heldShapes.Y4],
    [
      "Y4b r(220) in an arrow of an object literal held by a variable nothing reads",
      heldShapes.Y4b,
    ],
    ["Y4c r(220) in an arrow of an array held by a variable nothing reads", heldShapes.Y4c],
  ] as const)
    it(`(b) class B ${name}: the marker module does not run`, () => {
      for (const value of [SHA, PLACEHOLDER]) {
        const result = check(
          { ...good(value), [CRON]: cron() },
          { value, chunk310: markerChunk(value) },
        );
        expect(result.ok).toBe(false);
        expect(result.reasons).toEqual([
          `marker_unreachable: ${CRON} (no marker in code reached from ${CRON_FILE}; not reached: server/chunks/310.js:1)`,
        ]);
      }
    });

  it("(b) class B M7: fails a marker in a method of an object literal held by a variable nothing reads", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check({ ...good(value), [CRON]: heldShapes.M7(value) }, { value });
      expect(result.reasons).toEqual([
        `marker_unreachable: ${CRON} (no marker in code reached from ${CRON_FILE}; not reached: ${CRON_FILE}:1)`,
      ]);
    }
  });

  it("(b) class B: counts the same object literal once the handler reads its variable", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check(
        { ...good(value), [CRON]: heldShapes.heldRead() },
        { value, chunk310: markerChunk(value) },
      );
      expect(result.reasons).toEqual([]);
      expect(result.markerOccurrences).toBe(2);
    }
  });

  it("(b) class B Y15: fails two factories with one module id in the files of one output", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check(
        { ...good(value), [CRON]: heldShapes.Y15() },
        { value, chunk310: markerChunk(value) },
      );
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(
        `module_id_duplicate: ${CRON} (220 in ${CRON_FILE}, server/chunks/310.js)`,
      );
    }
  });

  it("(b) S2 passes the loads that run: X9, L1 and r.bind(r, id) in an async function", () => {
    for (const cron of [loadShapes.X9(), loadShapes.L1(), loadShapes.bound()])
      for (const value of [SHA, PLACEHOLDER]) {
        const result = check(
          { ...good(value), [CRON]: cron },
          { value, chunk310: markerChunk(value) },
        );
        expect(result.reasons).toEqual([]);
        expect(result.markerOccurrences).toBe(2);
      }
  });

  it("counts a marker in a module-level constant that a called function reads", () => {
    for (const value of [SHA, PLACEHOLDER]) {
      const result = check({ ...good(value), [CRON]: routes.cronConcatenated(value) }, { value });
      expect(result.reasons).toEqual([]);
      expect(result.markerOccurrences).toBe(2);
    }
  });

  it("does not count a marker held by a shadowed name or by a variable nothing reads", () => {
    for (const cron of [routes.cronShadowedMarker(SHA), routes.cronUnreadMarker(SHA)]) {
      const result = check({ ...good(), [CRON]: cron });
      expect(result.ok).toBe(false);
      expect(result.reasons.join("\n")).toContain(`marker_unreachable: ${CRON}`);
    }
  });

  it("does not count a marker in a comment, a regular expression or a source map", () => {
    const root = makeRoot();
    roots.push(root);
    const output = writeOutput(root, { "/api/x/route": routes.markerInComment(SHA) });
    expect(markerValues(output.entries["/api/x/route"] as string, reader)).toEqual([]);
    const result = check({ ...good(), [HEALTH]: routes.markerInComment(SHA) });
    expect(result.reasons).toContain(`marker_missing: ${HEALTH}`);
  });

  it("(c) fails a runner output outside the list without the marker, but not a bundled definition", () => {
    for (const runner of [
      routes.unlistedRunner(),
      routes.unlistedThroughBarrel(),
      routes.concatenatedRunner(),
    ]) {
      const result = check({ ...good(), "/api/other/route": runner });
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(
        "unlisted_runner: /api/other/route (server/app/api/other/route.js:1 runDueJobs)",
      );
    }
    // The definition-only route of good() and a shadowed name: no path to a call, so no discovery.
    expect(check({ ...good(), "/api/other/route": routes.shadowedName() }).ok).toBe(true);
  });

  it("tells calls from definitions: the internal claim inside runDueJobs is not a call", () => {
    const root = makeRoot();
    roots.push(root);
    const output = writeOutput(root, good());
    const { calls, definitions } = findClaimCalls(
      [output.entries[CRON] as string, join(output.distDir, "server/chunks/300.js")],
      reader,
    );
    expect(definitions).toBe(2);
    expect(calls).toEqual([{ destination: "runDueJobs", file: output.entries[CRON], line: 1 }]);
  });

  it("(d) fails an empty list, a missing file, an unknown output group and another runtime", () => {
    const empty = fixtureList();
    const emptyList = check(good(), { list: { ...empty, members: [] } });
    expect(emptyList.reasons).toContain("list_empty");
    expect(emptyList.reasons).toContain("list_hash_mismatch");
    const missing = check({ [CRON]: routes.cron(SHA) });
    expect(missing.reasons).toContain(
      `member_output_missing: apps/web/src/app/api/health/route.ts (${HEALTH})`,
    );
    const untraced = check(good(), { trace: false });
    expect(untraced.reasons.join("\n")).toContain(
      "output_read: trace missing: app/api/jobs/run/route.js.nft.json",
    );
    const unknown = check({ ...good(), "/api/odd/handler": routes.definitionOnly() });
    expect(unknown.reasons).toContain(
      "unknown_output_group: app-paths-manifest.json /api/odd/handler",
    );
    const edge = check(good(), { edge: [CRON] });
    expect(edge.reasons).toContain(`member_runtime: ${CRON} edge`);
  });

  it("(7) fails a value that does not have the form of its mode", () => {
    expect(check(good("abc"), { value: "abc" }).reasons).toContain('value_form: release "abc"');
  });

  it("(j) fails a listed output with correct markers when one of its claim paths is not wired", () => {
    const site = "apps/web/src/server/fixture-helper.ts:5";
    for (const build of ["no build option", "process.env.SOME_BUILD"]) {
      const list = fixtureList({
        wiring: [
          {
            member: "apps/web/src/app/api/jobs/run/route.ts",
            site,
            destination: "runDueJobs",
            enclosing: "helper",
            call: true,
            build,
            result: "unconnected",
            reason: `build: ${build}`,
            route: [
              "apps/web/src/app/api/jobs/run/route.ts",
              "apps/web/src/server/fixture-helper.ts",
            ],
          },
        ],
        failures: [`unconnected claim path ${site} (runDueJobs): build: ${build}`],
      });
      const result = check(good(), { list });
      expect(result.ok).toBe(false);
      expect(result.reasons).toContain(
        `unconnected_path: apps/web/src/app/api/jobs/run/route.ts ${site}`,
      );
      expect(result.markerOccurrences).toBe(2);
    }
  });

  it("(j) passes the provider-check helper with its written exclusion and fails it once a caller is added", () => {
    const real = analyzeRunnerContexts().list;
    const passing = check(good(), { list: real });
    expect(passing.reasons.filter((reason) => reason.startsWith("unconnected"))).toEqual([]);
    const disk = diskTree();
    const route = "apps/web/src/app/api/fixture-evaluate/route.ts";
    // A named import, and (S1, review 051) a namespace object read by a literal key in brackets.
    for (const text of [
      `import { evaluateAuxiliaryProvider } from "@recalino/core/eval";\nexport const GET = () => evaluateAuxiliaryProvider(undefined as never);\n`,
      `import * as ev from "@recalino/core/eval";\nexport const GET = () => ev["evaluateAuxiliaryProvider"](undefined as never);\n`,
    ]) {
      const tree: SourceTree = {
        read: (path) => (path === route ? text : disk.read(path)),
        list: (directory) => [
          ...disk.list(directory),
          ...(route.startsWith(`${directory}/`) ? [route] : []),
        ],
      };
      const failing = check(good(), { list: analyzeRunnerContexts({ tree }).list });
      expect(failing.reasons.join("\n")).toMatch(
        /unconnected: unconnected claim path packages\/core\/src\/eval\/provider-checks\.ts:\d+ .*referenced from the release domain at apps\/web\/src\/app\/api\/fixture-evaluate\/route\.ts:2/,
      );
    }
  });

  it("fails when the cron output shows no call: the checker could not tell calls from definitions", () => {
    const result = check({ ...good(), [CRON]: routes.health(SHA) });
    expect(result.reasons).toContain(
      "call_detection: no runDueJobs call found in the cron output; calls cannot be told from the definition",
    );
  });
});

describe("destination fingerprints", () => {
  it("occur once each, inside their own destination, and nowhere else in the web or core source", () => {
    expect(fingerprintProblems(diskTree())).toEqual([]);
    const tree = diskTree();
    const sources = [...tree.list("apps/web/src"), ...tree.list("packages/core/src")].filter(
      (path) => /\.(ts|tsx)$/.test(path) && !/\.test\.ts$/.test(path),
    );
    for (const literal of ['"job_requeued"', '"Invalid job target"'])
      expect(sources.filter((path) => tree.read(path)?.includes(literal))).toEqual([
        "packages/core/src/plt/jobs.ts",
      ]);
  });

  it("are refused when the destination's source no longer holds them", () => {
    const root = makeRoot();
    roots.push(root);
    const path = join(root, "packages/core/src/plt/jobs.ts");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace('"job_requeued"', '"job_requeued_again"'),
    );
    expect(fingerprintProblems(diskTree(root))).toEqual([
      'fingerprint "job_requeued" is not unique to runDueJobs: ',
    ]);
  });

  it("are not read from the committed generated file", () => {
    expect(readFileSync(join(ROOT, GENERATED), "utf8")).toBe(buildIdModule(PLACEHOLDER));
  });
});
