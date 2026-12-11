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
  makeRoot,
  OTHER_SHA,
  routes,
  SHA,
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
  } = {},
) {
  const root = makeRoot();
  roots.push(root);
  const value = options.value ?? SHA;
  const list = options.list ?? fixtureList();
  const output = writeOutput(root, pages, { edge: options.edge, trace: options.trace });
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
    const tree: SourceTree = {
      read: (path) =>
        path === route
          ? `import { evaluateAuxiliaryProvider } from "@recalino/core/eval";\nexport const GET = () => evaluateAuxiliaryProvider(undefined as never);\n`
          : disk.read(path),
      list: (directory) => [
        ...disk.list(directory),
        ...(route.startsWith(`${directory}/`) ? [route] : []),
      ],
    };
    const failing = check(good(), { list: analyzeRunnerContexts({ tree }).list });
    expect(failing.reasons.join("\n")).toMatch(
      /unconnected: unconnected claim path packages\/core\/src\/eval\/provider-checks\.ts:\d+/,
    );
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
