import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GENERATED, PLACEHOLDER, type RecordLine, ROOT } from "./common.ts";
import { buildIdModule, generate, main, RUN_FILE, STAGE_A_FILE } from "./generate.ts";
import { type AdapterContext, runStageA, runStageC } from "./stages.ts";
import {
  detect,
  parseArgs,
  readStateTable,
  resolveState,
  type Signals,
  signalsFromArgs,
} from "./state.ts";
import {
  CI,
  CRON,
  fixtureList,
  HEALTH,
  makeRoot,
  OTHER_SHA,
  PLATFORM,
  routes,
  SHA,
  writeOutput,
} from "./test/fixture.ts";

// P12-13 AC-2, AC-7, AC-10 to AC-13: the generator, the joint state table, stage A inside the
// platform adapter, stage C at the end of the chain, freshness and the record lines.
interface Adapter {
  onBuildComplete(ctx: unknown): Promise<void>;
}
interface AdapterModule {
  createNativeBuildAdapter(
    delegate: { name?: string; onBuildComplete?: (ctx: unknown) => unknown },
    collectors: Record<string, () => Promise<unknown>>,
    verify?: (ctx: unknown) => unknown,
  ): Adapter;
}
const adapterUrl = pathToFileURL(join(ROOT, "apps/web/tools/native-build-adapter.mjs")).href;
const adapterModule = (await import(/* @vite-ignore */ adapterUrl)) as AdapterModule;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const list = fixtureList();
const analyze = () => list;
const earlier = () => Date.now() - 60_000;
const STAGE_A_NOT_RUN = "stage_a_not_run: release mode without a stage A record of this run";
const NOT_RUN = "no_fresh_generation: the generator did not run in this build";
const CLOSED = "no_fresh_generation: the run record is closed (an earlier build)";

function argv(signals: Signals): string[] {
  const names: Record<string, string> = { ciRunner: "ci-runner" };
  return Object.entries(signals).map(([name, value]) => `--${names[name] ?? name}=${value}`);
}

function build(signals: Signals) {
  const root = makeRoot();
  roots.push(root);
  const stateDir = join(root, "state");
  const lines: string[] = [];
  const options = { root, stateDir, analyze, now: earlier };
  const code = main(argv(signals), options, (line) => lines.push(line));
  const path = join(root, GENERATED);
  const generated = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const line = JSON.parse(lines[0] as string) as RecordLine;
  return { root, stateDir, code, line, generated };
}

function output(root: string, value: string, cron = routes.cron(value)) {
  return writeOutput(root, {
    [CRON]: cron,
    [HEALTH]: routes.health(value),
    "/api/profile/route": routes.definitionOnly(),
  });
}

type Fixture = ReturnType<typeof output>;

function adapterContext(root: string, fixture: Fixture): AdapterContext & Record<string, unknown> {
  const pdf = join(root, "pdf-worker.txt");
  const voice = join(root, "voice-worker.txt");
  writeFileSync(pdf, "pdf");
  writeFileSync(voice, "voice");
  const server = join(fixture.distDir, "server");
  const chunks = {
    "apps/web/.next/server/chunks/300.js": join(server, "chunks/300.js"),
    "apps/web/.next/server/chunks/310.js": join(server, "chunks/310.js"),
    "apps/web/.next/server/chunks/300.js.map": join(server, "chunks/300.js.map"),
    "apps/web/.next/server/webpack-runtime.js": join(server, "webpack-runtime.js"),
  };
  const fn = (id: string, extra: Record<string, string> = {}) => ({
    id,
    pathname: id.replace(/\/route$/, ""),
    filePath: fixture.entries[id],
    runtime: "nodejs",
    assets: { ...chunks, ...extra },
    assetsHashes: {},
  });
  return {
    repoRoot: root,
    projectDir: fixture.projectDir,
    distDir: fixture.distDir,
    config: {},
    outputs: {
      pages: [],
      pagesApi: [],
      appPages: [],
      appRoutes: [fn(CRON, { pdf, voice }), fn(HEALTH), fn("/api/profile/route")],
      prerenders: [],
      staticFiles: [],
    },
  };
}

