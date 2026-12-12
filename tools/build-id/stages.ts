// P12-13 AC-10/AC-11: stage A runs inside the platform adapter's onBuildComplete, before the
// delegate packages the functions, on the outputs Next hands over; stage C is the last command of
// the build chain, on the local output folder. Both read the generator's run record of the same
// build: no record (the generator did not run), a closed record (an earlier build), a generated
// file that is not the one of the record, or an output older than the record is a failure.
// Stage C is not a check of the final package: on the platform, packaging happened inside next
// build (apps/web/next.config.ts, adapterPath), before stage C runs.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { BuildIdError, GENERATED, type RecordLine, ROOT, recordLine, STATE_DIR } from "./common.ts";
import { RUN_FILE, type RunRecord, STAGE_A_FILE } from "./generate.ts";
import { checkOutputs, fingerprintProblems, type OutputUnit, realPath } from "./output.ts";
import { analyzeRunnerContexts, diskTree, type RunnerList } from "./runner-contexts.ts";
import { resolveState, type Signals } from "./state.ts";

const EXECUTABLE = /\.(c|m)?js$/;

const diskReader = {
  read(path: string): string | undefined {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
};

interface Outputs {
  outputs: OutputUnit[];
  unknownGroups: string[];
  problems?: string[];
}

/** Outputs of a local `.next` folder: app routes and pages, pages router entries. */
export function localOutputs(distDir: string): Outputs & { problems: string[] } {
  const server = join(distDir, "server");
  const outputs: OutputUnit[] = [];
  const unknownGroups = new Set<string>();
  const problems: string[] = [];
  const readJson = (name: string): Record<string, unknown> | undefined => {
    const text = diskReader.read(join(server, name));
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      problems.push(`unreadable ${name}`);
      return undefined;
    }
  };
  const app = readJson("app-paths-manifest.json");
  if (!app) problems.push("app-paths-manifest.json missing");
  const functions = readJson("middleware-manifest.json")?.functions;
  const edge = new Set(Object.keys((functions as Record<string, unknown> | undefined) ?? {}));
  const add = (id: string, group: string, file: string) => {
    const entry = join(server, file);
    const traced: string[] = [];
    const trace = diskReader.read(`${entry}.nft.json`);
    if (trace === undefined) problems.push(`trace missing: ${file}.nft.json`);
    else
      for (const path of (JSON.parse(trace) as { files?: string[] }).files ?? [])
        traced.push(join(dirname(entry), path));
    const runtime = edge.has(id) ? "edge" : "nodejs";
    outputs.push({ id, group, runtime, entry, files: executableFiles(server, [entry, ...traced]) });
  };
  for (const [id, file] of Object.entries(app ?? {})) {
    let group: string | undefined;
    if (id.endsWith("/route")) group = "appRoutes";
    else if (id.endsWith("/page")) group = "appPages";
    if (!group || typeof file !== "string") unknownGroups.add(`app-paths-manifest.json ${id}`);
    else add(id, group, file);
  }
  for (const [id, file] of Object.entries(readJson("pages-manifest.json") ?? {})) {
    if (typeof file !== "string") unknownGroups.add(`pages-manifest.json ${id}`);
    else if (EXECUTABLE.test(file)) add(id, id.startsWith("/api/") ? "pagesApi" : "pages", file);
    else if (!file.endsWith(".html")) unknownGroups.add(`pages-manifest.json ${id}`);
  }
  return { outputs, unknownGroups: [...unknownGroups], problems };
}

/** The entrypoint and the traced files it loads, inside the server output, at their real paths. */
function executableFiles(server: string, paths: string[]): string[] {
  const root = realPath(server);
  const files = new Set<string>();
  for (const path of paths) {
    const real = realPath(path);
    const inside =
      !relative(root, real).startsWith("..") || !relative(server, path).startsWith("..");
    if (inside && EXECUTABLE.test(real)) files.add(real);
  }
  return [...files];
}

