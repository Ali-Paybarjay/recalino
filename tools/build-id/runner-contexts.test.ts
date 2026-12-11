import { describe, expect, it } from "vitest";
import {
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
