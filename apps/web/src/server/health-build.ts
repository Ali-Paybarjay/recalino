import "server-only";
import type { Handler } from "./api";
import { runnerBuild } from "./jobs";

/**
 * GET /api/health/build. A public, read-only answer with the build the runner records on each
 * claim: runnerBuild() read on every request, so the operator can compare it before a Promote.
 * No database, no session, no other field.
 */
export function healthBuildHandler(): Handler {
  return async () => ({ body: { build: runnerBuild() ?? null } });
}