/** The groups of Next 16's AdapterOutputs; any other group is unknown to the checker. */
export const KNOWN_GROUPS = [
  "pages",
  "pagesApi",
  "appPages",
  "appRoutes",
  "prerenders",
  "staticFiles",
  "middleware",
];
const FUNCTION_GROUPS = ["pages", "pagesApi", "appPages", "appRoutes", "middleware"];

interface AdapterOutput {
  filePath?: string;
  runtime?: string;
  assets?: Record<string, string>;
}

export interface AdapterContext {
  distDir: string;
  outputs: Record<string, AdapterOutput | AdapterOutput[] | undefined>;
}

export function adapterOutputs(ctx: AdapterContext): Outputs {
  const server = join(ctx.distDir, "server");
  const unknownGroups = Object.keys(ctx.outputs).filter((group) => !KNOWN_GROUPS.includes(group));
  const outputs = new Map<string, OutputUnit>();
  for (const group of FUNCTION_GROUPS) {
    const value = ctx.outputs[group];
    for (const output of Array.isArray(value) ? value : value ? [value] : []) {
      if (!output.filePath) continue;
      const name = relative(server, output.filePath).split(sep).join("/");
      const page = /^(app|pages)\//.test(name);
      const id = page ? `/${name.replace(/^(app|pages)\//, "").replace(EXECUTABLE, "")}` : name;
      const assets = Object.values(output.assets ?? {});
      const files = executableFiles(server, [output.filePath, ...assets]);
      const known = outputs.get(id);
      if (known) known.files = [...new Set([...known.files, ...files])];
      else {
        const runtime = output.runtime ?? "nodejs";
        outputs.set(id, { id, group, runtime, entry: output.filePath, files });
      }
    }
  }
  return { outputs: [...outputs.values()], unknownGroups };
}

export interface StageOptions {
  signals: Signals;
  root?: string;
  /** Absolute; default ROOT/STATE_DIR. */
  stateDir?: string;
  analyze?: () => RunnerList;
  now?: () => number;
}

export interface StageResult {
  ok: boolean;
  line: RecordLine;
  reasons: string[];
}

type CheckedStage = StageResult & { run?: RunRecord; mappingSha256?: string };

