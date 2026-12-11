import { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// P12-13 AC-6: the allowed probe (GET /api/health, no deep parameter, no body, no auth header)
// from a cold import of the proxy and the route, through the proxy, the route wrapper and the
// handler. Nothing is replaced: the spies below pass every call through and only record it.
// "Cold" here is vitest's module registry reset: the app and workspace modules are evaluated anew
// for this test; packages under node_modules (next, pg) stay in Node's own cache.

const seen = vi.hoisted(() => ({
  runDueJobs: 0,
  claimJobs: 0,
  runJobsSoon: 0,
  after: 0,
  getDatabase: 0,
}));

beforeEach(() => {
  vi.resetModules();
  for (const key of Object.keys(seen)) seen[key as keyof typeof seen] = 0;
  vi.doMock("@recalino/core/plt", async (original) => {
    const actual = await original<typeof import("@recalino/core/plt")>();
    return {
      ...actual,
      runDueJobs: (...args: Parameters<typeof actual.runDueJobs>) => {
        seen.runDueJobs++;
        return actual.runDueJobs(...args);
      },
      claimJobs: (...args: Parameters<typeof actual.claimJobs>) => {
        seen.claimJobs++;
        return actual.claimJobs(...args);
      },
    };
  });
  vi.doMock("next/server", async (original) => {
    const actual = await original<typeof import("next/server")>();
    return {
      ...actual,
      after: (...args: Parameters<typeof actual.after>) => {
        seen.after++;
        return actual.after(...args);
      },
    };
  });
  vi.doMock("./db", async (original) => {
    const actual = await original<typeof import("./db")>();
    return {
      ...actual,
      getDatabase: () => {
        seen.getDatabase++;
        return actual.getDatabase();
      },
    };
  });
  vi.doMock("./jobs", async (original) => {
    const actual = await original<typeof import("./jobs")>();
    return {
      ...actual,
      runJobsSoon: (...args: Parameters<typeof actual.runJobsSoon>) => {
        seen.runJobsSoon++;
        return actual.runJobsSoon(...args);
      },
    };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("@recalino/core/plt");
  vi.doUnmock("next/server");
  vi.doUnmock("./db");
  vi.doUnmock("./jobs");
});

it("answers the public probe from a cold start with no database, job, wake, outbound call, redirect or cookie", async () => {
  const connect = vi.spyOn(Socket.prototype, "connect");
  const fetch = vi.spyOn(globalThis, "fetch");
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });

  const { NextRequest } = await import("next/server");
  const { proxy } = await import("../proxy");
  const route = await import("../app/api/health/route");

  const request = new NextRequest("http://localhost/api/health", { method: "GET" });
  const passed = await proxy(request);
  expect(passed.status).toBe(200);
  expect(passed.headers.get("x-middleware-next")).toBe("1");
  expect(passed.headers.get("location")).toBeNull();
  expect(passed.headers.get("set-cookie")).toBeNull();
  expect(passed.headers.get("x-middleware-set-cookie")).toBeNull();

  const response = await route.GET(new Request("http://localhost/api/health", { method: "GET" }));
  expect(response.status).toBe(200);
  expect(response.redirected).toBe(false);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("cache-control")).toBe("no-store");
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(await response.json()).toEqual({ status: "ok", build: "none" });

  expect(seen).toEqual({ runDueJobs: 0, claimJobs: 0, runJobsSoon: 0, after: 0, getDatabase: 0 });
  expect(connect).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  // One log line: the wrapper's request line for this call.
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({
      level: "info",
      event: "request",
      request_id: requestId,
      route: "health",
      method: "GET",
      status: 200,
    }),
  ]);
});
