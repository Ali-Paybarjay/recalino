// P12-21: /api/health/build answers runnerBuild(), read on every request, and nothing else.
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineRoute, noSessions } from "./api";
import { healthBuildHandler } from "./health-build";
import { runnerBuild } from "./jobs";
import { ROUTES } from "./routes";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";

let databaseReads = 0;

function route() {
  return defineRoute(ROUTES.healthBuild, healthBuildHandler(), {
    sessions: noSessions,
    log: () => {},
    database: () => {
      databaseReads += 1;
      throw new Error("database must not be used");
    },
  });
}

function get(handler: ReturnType<typeof route>) {
  return handler(new Request("http://localhost/api/health/build"));
}

afterEach(() => {
  vi.unstubAllEnvs();
  databaseReads = 0;
});

describe("GET /api/health/build", () => {
  it("answers exactly the runner's build", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", SHA);
    const result = await get(route());
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body).toEqual({ build: SHA });
    expect(body).toEqual({ build: runnerBuild() });
  });

  it("reads the build on every request", async () => {
    const handler = route();
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", SHA);
    expect(await (await get(handler)).json()).toEqual({ build: SHA });
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", OTHER_SHA);
    const second = await get(handler);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ build: OTHER_SHA });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["39 characters", SHA.slice(0, 39)],
    ["upper case", SHA.toUpperCase()],
  ])("answers a null build when the value is %s", async (_label, value) => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", value);
    const result = await get(route());
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ build: null });
  });

  it("never reads the database", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", SHA);
    const result = await get(route());
    expect(result.status).toBe(200);
    expect(databaseReads).toBe(0);
  });

  it("is registered as a public route with no other rule", () => {
    expect(ROUTES.healthBuild).toEqual({
      id: "healthBuild",
      path: "/api/health/build",
      access: "public",
    });
  });
});
