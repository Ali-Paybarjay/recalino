import { randomUUID } from "node:crypto";
import {
  CURRENT_VERSIONS,
  claimSignInFence,
  completeSignIn,
  createSignupIntent,
} from "@recalino/core/acc";
import { connectionConfig, createDatabase, type Database, type DB } from "@recalino/core/db";
import { Kysely, PostgresDialect, type PostgresPool } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthUser } from "../../../../../packages/core/test/auth-users";
import {
  LOCAL_ADMIN_DATABASE_URL,
  testDatabaseUrl,
} from "../../../../../packages/core/test/local-db";
import { defineRoute } from "../api";
import { ROUTES } from "../routes";
import { flowDeps, memoryJar, routeDeps } from "../test-support";
import { callbackHandler, INTENT_COOKIE } from "./flow";
import type { AuthGateway } from "./gateway";

// P12-12 AC-12 (R2-P1209-02): unknown outcomes and failures around the fence and the Auth
// deletion, each on its own; none counts as a success. The callback runs through the real route
// wrapper on real Postgres. The only stand-in is the Auth service boundary (AuthGateway), whose
// deleteUser has the real effect of a Supabase hard delete unless a case says otherwise.
// completeSignIn and claimSignInFence are the real functions; the test only keeps their outcomes.
// Every row written here belongs to a fresh Auth user of this file; every assertion reads only
// those rows.

vi.mock("@recalino/core/acc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@recalino/core/acc")>();
  return {
    ...actual,
    completeSignIn: vi.fn(actual.completeSignIn),
    claimSignInFence: vi.fn(actual.claimSignInFence),
  };
});

const ORIGIN = "http://localhost:3000";
const SIGN_IN_ERROR = `${ORIGIN}/?error=signin`;
const db = createDatabase(testDatabaseUrl(), { maxConnections: 4 });
const observer = new pg.Client({ connectionString: LOCAL_ADMIN_DATABASE_URL });
observer.on("error", () => {});

beforeAll(async () => {
  await observer.connect();
});

const harnesses = new Set<Harness>();
afterAll(async () => {
  for (const harness of harnesses) await harness.close();
  await db.destroy();
  await observer.end();
});

// ---------------------------------------------------------------------------------------------
// Test-only connection tool (AC-17): one real connection of the app role whose statements can be
// held before they are sent or after they ran, and then released, failed or answered as lost.

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Outcome = "pass" | "fail";

interface HoldSpec {
  match: (text: string) => boolean;
  /** The nth matching statement after the hold is made; 1 by default. */
  nth?: number;
  phase: "before" | "after";
}

interface Held {
  reached: Promise<void>;
  /** "fail" before: the statement is never sent; "fail" after: it ran, its answer is lost. */
  release(outcome?: Outcome): void;
}

interface Harness {
  db: Database;
  pid: number;
  statements: string[];
  hold(spec: HoldSpec): Held;
  close(): Promise<void>;
}

async function connection(): Promise<Harness> {
  const client = new pg.Client(connectionConfig(testDatabaseUrl()));
  let open = true;
  client.on("error", () => {
    open = false;
  });
  client.on("end", () => {
    open = false;
  });
  await client.connect();
  const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
  const pid = Number(rows[0]?.pid);
  const statements: string[] = [];
  const holds: {
    spec: HoldSpec;
    seen: number;
    reached: Deferred<void>;
    gate: Deferred<Outcome>;
  }[] = [];

  function pause(text: string, phase: HoldSpec["phase"]): Promise<Outcome> | undefined {
    for (const hold of holds) {
      if (hold.spec.phase !== phase || !hold.spec.match(text)) continue;
      hold.seen += 1;
      if (hold.seen !== (hold.spec.nth ?? 1)) continue;
      hold.reached.resolve();
      return hold.gate.promise;
    }
    return undefined;
  }

  const proxy = {
    async query(text: string, parameters: readonly unknown[] = []) {
      statements.push(text);
      if ((await pause(text, "before")) === "fail")
        throw new Error("Synthetic failure: the statement was not sent");
      const result = await client.query(text, [...parameters]);
      if ((await pause(text, "after")) === "fail")
        throw new Error("Synthetic failure: the statement ran, its answer was lost");
      return result;
    },
    release() {},
  };
  let closed = false;
  const pool = {
    connect: async () => proxy,
    end: async () => {
      if (closed) return;
      closed = true;
      for (const hold of holds) hold.gate.resolve("pass");
      if (open) await client.end();
    },
    options: {},
  } as unknown as PostgresPool;
  const kysely = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  const harness: Harness = {
    db: kysely,
    pid,
    statements,
    hold(spec) {
      const entry = { spec, seen: 0, reached: deferred<void>(), gate: deferred<Outcome>() };
      holds.push(entry);
      return {
        reached: entry.reached.promise,
        release: (outcome = "pass") => entry.gate.resolve(outcome),
      };
    },
    close: async () => {
      harnesses.delete(harness);
      await kysely.destroy();
    },
  };
  harnesses.add(harness);
  return harness;
}