function platformAdapter(root: string, stateDir: string, signals: Signals) {
  const order: string[] = [];
  const delegate = {
    name: "fixture packager",
    onBuildComplete: vi.fn(() => {
      const checked = existsSync(join(stateDir, STAGE_A_FILE));
      order.push(checked ? "delegate after stage A" : "delegate first");
    }),
  };
  const adapter = adapterModule.createNativeBuildAdapter(
    delegate,
    {
      pdf: async () => ({ pdfWorker: join(root, "pdf-worker.txt"), files: new Set() }),
      voice: async () => ({ workerPath: join(root, "voice-worker.txt"), files: new Set() }),
    },
    (ctx) => runStageA(ctx as AdapterContext, { signals, root, stateDir, analyze }),
  );
  return { adapter, delegate, order };
}

const stageA = (root: string, stateDir: string, signals: Signals, fixture: Fixture) =>
  runStageA(adapterContext(root, fixture), { signals, root, stateDir, analyze });

const stageC = (root: string, stateDir: string, signals: Signals) =>
  runStageC(join(root, "apps/web"), { signals, root, stateDir, analyze });

const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

const SIGNALS: Record<string, Signals> = {
  R01: { ...PLATFORM },
  R02: { ...PLATFORM, commit: "not-a-commit" },
  R03: { platform: "1", commit: SHA },
  R04: { platform: "1", commit: "" },
  R05: { adapter: "/vercel/adapter.js", commit: SHA },
  R06: { adapter: "/vercel/adapter.js", commit: SHA.toUpperCase() },
  R07: { ...CI, commit: SHA },
  R08: { ...CI },
  R09: { commit: SHA },
  R10: { commit: "abc" },
};
const R05 = SIGNALS.R05 as Signals;

