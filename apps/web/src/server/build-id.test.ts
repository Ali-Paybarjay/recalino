import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Database } from "@recalino/core/db";
import { DEFAULT_PLT_SETTINGS, type SchemaGuard } from "@recalino/core/plt";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// P12-13 AC-3/AC-4: the build identifier contract in three points, in both modes: (1) the value
// the generator writes into the generated file, (2) the build field of the public health answer,
// (3) the build argument that actually reaches runDueJobs, the claim boundary (it passes it on to
// claimJobs), from the cron handler, from runJobsSoon and through both wake hand-ons. (4) every
// claim path the source analysis finds in the release domain is one of the two measured here, or
// set aside with a reason.

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  run: vi.fn(async () => ({ swept: 0, succeeded: 0, failed: 0, retried: 0, cancelled: 0 })),
  outbox: vi.fn(async () => undefined),
  ensure: vi.fn(async () => undefined),
  db: {} as Database,
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("./db", () => ({ getDatabase: () => mocks.db }));
vi.mock("@recalino/core/plt", async (original) => {
  const actual = await original<typeof import("@recalino/core/plt")>();
  return {
    ...actual,
    readPltSettings: () => actual.DEFAULT_PLT_SETTINGS,
    runDueJobs: mocks.run,
    ensurePeriodicJob: mocks.ensure,
  };
});
vi.mock("@recalino/core/support", async (original) => ({
  ...(await original<typeof import("@recalino/core/support")>()),
  runEmailOutbox: mocks.outbox,
}));

const ROOT = join(import.meta.dirname, "../../../..");
const GENERATED = "apps/web/src/server/build-id.generated.ts";
const SHA = "0123456789abcdef0123456789abcdef01234567";

interface Generator {
  generate(options: {
    root: string;
    stateDir: string;
    signals: Record<string, string>;
    analyze: () => unknown;
  }): { ok: boolean; run?: { value: string; mode: string } };
}
interface Analysis {
  list: {
    members: Array<{ entry: string; kind: string }>;
    wiring: Array<{ site: string; destination: string; enclosing: string | null; result: string }>;
    failures: string[];
  };
  sites: Array<{ site: string; destination: string; enclosing: string | null; result: string }>;
}
// Through a computed path: the tools are not part of the web app's type program.
const tool = (name: string) =>
  import(/* @vite-ignore */ pathToFileURL(join(ROOT, "tools/build-id", name)).href);
const generator = (await tool("generate.ts")) as Generator;
const contexts = (await tool("runner-contexts.ts")) as {
  analyzeRunnerContexts(): Analysis;
};

const MODES = [
  {
    mode: "release",
    signals: { platform: "1", adapter: "/vercel/adapter.js", commit: SHA },
    value: SHA,
    build: SHA,
  },
  { mode: "no-identifier", signals: { "ci-runner": "true" }, value: "none", build: undefined },
] as const;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => vi.clearAllMocks());

const allowAll: SchemaGuard = {
  check: async () => ({ state: "current", expected: "x", applied: "x" }),
  allowsWork: async () => true,
};

/** Generates the file for a mode, then loads the web modules fresh on top of exactly that file. */
async function loadMode(signals: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "recalino-build-id-contract-"));
  roots.push(root);
  const result = generator.generate({
    root,
    stateDir: join(root, "state"),
    signals: {
      platform: signals.platform ?? "",
      adapter: signals.adapter ?? "",
      commit: signals.commit ?? "",
      ciRunner: signals["ci-runner"] ?? "",
    },
    analyze: () => ({ sha256: "0".repeat(64), members: [] }),
  });
  expect(result.ok).toBe(true);
  const file = join(root, GENERATED);
  vi.resetModules();
  vi.doMock("./build-id.generated", () => import(/* @vite-ignore */ pathToFileURL(file).href));
  return {
    text: readFileSync(file, "utf8"),
    jobs: await import("./jobs"),
    health: await import("./health"),
    api: await import("./api"),
    routes: await import("./routes"),
    lessonReview: await import("./lesson-review-routes"),
    automaticLearning: await import("./automatic-learning-routes"),
  };
}

const learnerCtx = { requestId: "r", route: "test", userId: randomUUID() };

/** Runs the after() callbacks and returns the build options runDueJobs received. */
async function claimBuilds(): Promise<unknown[]> {
  for (const [callback] of mocks.after.mock.calls as unknown as Array<[() => Promise<void>]>)
    await callback();
  return (mocks.run.mock.calls as unknown as Array<[unknown, unknown, { build?: unknown }]>).map(
    (call) => call[2].build,
  );
}