const isCommit = (text: string) => text === "commit";
const insertsFence = (text: string) =>
  text.startsWith("insert into") && text.includes('"acc"."signin_fence"');

/**
 * Ends the backend of `pid` from the observer, so a statement held before it is sent never
 * reaches the database: a real failure to commit, not an error of the test tool.
 */
async function endBackend(pid: number) {
  const { rows } = await observer.query<{ ended: boolean }>(
    "select pg_catalog.pg_terminate_backend($1, 10000) as ended",
    [pid],
  );
  expect(rows[0]?.ended).toBe(true);
}

function track<T>(promise: Promise<T>) {
  const state = { settled: false };
  const done = promise.finally(() => {
    state.settled = true;
  });
  done.catch(() => {});
  return { state, done };
}

// ---------------------------------------------------------------------------------------------
// The Auth service boundary

async function removeAuthUser(userId: string) {
  await observer.query("delete from auth.users where id = $1", [userId]);
}

async function authUserExists(userId: string): Promise<boolean> {
  const { rows } = await observer.query("select 1 from auth.users where id = $1", [userId]);
  return rows.length === 1;
}

function authBoundary() {
  const boundary = {
    codes: new Map<string, string>(),
    log: [] as string[],
    deleteCalls: [] as unknown[][],
    signOutEffect: async (): Promise<void> => {},
    deleteEffect: (id: string): Promise<void> => removeAuthUser(id),
    gateway: undefined as unknown as AuthGateway,
  };
  boundary.gateway = {
    googleSignInUrl: async (callback) =>
      `http://127.0.0.1:54321/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(callback)}`,
    exchangeCode: async (code) => {
      const id = boundary.codes.get(code);
      return id === undefined ? null : { id };
    },
    currentUser: async () => null,
    signOut: async () => {
      boundary.log.push("signOut:start");
      try {
        await boundary.signOutEffect();
      } catch (error) {
        boundary.log.push("signOut:rejected");
        throw error;
      }
      boundary.log.push("signOut:resolved");
    },
    deleteUser: async (...args: unknown[]) => {
      boundary.deleteCalls.push(args);
      boundary.log.push("deleteUser:start");
      try {
        await boundary.deleteEffect(String(args[0]));
      } catch (error) {
        boundary.log.push("deleteUser:rejected");
        throw error;
      }
      boundary.log.push("deleteUser:resolved");
    },
  };
  return boundary;
}

type Boundary = ReturnType<typeof authBoundary>;

async function callback(
  boundary: Boundary,
  userId: string,
  options: { intentId?: string; database?: Database } = {},
): Promise<string | null> {
  const jar = memoryJar();
  if (options.intentId !== undefined) jar.set(INTENT_COOKIE, options.intentId, 600);
  const code = randomUUID();
  boundary.codes.set(code, userId);
  const route = defineRoute(
    ROUTES.authCallback,
    callbackHandler(flowDeps(boundary.gateway, jar)),
    routeDeps(options.database ?? db),
  );
  const response = await route(new Request(`${ORIGIN}/auth/callback?code=${code}`));
  return response.headers.get("location");
}

// ---------------------------------------------------------------------------------------------
// Outcomes of the real core functions, and the rows of one user

interface Mark {
  signIns: number;
  claims: number;
}

function mark(): Mark {
  return {
    signIns: vi.mocked(completeSignIn).mock.results.length,
    claims: vi.mocked(claimSignInFence).mock.results.length,
  };
}

async function settled(results: readonly { value: unknown }[]) {
  const all = await Promise.allSettled(results.map((result) => result.value));
  return all.map((entry) => (entry.status === "fulfilled" ? entry.value : "rejected"));
}

async function outcomesSince(from: Mark) {
  return {
    signIns: await settled(vi.mocked(completeSignIn).mock.results.slice(from.signIns)),
    claims: await settled(vi.mocked(claimSignInFence).mock.results.slice(from.claims)),
  };
}

async function intent() {
  return (
    await createSignupIntent(db, { versions: CURRENT_VERSIONS, ttlSeconds: 600, now: new Date() })
  ).id;
}

async function intentConsumed(id: string): Promise<boolean> {
  const row = await db
    .selectFrom("acc.signup_intent")
    .select("consumed_at")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return row.consumed_at !== null;
}

async function rowsOf(userId: string) {
  return {
    account: await db
      .selectFrom("acc.user_account")
      .selectAll()
      .where("id", "=", userId)
      .executeTakeFirst(),
    fences: await db
      .selectFrom("acc.signin_fence")
      .selectAll()
      .where("user_id", "=", userId)
      .execute(),
  };
}

