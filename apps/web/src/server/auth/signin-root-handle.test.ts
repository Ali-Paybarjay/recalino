import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { RouteMeta } from "../routes";
import { ROUTES } from "../routes";

// P12-12 AC-24: completeSignIn and claimSignInFence refuse a transaction handle (AC-23). The route
// wrapper (api.ts) gives a handler a transaction handle only on a route whose idempotency is
// "required"; the two routes that sign in on the real path must therefore never get it. This test
// only reads the route table and the two route files; it changes nothing.

const app = resolve(import.meta.dirname, "../../app");

describe("sign-in routes get the root database handle (P12-12 AC-24)", () => {
  it("root handle: authCallback and devAuthSession routes are not idempotency required", () => {
    const signInRoutes: RouteMeta[] = [ROUTES.authCallback, ROUTES.devAuthSession];
    for (const meta of signInRoutes) {
      expect(meta.idempotency, meta.id).not.toBe("required");
      expect(meta.idempotency, meta.id).toBeUndefined();
    }

    // The two route files register exactly these route entries with the sign-in handlers.
    const callback = readFileSync(resolve(app, "auth/callback/route.ts"), "utf8");
    expect(callback).toContain("defineRoute(ROUTES.authCallback, callbackHandler())");
    const devSession = readFileSync(resolve(app, "dev/auth/session/route.ts"), "utf8");
    expect(devSession).toContain("defineRoute(ROUTES.devAuthSession, devSessionHandler())");
  });
});