describe("generator (AC-2)", { timeout: 60_000 }, () => {
  it("writes exactly the committed file in the no-identifier mode", () => {
    const { code, generated } = build(CI);
    expect(code).toBe(0);
    expect(generated).toBe(readFileSync(join(ROOT, GENERATED), "utf8"));
    expect(generated).toBe(buildIdModule(PLACEHOLDER));
  });

  it("rewrites the whole file in every branch that succeeds", () => {
    for (const signals of [PLATFORM, CI]) {
      const root = makeRoot();
      roots.push(root);
      const stateDir = join(root, "s");
      generate({ root, signals, stateDir, analyze, write: () => {} });
      const writes: Array<[string, string]> = [];
      const write = (path: string, text: string) => writes.push([path, text]);
      const result = generate({ root, signals, stateDir, analyze, write });
      expect(result.ok).toBe(true);
      const value = signals === CI ? PLACEHOLDER : SHA;
      expect(writes[0]).toEqual([join(root, GENERATED), buildIdModule(value)]);
    }
  });

  it("exits non-zero on a write error, before anything can use the file", () => {
    const root = makeRoot();
    roots.push(root);
    const stateDir = join(root, "state");
    const lines: string[] = [];
    const write = () => {
      throw new Error("EROFS: read-only file system");
    };
    const code = main(["--ci-runner=true"], { root, stateDir, analyze, write }, (line) =>
      lines.push(line),
    );
    expect(code).toBe(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      result: "fail",
      reason: expect.stringMatching(/^write_failed/),
    });
    expect(existsSync(join(stateDir, RUN_FILE))).toBe(false);
    output(root, PLACEHOLDER);
    expect(stageC(root, stateDir, CI).reasons).toEqual([NOT_RUN]);
  });

  it("reads no environment: the signals are arguments of the build script", () => {
    const directory = join(ROOT, "tools/build-id");
    const sources = readdirSync(directory).filter(
      (name) => /\.ts$/.test(name) && !name.endsWith(".test.ts"),
    );
    for (const name of sources)
      expect(readFileSync(join(directory, name), "utf8"), name).not.toMatch(
        /process\.env|\benv\??\./,
      );
    const web = JSON.parse(readFileSync(join(ROOT, "apps/web/package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const commands = (web.scripts.build as string).split(" && ");
    const signals =
      '--platform="$VERCEL" --adapter="$NEXT_ADAPTER_PATH" --commit="$VERCEL_GIT_COMMIT_SHA" --ci-runner="$GITHUB_ACTIONS"';
    expect(commands[0]).toBe(`node ../../tools/build-id/generate.ts ${signals}`);
    expect(commands.at(-1)).toBe(`node ../../tools/build-id/check.ts --stage=c ${signals}`);
    expect(commands.indexOf("next build --webpack")).toBeGreaterThan(0);
  });
});

describe("joint state table (AC-7)", { timeout: 60_000 }, () => {
  it("has the ten rows, and both tools read this one table", () => {
    const table = readStateTable();
    expect(table.rows.map((row) => row.id)).toEqual(Object.keys(SIGNALS));
    for (const [id, signals] of Object.entries(SIGNALS)) expect(resolveState(signals).id).toBe(id);
    const directory = join(ROOT, "tools/build-id");
    for (const name of ["generate.ts", "stages.ts"])
      expect(readFileSync(join(directory, name), "utf8")).toMatch(
        /import \{[^}]*\bresolveState\b[^}]*\} from "\.\/state\.ts"/,
      );
    const copies = readdirSync(directory).filter(
      (name) =>
        /\.(ts|json)$/.test(name) &&
        !name.endsWith(".test.ts") &&
        readFileSync(join(directory, name), "utf8").includes("build_context_unknown"),
    );
    expect(copies).toEqual(["state-table.json"]);
  });

  for (const [id, signals] of Object.entries(SIGNALS))
    it(`row ${id}: the generator and the checker see the same state`, () => {
      const row = readStateTable().rows.find((item) => item.id === id);
      const { root, stateDir, code, line, generated } = build(signals);
      if (row?.failAt === "generate") {
        expect(code).toBe(1);
        expect(line).toMatchObject({ result: "fail", reason: row.reason, mode: null });
        expect(generated).toBeUndefined();
        // The checker fails this row with the same reason, whatever the output holds.
        output(root, PLACEHOLDER);
        expect(stageC(root, stateDir, signals).reasons).toEqual([row.reason]);
        return;
      }
      expect(code).toBe(0);
      const value = row?.mode === "release" ? SHA : PLACEHOLDER;
      expect(line).toMatchObject({ result: "pass", mode: row?.mode, value });
      const run = JSON.parse(readFileSync(join(stateDir, RUN_FILE), "utf8"));
      expect(run).toMatchObject({ rowId: id });
      const fixture = output(root, value);
      quiet();
      if (row?.stages.includes("A") && detect(signals).adapter)
        expect(stageA(root, stateDir, signals, fixture).ok).toBe(true);
      const result = stageC(root, stateDir, signals);
      if (row?.failAt === "C") {
        expect(result.ok).toBe(false);
        expect(result.reasons).toEqual([STAGE_A_NOT_RUN]);
      } else {
        expect(result.reasons).toEqual([]);
        expect(result.line).toMatchObject({ stage: "C", result: "pass", mode: row?.mode, value });
      }
    });

  it("(i) gives two results for the same input with and without the positive identification", () => {
    for (const commit of [SHA, "nope"]) {
      expect(build({ commit, ...CI }).line).toMatchObject({
        result: "pass",
        mode: "no-identifier",
        value: PLACEHOLDER,
      });
      const unknown = build({ commit });
      expect(unknown.line).toMatchObject({ result: "fail", reason: "build_context_unknown" });
      expect(unknown.generated).toBeUndefined();
    }
  });

  it("(i) does not take a marker the platform also sets, nor an empty value, as an identification", () => {
    // Any platform signal: the CI runner value is not read; an invalid commit fails as invalid.
    const onPlatform = resolveState({ ...CI, platform: "1", commit: "bad" });
    expect(onPlatform.reason).toBe("invalid_build_identifier");
    // The generic CI variable is not a signal of this table at all.
    const generic = signalsFromArgs(parseArgs(["--ci=true", `--commit=${SHA}`]));
    expect(resolveState(generic).id).toBe("R09");
    expect(resolveState(signalsFromArgs(parseArgs(["--ci-runner=1"]))).id).toBe("R10");
    // Empty arguments and shell references left unexpanded read as absent.
    const empty = parseArgs(["--platform=", "--adapter=", `--commit=${SHA}`, "--ci-runner="]);
    expect(resolveState(signalsFromArgs(empty)).id).toBe("R09");
    const unexpanded = { platform: "$VERCEL", adapter: "$NEXT_ADAPTER_PATH", ciRunner: "%CI%" };
    expect(detect(unexpanded)).toEqual({
      platformFlag: false,
      adapter: false,
      identified: false,
      input: "invalid",
      commit: undefined,
    });
  });

  it("(f) fails the generator on an invalid input with any platform signal", () => {
    for (const id of ["R02", "R04", "R06"])
      expect(build(SIGNALS[id] as Signals).line).toMatchObject({
        result: "fail",
        reason: "invalid_build_identifier",
      });
  });
});