const FULL_REMOVAL = [
  "signOut:start",
  "signOut:resolved",
  "deleteUser:start",
  "deleteUser:resolved",
];

/**
 * The next sign-in of the same Auth user, which is still there and has no account row: even with
 * valid declarations it returns no_account, the claim returns fenced, sign-out succeeds and the
 * deletion is sent, with its real effect. The fence stays.
 */
async function nextSignInRemoves(userId: string, fences: unknown[]) {
  expect(await authUserExists(userId)).toBe(true);
  expect((await rowsOf(userId)).account).toBeUndefined();
  const boundary = authBoundary();
  const from = mark();
  const id = await intent();
  expect(await callback(boundary, userId, { intentId: id })).toBe(SIGN_IN_ERROR);
  expect(await outcomesSince(from)).toEqual({
    signIns: [{ kind: "no_account" }],
    claims: ["fenced"],
  });
  expect(boundary.log).toEqual(FULL_REMOVAL);
  expect(boundary.deleteCalls).toEqual([[userId]]);
  expect(await authUserExists(userId)).toBe(false);
  const after = await rowsOf(userId);
  expect(after.account).toBeUndefined();
  expect(after.fences).toEqual(fences);
  expect(await intentConsumed(id)).toBe(false);
}

// ---------------------------------------------------------------------------------------------

