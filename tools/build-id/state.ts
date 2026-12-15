// P12-13 AC-7: the one state table the generator and both checker stages read. The signals come
// as arguments from the web build script (apps/web/package.json) or, for stage A, from the
// adapter; nothing under tools/ reads them from the environment.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMMIT_SHA, type Mode, ROOT } from "./common.ts";

export const STATE_TABLE = "tools/build-id/state-table.json";

export type Stage = "generate" | "A" | "C";

export interface StateRow {
  id: string;
  platformFlag: boolean;
  adapter: boolean;
  /** null: not read (any platform signal rules out a local or CI identification). */
  identified: boolean | null;
  input: "valid" | "invalid";
  context: "release defined" | "platform" | "local and CI known" | "unknown";
  mode: Mode | null;
  stages: Stage[];
  failAt: Stage | null;
  reason: string | null;
}

export interface StateTable {
  version: number;
  reasons: Record<string, string>;
  rows: StateRow[];
}

export function readStateTable(root = ROOT): StateTable {
  return JSON.parse(readFileSync(join(root, STATE_TABLE), "utf8")) as StateTable;
}

/** The raw signal values, as the build script or the adapter passes them. */
export interface Signals {
  platform?: string | undefined;
  adapter?: string | undefined;
  commit?: string | undefined;
  ciRunner?: string | undefined;
}

/** Empty, or a shell reference left unexpanded (cmd.exe keeps "$NAME"): absent. */
function present(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("$") || trimmed.startsWith("%")) return undefined;
  return trimmed;
}

export interface Detection {
  platformFlag: boolean;
  adapter: boolean;
  identified: boolean;
  input: "valid" | "invalid";
  /** The commit, only when valid. */
  commit: string | undefined;
}

export function detect(signals: Signals): Detection {
  const commit = present(signals.commit);
  const valid = commit !== undefined && COMMIT_SHA.test(commit);
  return {
    platformFlag: present(signals.platform) === "1",
    adapter: present(signals.adapter) !== undefined,
    identified: present(signals.ciRunner) === "true",
    input: valid ? "valid" : "invalid",
    commit: valid ? commit : undefined,
  };
}

/** The single row the signals select; a table without exactly one match is itself a failure. */
export function resolveState(signals: Signals, table = readStateTable()): StateRow {
  const found = detect(signals);
  const onPlatform = found.platformFlag || found.adapter;
  const matches = table.rows.filter(
    (row) =>
      row.platformFlag === found.platformFlag &&
      row.adapter === found.adapter &&
      (onPlatform ? row.identified === null : row.identified === found.identified) &&
      row.input === found.input,
  );
  if (matches.length !== 1)
    throw new Error(`state table: ${matches.length} rows match the build signals`);
  return matches[0] as StateRow;
}

/** `--name=value` arguments; a repeated name keeps the last value. */
export function parseArgs(argv: readonly string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (const arg of argv) {
    const match = /^--([a-z][a-z-]*)(?:=(.*))?$/s.exec(arg);
    if (match) args[match[1] as string] = match[2] ?? "";
  }
  return args;
}

export function signalsFromArgs(args: Record<string, string>): Signals {
  return {
    platform: args.platform,
    adapter: args.adapter,
    commit: args.commit,
    ciRunner: args["ci-runner"],
  };
}