describe("stage A in the platform adapter (AC-10)", { timeout: 60_000 }, () => {
  it("(e) rejects onBuildComplete and never calls the delegate when stage A fails", async () => {
    const { root, stateDir } = build(PLATFORM);
    const fixture = output(root, SHA, routes.cronWithoutMarker());
    const { adapter, delegate } = platformAdapter(root, stateDir, PLATFORM);
    const lines = quiet();
    await expect(adapter.onBuildComplete(adapterContext(root, fixture))).rejects.toThrow(
      /^stage_a_failed: .*marker_missing: \/api\/jobs\/run\/route/,
    );
    expect(delegate.onBuildComplete).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, STAGE_A_FILE))).toBe(false);
    const record = lines.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes('"stage":"A"'));
    expect(JSON.parse(record as string)).toMatchObject({ stage: "A", result: "fail" });
  });

  it("(g) runs before the delegate: signal one absent, adapter present, valid commit gives release and passes", async () => {
    const { root, stateDir, line } = build(R05);
    expect(line).toMatchObject({ mode: "release", value: SHA });
    const fixture = output(root, SHA);
    const { adapter, delegate, order } = platformAdapter(root, stateDir, R05);
    quiet();
    await adapter.onBuildComplete(adapterContext(root, fixture));
    expect(delegate.onBuildComplete).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["delegate after stage A"]);
    const result = stageC(root, stateDir, R05);
    expect(result.line).toMatchObject({ result: "pass", mode: "release" });
  });

  it("refuses stage A when the generator did not run in this build", async () => {
    const root = makeRoot();
    roots.push(root);
    const stateDir = join(root, "state");
    const fixture = output(root, SHA);
    const { adapter, delegate } = platformAdapter(root, stateDir, PLATFORM);
    quiet();
    await expect(adapter.onBuildComplete(adapterContext(root, fixture))).rejects.toThrow(
      /no_fresh_generation/,
    );
    expect(delegate.onBuildComplete).not.toHaveBeenCalled();
  });
});

