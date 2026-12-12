// P12-13 (way J, option two): shared names of the build identifier tools. The generator writes
// the identifier into the web app as one constant; stage A (inside next build, in the platform
// adapter) and stage C (the last command of the build chain) check the build output against it.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
/** The generated module; committed with the no-identifier value, rewritten by every build. */
export const GENERATED = "apps/web/src/server/build-id.generated.ts";
/** Every marker is this prefix followed by the value: 40 lower-case hex, or the placeholder. */
export const MARKER_PREFIX = "recalino-build-id:v1:";
/** The value of the no-identifier mode (local and CI builds); never a release artifact. */
export const PLACEHOLDER = "none";
export const TOOL_VERSION = "1.0.0";
/**
 * The method string of every record line. It names the stages that exist and the one that does
 * not: stage B (a check after the platform adapter returns) is not part of this method.
 */
export const METHOD =
  "recalino-build-id/1: generator + stage A (adapter, before delegate) + stage C (end of chain); stage B absent";
/** Run records that tie the generator, stage A and stage C of one build together. */
export const STATE_DIR = "node_modules/.cache/recalino-build-id";

export const COMMIT_SHA = /^[0-9a-f]{40}$/;

export type Mode = "release" | "no-identifier";

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** JSON with object keys in sorted order, so equal content always hashes the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort())
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    return sorted;
  }
  return value;
}

/** The ten parts of one record line (AC-12), plus the run and tool links. */
export interface RecordLine {
  check: "recalino-build-id";
  stage: "generate" | "A" | "C";
  method: string;
  tool: string;
  mode: Mode | null;
  value: string | null;
  listMembers: number;
  outputsChecked: number;
  markerOccurrences: number;
  listSha256: string | null;
  mappingSha256: string | null;
  runId: string | null;
  result: "pass" | "fail";
  reason: string | null;
}

export function recordLine(
  fields: Omit<RecordLine, "check" | "method" | "tool"> & { stage: RecordLine["stage"] },
): RecordLine {
  return { check: "recalino-build-id", method: METHOD, tool: TOOL_VERSION, ...fields };
}

/** A failure with a fixed reason code from the state table or the checker rules. */
export class BuildIdError extends Error {
  readonly reason: string;
  constructor(reason: string, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "BuildIdError";
    this.reason = reason;
  }
}