function readRun(stateDir: string): RunRecord | undefined {
  const text = diskReader.read(join(stateDir, RUN_FILE));
  return text === undefined ? undefined : (JSON.parse(text) as RunRecord);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function runCheck(
  stage: "A" | "C",
  options: StageOptions,
  outputs: Outputs,
  baseDir: string,
  extra: (run: RunRecord) => string[],
): CheckedStage {
  const root = options.root ?? ROOT;
  const stateDir = options.stateDir ?? join(root, STATE_DIR);
  const fail = (reasons: string[], run?: RunRecord): CheckedStage => ({
    ok: false,
    reasons,
    run,
    line: recordLine({
      stage,
      mode: run?.mode ?? null,
      value: run?.value ?? null,
      listMembers: 0,
      outputsChecked: 0,
      markerOccurrences: 0,
      listSha256: null,
      mappingSha256: null,
      runId: run?.runId ?? null,
      result: "fail",
      reason: reasons.join("; "),
    }),
  });
  let row: ReturnType<typeof resolveState>;
  try {
    row = resolveState(options.signals);
  } catch (error) {
    return fail([message(error)]);
  }
  // The rows the generator refuses fail here too, with the same reason.
  if (row.failAt === "generate") return fail([row.reason ?? "state_table"]);
  const run = readRun(stateDir);
  if (!run) return fail(["no_fresh_generation: the generator did not run in this build"]);
  if (run.closed)
    return fail(["no_fresh_generation: the run record is closed (an earlier build)"], run);
  if (run.rowId !== row.id)
    return fail([`state_mismatch: generator ${run.rowId}, stage ${stage} ${row.id}`], run);
  const early = extra(run);
  if (early.length > 0) return fail(early, run);
  let list: RunnerList;
  try {
    const analyze = options.analyze ?? (() => analyzeRunnerContexts({ tree: diskTree(root) }).list);
    list = analyze();
  } catch (error) {
    return fail([`runner_contexts: ${message(error)}`], run);
  }
  const result = checkOutputs({
    list,
    run,
    generatedText: diskReader.read(join(root, GENERATED)),
    outputs: outputs.outputs,
    unknownGroups: outputs.unknownGroups,
    reader: diskReader,
    fingerprintProblems: fingerprintProblems(diskTree(root)),
    baseDir,
  });
  const problems = (outputs.problems ?? []).map((problem) => `output_read: ${problem}`);
  const reasons = [...problems, ...result.reasons];
  const ok = reasons.length === 0;
  return {
    ok,
    reasons,
    run,
    mappingSha256: result.mappingSha256,
    line: recordLine({
      stage,
      mode: run.mode,
      value: run.value,
      listMembers: list.members.length,
      outputsChecked: result.outputsChecked,
      markerOccurrences: result.markerOccurrences,
      listSha256: list.sha256,
      mappingSha256: result.mappingSha256,
      runId: run.runId,
      result: ok ? "pass" : "fail",
      reason: ok ? null : reasons.join("; "),
    }),
  };
}

/**
 * Stage A, inside onBuildComplete and before the delegate. Prints its record line; a failure
 * throws, so the delegate is never called and next build fails.
 */
export function runStageA(ctx: AdapterContext, options: StageOptions): StageResult {
  const root = options.root ?? ROOT;
  const stateDir = options.stateDir ?? join(root, STATE_DIR);
  // The next build process began after the generator of its own build chain.
  const processStart = (options.now ?? Date.now)() - process.uptime() * 1000;
  const result = runCheck("A", options, adapterOutputs(ctx), ctx.distDir, (run) => {
    const reasons: string[] = [];
    if (run.mode !== "release") reasons.push(`stage_a_mode: ${run.mode}`);
    if (run.startedAt > processStart + 1000)
      reasons.push("run_order: next build began before the generator");
    if (existsSync(join(stateDir, STAGE_A_FILE)))
      reasons.push("stage_a_repeated: this run already has a stage A record");
    return reasons;
  });
  if (result.ok && result.run) {
    const record = {
      runId: result.run.runId,
      result: "pass",
      mappingSha256: result.mappingSha256,
      line: result.line,
    };
    writeFileSync(join(stateDir, STAGE_A_FILE), `${JSON.stringify(record, null, 2)}\n`);
  }
  console.log(JSON.stringify(result.line));
  if (!result.ok) throw new BuildIdError("stage_a_failed", result.reasons.join("; "));
  return result;
}

/** Stage C, the last command of the build chain, on the local output folder. Closes the run. */
export function runStageC(projectDir: string, options: StageOptions): StageResult {
  const root = options.root ?? ROOT;
  const stateDir = options.stateDir ?? join(root, STATE_DIR);
  const distDir = join(projectDir, ".next");
  const result = runCheck("C", options, localOutputs(distDir), distDir, (run) => {
    const reasons: string[] = [];
    if (run.mode === "release") {
      const text = diskReader.read(join(stateDir, STAGE_A_FILE));
      const stageA =
        text === undefined ? undefined : (JSON.parse(text) as { runId?: string; result?: string });
      if (!stageA || stageA.runId !== run.runId || stageA.result !== "pass")
        reasons.push("stage_a_not_run: release mode without a stage A record of this run");
    }
    let built: number | undefined;
    try {
      built = statSync(join(distDir, "BUILD_ID")).mtimeMs;
    } catch {
      reasons.push("output_read: .next/BUILD_ID missing");
    }
    // Two seconds for file systems whose time stamps are coarser than the clock.
    if (built !== undefined && built + 2000 < run.startedAt)
      reasons.push("stale_output: the output is older than this run's generator");
    return reasons;
  });
  // A run serves as evidence once: stage C closes it, whatever the result.
  if (result.run) {
    const closed = { ...result.run, closed: true };
    writeFileSync(join(stateDir, RUN_FILE), `${JSON.stringify(closed, null, 2)}\n`);
  }
  return result;
}