describe("stage C and freshness (AC-10, AC-11)", { timeout: 60_000 }, () => {
  it("(h) fails release mode without a stage A record of the same run, with its own reason", () => {
    const { root, stateDir } = build(PLATFORM);
    output(root, SHA);
    expect(stageC(root, stateDir, PLATFORM).reasons).toEqual([STAGE_A_NOT_RUN]);
  });

  it("rerun with a valid file of an earlier build: the earlier run and its stage A no longer count", () => {
    const { root, stateDir } = build(PLATFORM);
    const fixture = output(root, SHA);
    quiet();
    stageA(root, stateDir, PLATFORM, fixture);
    expect(stageC(root, stateDir, PLATFORM).ok).toBe(true);
    // The same output again, the generator not run: the run is closed.
    expect(stageC(root, stateDir, PLATFORM).reasons).toEqual([CLOSED]);
    expect(() => stageA(root, stateDir, PLATFORM, fixture)).toThrow(/no_fresh_generation/);
    // A new generator run clears the earlier stage A record.
    generate({ root, signals: PLATFORM, stateDir, analyze, now: earlier });
    expect(existsSync(join(stateDir, STAGE_A_FILE))).toBe(false);
    expect(stageC(root, stateDir, PLATFORM).reasons).toEqual([STAGE_A_NOT_RUN]);
  });

  it("changed input: the new value is written, and the earlier output fails against it", () => {
    const { root, stateDir } = build(PLATFORM);
    const fixture = output(root, SHA);
    const changed = { ...PLATFORM, commit: OTHER_SHA };
    generate({ root, signals: changed, stateDir, analyze, now: earlier });
    expect(readFileSync(join(root, GENERATED), "utf8")).toBe(buildIdModule(OTHER_SHA));
    quiet();
    expect(() => stageA(root, stateDir, changed, fixture)).toThrow(
      `marker_value_not_generated: ${SHA}`,
    );
  });

  it("no-identifier branch: a release file is replaced by the placeholder file", () => {
    const { root, stateDir } = build(PLATFORM);
    generate({ root, signals: CI, stateDir, analyze, now: earlier });
    expect(readFileSync(join(root, GENERATED), "utf8")).toBe(buildIdModule(PLACEHOLDER));
    output(root, PLACEHOLDER);
    expect(stageC(root, stateDir, CI).ok).toBe(true);
  });

  it("fails an output older than the generator of this run, and a generated file edited after it", () => {
    const { root, stateDir } = build(CI);
    const fixture = output(root, PLACEHOLDER);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(fixture.distDir, "BUILD_ID"), old, old);
    expect(stageC(root, stateDir, CI).reasons).toContain(
      "stale_output: the output is older than this run's generator",
    );
    const again = build(CI);
    output(again.root, PLACEHOLDER);
    writeFileSync(join(again.root, GENERATED), buildIdModule(SHA));
    expect(stageC(again.root, again.stateDir, CI).reasons).toContain(
      "generated_file_not_from_this_run",
    );
  });
});

describe("record lines (AC-12)", { timeout: 60_000 }, () => {
  const PARTS = [
    "check",
    "stage",
    "method",
    "tool",
    "mode",
    "value",
    "listMembers",
    "outputsChecked",
    "markerOccurrences",
    "listSha256",
    "mappingSha256",
    "runId",
    "result",
    "reason",
  ];

  it("carry the ten parts, the method without stage B, the tool, and one list hash across stages", () => {
    const { root, stateDir, line: generated } = build(PLATFORM);
    const fixture = output(root, SHA);
    quiet();
    const a = stageA(root, stateDir, PLATFORM, fixture).line;
    const c = stageC(root, stateDir, PLATFORM).line;
    for (const line of [generated, a, c]) {
      expect(Object.keys(line).sort()).toEqual([...PARTS].sort());
      expect(line).toMatchObject({
        check: "recalino-build-id",
        mode: "release",
        value: SHA,
        result: "pass",
      });
      expect(line.method).toContain("stage B absent");
      expect(line.listSha256).toBe(list.sha256);
      expect(line.runId).toBe(generated.runId);
    }
    expect([generated.stage, a.stage, c.stage]).toEqual(["generate", "A", "C"]);
    expect(a).toMatchObject({ listMembers: 2, outputsChecked: 2, markerOccurrences: 2 });
    expect(c.mappingSha256).toBe(a.mappingSha256);
  });

  it("writes pass only after every rule of the stage", () => {
    const { root, stateDir } = build(CI);
    output(root, PLACEHOLDER, routes.cronWithoutMarker());
    const result = stageC(root, stateDir, CI);
    expect(result.line).toMatchObject({ result: "fail", reason: `marker_missing: ${CRON}` });
  });
});