describe("unknown outcomes after the fence (P12-12 AC-12)", () => {
  it("unknown: delete error", async () => {
    const userId = await createAuthUser();
    const boundary = authBoundary();
    boundary.deleteEffect = async () => {
      throw new Error("Synthetic Auth deletion error");
    };
    const from = mark();
    expect(await callback(boundary, userId)).toBe(SIGN_IN_ERROR);
    expect(await outcomesSince(from)).toEqual({
      signIns: [{ kind: "no_account" }],
      claims: ["fenced"],
    });
    expect(boundary.log).toEqual([
      "signOut:start",
      "signOut:resolved",
      "deleteUser:start",
      "deleteUser:rejected",
    ]);
    // No deletion effect: the Auth user stays, the fence stays, no account was created.
    expect(await authUserExists(userId)).toBe(true);
    const state = await rowsOf(userId);
    expect(state.account).toBeUndefined();
    expect(state.fences).toHaveLength(1);
    await nextSignInRemoves(userId, state.fences);
  });

  it("unknown: timeout", async () => {
    const userId = await createAuthUser();
    const boundary = authBoundary();
    const started = deferred<void>();
    const answer = deferred<void>();
    boundary.deleteEffect = () => {
      started.resolve();
      return answer.promise;
    };
    const run = track(callback(boundary, userId));
    await started.promise;
    expect(run.state.settled).toBe(false);
    // The Auth step passes its deadline with no effect.
    answer.reject(Object.assign(new Error("Synthetic Auth timeout"), { name: "TimeoutError" }));
    expect(await run.done).toBe(SIGN_IN_ERROR);
    expect(boundary.log).toEqual([
      "signOut:start",
      "signOut:resolved",
      "deleteUser:start",
      "deleteUser:rejected",
    ]);
    expect(await authUserExists(userId)).toBe(true);
    const state = await rowsOf(userId);
    expect(state.account).toBeUndefined();
    expect(state.fences).toHaveLength(1);
    await nextSignInRemoves(userId, state.fences);
  });

  it("unknown: lost response after effect", async () => {
    const userId = await createAuthUser();
    const boundary = authBoundary();
    boundary.deleteEffect = async (id) => {
      await removeAuthUser(id);
      throw new Error("Synthetic lost response after the deletion took effect");
    };
    expect(await callback(boundary, userId)).toBe(SIGN_IN_ERROR);
    expect(boundary.log).toEqual([
      "signOut:start",
      "signOut:resolved",
      "deleteUser:start",
      "deleteUser:rejected",
    ]);
    expect(boundary.deleteCalls).toEqual([[userId]]);
    // State only: the fence stays, no account row, no Auth user.
    const state = await rowsOf(userId);
    expect(state.fences).toHaveLength(1);
    expect(state.account).toBeUndefined();
    expect(await authUserExists(userId)).toBe(false);
  });

  it("unknown: restart between fence and delete", async () => {
    const userId = await createAuthUser();
    // The first process commits the fence and stops before its sign-out ends: it never deletes.
    const gone = authBoundary();
    const stopped = deferred<void>();
    const never = deferred<void>();
    gone.signOutEffect = () => {
      stopped.resolve();
      return never.promise;
    };
    const from = mark();
    const abandoned = track(callback(gone, userId));
    await stopped.promise;
    expect((await outcomesSince(from)).claims).toEqual(["fenced"]);
    expect(gone.deleteCalls).toEqual([]);
    const state = await rowsOf(userId);
    expect(state.fences).toHaveLength(1);
    expect(state.account).toBeUndefined();

    // After the restart, the next sign-in of the same Auth user removes it.
    await nextSignInRemoves(userId, state.fences);

    // The abandoned run never reaches a deletion, whatever happens to it later.
    never.reject(new Error("Synthetic process stop"));
    expect(await abandoned.done).toBe(SIGN_IN_ERROR);
    expect(gone.deleteCalls).toEqual([]);
  });

  it("unknown: lost commit answer of the claim", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      // The claim's COMMIT ran; its answer is lost, so the claim rejects: an unknown outcome.
      const held = a.hold({ match: isCommit, nth: 2, phase: "after" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await held.reached;
      held.release("fail");
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      const state = await rowsOf(userId);
      expect(state.fences).toHaveLength(1);
      expect(state.account).toBeUndefined();
      await nextSignInRemoves(userId, state.fences);
    } finally {
      await a.close();
    }
  });

  it("unknown: claim fails before commit", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      expect((await rowsOf(userId)).fences).toEqual([]);
      const boundary = authBoundary();
      const from = mark();
      const held = a.hold({ match: isCommit, nth: 2, phase: "before" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await held.reached;
      held.release("fail");
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      // No fence was written: the state is the one before any fence.
      expect(await rowsOf(userId)).toEqual({ account: undefined, fences: [] });

      // The next sign-in with valid declarations creates the account, as today.
      const next = authBoundary();
      const fromNext = mark();
      const id = await intent();
      expect(await callback(next, userId, { intentId: id })).toBe(`${ORIGIN}/setup`);
      expect(await outcomesSince(fromNext)).toEqual({
        signIns: [{ kind: "created" }],
        claims: [],
      });
      expect(next.log).toEqual([]);
      const after = await rowsOf(userId);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.fences).toEqual([]);
      expect(await intentConsumed(id)).toBe(true);
    } finally {
      await a.close();
    }
  });

  it("unknown: repeat claim fails before commit, the earlier fence stays", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      expect(await claimSignInFence(db, userId)).toBe("fenced");
      const earlier = (await rowsOf(userId)).fences;
      expect(earlier).toHaveLength(1);

      const boundary = authBoundary();
      const from = mark();
      const held = a.hold({ match: isCommit, nth: 2, phase: "before" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await held.reached;
      held.release("fail");
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      const state = await rowsOf(userId);
      expect(state.fences).toEqual(earlier);
      expect(state.account).toBeUndefined();
      await nextSignInRemoves(userId, earlier);
    } finally {
      await a.close();
    }
  });

  it("unknown: claim fails before commit, a real COMMIT failure: no fence, no deletion, the next sign-in creates", async () => {
    // A connection of its own: once ended it serves no other run.
    const a = await connection();
    try {
      const userId = await createAuthUser();
      expect((await rowsOf(userId)).fences).toEqual([]);
      const boundary = authBoundary();
      const from = mark();
      const held = a.hold({ match: isCommit, nth: 2, phase: "before" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await held.reached;
      // The fence was inserted in the open transaction; the connection ends before its COMMIT.
      expect(a.statements.some(insertsFence)).toBe(true);
      await endBackend(a.pid);
      held.release();
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      expect(await rowsOf(userId)).toEqual({ account: undefined, fences: [] });

      const next = authBoundary();
      const fromNext = mark();
      const id = await intent();
      expect(await callback(next, userId, { intentId: id })).toBe(`${ORIGIN}/setup`);
      expect(await outcomesSince(fromNext)).toEqual({
        signIns: [{ kind: "created" }],
        claims: [],
      });
      expect(next.log).toEqual([]);
      expect(next.deleteCalls).toEqual([]);
      const after = await rowsOf(userId);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.fences).toEqual([]);
      expect(await intentConsumed(id)).toBe(true);
    } finally {
      await a.close();
    }
  });

  it("unknown: repeat claim, a real COMMIT failure: the earlier fence stays, no deletion, the next sign-in removes", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      expect(await claimSignInFence(db, userId)).toBe("fenced");
      const earlier = (await rowsOf(userId)).fences;
      expect(earlier).toHaveLength(1);

      const boundary = authBoundary();
      const from = mark();
      const held = a.hold({ match: isCommit, nth: 2, phase: "before" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await held.reached;
      expect(a.statements.some(insertsFence)).toBe(true);
      await endBackend(a.pid);
      held.release();
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      const state = await rowsOf(userId);
      expect(state.fences).toEqual(earlier);
      expect(state.account).toBeUndefined();
      await nextSignInRemoves(userId, earlier);
    } finally {
      await a.close();
    }
  });
});