describe.each(MODES)("contract, $mode mode (AC-4)", ({ signals, value, build }) => {
  it("(1) generated file, (2) public health field and (3) claim boundary carry the same value", async () => {
    const loaded = await loadMode(signals);
    // (1) the generated file holds the marker with the value of this mode.
    const marker = `export const BUILD_ID_MARKER = "recalino-build-id:v1:${value}";`;
    expect(loaded.text).toContain(marker);
    // (2) the public health answer.
    const { ROUTES } = loaded.routes;
    const route = loaded.api.defineRoute(ROUTES.health, loaded.health.healthHandler(), {
      sessions: loaded.api.noSessions,
      log: () => {},
      database: () => {
        throw new Error("database must not be used");
      },
    });
    const answer = await route(new Request("http://localhost/api/health"));
    expect(await answer.json()).toEqual({ status: "ok", build: value });
    // runnerBuild reads only the constant: release value, or nothing.
    expect(loaded.jobs.runnerBuild()).toBe(build);

    // (3a) the cron handler.
    const cron = loaded.jobs.runJobsHandler({
      schema: allowAll,
      settings: () => DEFAULT_PLT_SETTINGS,
      log: () => {},
      now: () => new Date("2026-12-11T00:00:00Z"),
      providerTimeoutMs: () => undefined,
    });
    await cron({
      request: new Request("http://localhost/api/jobs/run"),
      input: undefined,
      ctx: { requestId: "r", route: "jobs_run", userId: null },
      db: mocks.db,
    });
    expect(mocks.run).toHaveBeenCalledTimes(1);
    // (3b) runJobsSoon.
    loaded.jobs.runJobsSoon(["src.verify_upload"], 90);
    // (3c) the lesson review wake hand-on, with its default wake.
    await loaded.lessonReview.classLessonReviewHandler(randomUUID(), {
      read: (async () => ({})) as never,
      schedule: (async () => ({ scheduled: true })) as never,
      provider: () => ({ mode: "mock", settings: { dataContractApproved: true } }) as never,
    })({
      request: new Request("http://localhost/x", {
        method: "POST",
        headers: { "idempotency-key": randomUUID() },
      }),
      input: { knowledgeVersionId: randomUUID() },
      ctx: learnerCtx,
      db: mocks.db,
    });
    // (3d) the automatic learning wake hand-on, with its default wake.
    await loaded.automaticLearning.automaticLearningHandler(randomUUID(), {
      read: (async () => ({})) as never,
      sync: (async () => ({ synced: true })) as never,
    })({
      request: new Request("http://localhost/x", { method: "POST" }),
      input: { action: "sync" },
      ctx: learnerCtx,
      db: mocks.db,
    });
    expect(mocks.after).toHaveBeenCalledTimes(3);
    const builds = await claimBuilds();
    expect(builds).toEqual([build, build, build, build]);
    for (const call of mocks.run.mock.calls as unknown as Array<[unknown, unknown, object]>)
      expect(call[2]).toHaveProperty("build", build);
  });
});

describe("every claim path of the release domain (AC-4 point 4)", { timeout: 120_000 }, () => {
  it("is one of the two runDueJobs calls measured above, or set aside with a reason", () => {
    const { list, sites } = contexts.analyzeRunnerContexts();
    expect(list.failures).toEqual([]);
    const source = readFileSync(join(ROOT, "apps/web/src/server/jobs.ts"), "utf8").split("\n");
    const buildLines = source
      .map((line, index) => (line.trim() === "build: runnerBuild()," ? index + 1 : 0))
      .filter((line) => line > 0);
    // Exactly the two places of AC-3 fill the build option; no third.
    expect(buildLines).toHaveLength(2);
    const connected = sites.filter(
      (site) => site.result === "connected" && site.destination === "runDueJobs",
    );
    expect(connected.map((site) => site.enclosing).sort()).toEqual([
      "runJobsHandler",
      "runJobsSoon",
    ]);
    for (const site of connected)
      expect(site.site).toMatch(/^apps\/web\/src\/server\/jobs\.ts:\d+$/);
    for (const site of sites)
      if (site.result !== "connected") {
        expect(site.result).toBe("set aside");
      } else if (site.destination === "claimJobs") {
        expect(site.site).toMatch(/^packages\/core\/src\/plt\/jobs\.ts:\d+$/);
        expect(site.enclosing).toBe("runDueJobs");
      }
  });
});
