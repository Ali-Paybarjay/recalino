import { randomUUID } from "node:crypto";
import {
  CURRENT_VERSIONS,
  claimSignInFence,
  completeSignIn,
  createSignupIntent,
  tombstoneAccount,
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

// P12-12 (R2-P1209-02): the sign-in callback through the real route wrapper, on real Postgres.
// The only stand-in is the Auth service boundary (AuthGateway): its deleteUser has the real effect
// of a Supabase hard delete, the removal of the auth.users row with its cascade, and every step is
// logged with its start and its end, so the order of effects, the kind of deletion and a late
// continuation are visible. completeSignIn and claimSignInFence are the real functions; the test
// only keeps their outcomes (vi.fn around the actual implementation).
//
// Every row written here belongs to a fresh Auth user of this file; every assertion reads only
// those rows. Financial rows of the fixture are dated in 2020, in USD and closed, so no reader of
// all users (current-month costs, open holds) ever counts them.

vi.mock("@recalino/core/acc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@recalino/core/acc")>();
  return {
    ...actual,
    completeSignIn: vi.fn(actual.completeSignIn),
    claimSignInFence: vi.fn(actual.claimSignInFence),
  };
});

const ORIGIN = "http://localhost:3000";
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
// Test-only connection tool (AC-17): one real connection of the app role whose statements are
// recorded and can be held before they are sent or after they ran, until the test releases them.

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

const isLock = (text: string) => text.includes("pg_advisory_xact_lock");
const isCommit = (text: string) => text === "commit";

function track<T>(promise: Promise<T>) {
  const state = { settled: false };
  const done = promise.finally(() => {
    state.settled = true;
  });
  done.catch(() => {});
  return { state, done };
}

/** Lets pending work run: one round trip on the observer connection. */
async function roundTrip() {
  await observer.query("select 1");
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
    /** Each step's start and end, in order. */
    log: [] as string[],
    /** The arguments of every deleteUser call: only an id, so Supabase's hard delete applies. */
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

/** One return from Google for `userId`, through the real callback route. */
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

const SIGN_IN_ERROR = `${ORIGIN}/?error=signin`;

// ---------------------------------------------------------------------------------------------
// Outcomes of the real core functions, from a mark on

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

function signInsSince(from: Mark) {
  return settled(vi.mocked(completeSignIn).mock.results.slice(from.signIns));
}

async function outcomesSince(from: Mark) {
  return {
    signIns: await signInsSince(from),
    claims: await settled(vi.mocked(claimSignInFence).mock.results.slice(from.claims)),
  };
}

// ---------------------------------------------------------------------------------------------
// Fixtures

async function intent() {
  return (
    await createSignupIntent(db, { versions: CURRENT_VERSIONS, ttlSeconds: 600, now: new Date() })
  ).id;
}

async function newAccount() {
  const userId = await createAuthUser();
  expect(await completeSignIn(db, { userId, intentId: await intent(), now: new Date() })).toEqual({
    kind: "created",
  });
  return userId;
}

async function intentConsumed(id: string): Promise<boolean> {
  const row = await db
    .selectFrom("acc.signup_intent")
    .select("consumed_at")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return row.consumed_at !== null;
}

/** The account, its profile and acceptances, and the fence of one user. */
async function accountRows(userId: string) {
  return {
    account: await db
      .selectFrom("acc.user_account")
      .selectAll()
      .where("id", "=", userId)
      .executeTakeFirst(),
    profile: await db
      .selectFrom("acc.learning_profile")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirst(),
    consents: await db
      .selectFrom("acc.consent")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute(),
    fences: await db
      .selectFrom("acc.signin_fence")
      .selectAll()
      .where("user_id", "=", userId)
      .execute(),
  };
}

const PAST = new Date("2020-01-15T10:00:00Z");
const PAST_END = new Date("2020-02-15T10:00:00Z");

/** Closed, past-dated USD rows of each financial kind for one account (AC-8). */
async function addFinancialRows(userId: string) {
  const key = `p12-12-${randomUUID()}`;
  const entitlement = await db
    .insertInto("quota.entitlement")
    .values({
      user_id: userId,
      starts_at: PAST,
      ends_at: PAST_END,
      closed_at: PAST_END,
      operation_key: `${key}-entitlement`,
      created_at: PAST,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const reservation = await db
    .insertInto("quota.reservation")
    .values({
      user_id: userId,
      entitlement_id: entitlement.id,
      operation_key: `${key}-reservation`,
      amounts: JSON.stringify({ audio: 60 }),
      settled_amounts: JSON.stringify({ audio: 60 }),
      created_at: PAST,
      closed_at: PAST,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("quota.ledger")
    .values([
      {
        user_id: userId,
        entitlement_id: entitlement.id,
        reservation_id: null,
        kind: "grant",
        dimension: "audio",
        amount: 3600,
        balance_delta: 3600,
        operation_key: `${key}-grant`,
        created_at: PAST,
      },
      {
        user_id: userId,
        entitlement_id: entitlement.id,
        reservation_id: reservation.id,
        kind: "reserve",
        dimension: "audio",
        amount: 60,
        balance_delta: -60,
        operation_key: `${key}-reserve`,
        created_at: PAST,
      },
    ])
    .execute();
  const sessionId = randomUUID();
  await db
    .insertInto("quota.cost_hold")
    .values({
      user_id: userId,
      session_id: sessionId,
      operation_key: `${key}-hold`,
      maximum_micros: 1000,
      currency: "USD",
      reservation_id: reservation.id,
      created_at: PAST,
      closed_at: PAST,
    })
    .execute();
  await db
    .insertInto("quota.provider_cost")
    .values({
      user_id: userId,
      session_id: sessionId,
      operation_key: `${key}-cost`,
      provider: "synthetic",
      model: "synthetic",
      currency: "USD",
      amount_micros: 500,
      created_at: PAST,
    })
    .execute();
}

async function financialRows(userId: string) {
  return {
    entitlements: await db
      .selectFrom("quota.entitlement")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute(),
    reservations: await db
      .selectFrom("quota.reservation")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute(),
    ledger: await db
      .selectFrom("quota.ledger")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute(),
    holds: await db
      .selectFrom("quota.cost_hold")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute(),
    costs: await db
      .selectFrom("quota.provider_cost")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("id")
      .execute(),
  };
}

// ---------------------------------------------------------------------------------------------

describe("sign-in callback and the fence (P12-12 AC-6 to AC-10, AC-13)", () => {
  it("callback: tombstoned account, no Auth deletion of any kind, account and financial rows unchanged", async () => {
    const userId = await newAccount();
    await addFinancialRows(userId);
    await db
      .transaction()
      .execute((tx) => tombstoneAccount(tx, { userId, requestId: randomUUID() }));
    const before = { ...(await accountRows(userId)), ...(await financialRows(userId)) };
    expect(before.account?.deleted_at).not.toBeNull();
    expect(before.entitlements).toHaveLength(1);
    expect(before.reservations).toHaveLength(1);
    expect(before.ledger).toHaveLength(2);
    expect(before.holds).toHaveLength(1);
    expect(before.costs).toHaveLength(1);

    const boundary = authBoundary();
    const from = mark();
    // With fresh declarations too: a tombstoned account is never reopened or recreated.
    const id = await intent();
    expect(await callback(boundary, userId, { intentId: id })).toBe(SIGN_IN_ERROR);
    expect(await callback(boundary, userId)).toBe(SIGN_IN_ERROR);

    expect(await outcomesSince(from)).toEqual({
      signIns: [{ kind: "no_account" }, { kind: "no_account" }],
      claims: ["tombstoned", "tombstoned"],
    });
    expect(boundary.log).toEqual([
      "signOut:start",
      "signOut:resolved",
      "signOut:start",
      "signOut:resolved",
    ]);
    expect(boundary.deleteCalls).toEqual([]);
    expect(await authUserExists(userId)).toBe(true);
    const after = { ...(await accountRows(userId)), ...(await financialRows(userId)) };
    expect(after).toEqual(before);
    expect(after.fences).toEqual([]);
    expect(await intentConsumed(id)).toBe(false);
  });

  it("callback: active claim, no deletion", async () => {
    // A's callback gets no_account; before its claim, B creates the account on another connection.
    const a = await connection();
    try {
      const userId = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      const claimLock = a.hold({ match: isLock, nth: 2, phase: "before" });
      const first = track(callback(boundary, userId, { database: a.db }));
      await claimLock.reached;
      // Only the sign-in is read here: the claim is held and has no outcome yet.
      expect(await signInsSince(from)).toEqual([{ kind: "no_account" }]);

      const id = await intent();
      expect(await completeSignIn(db, { userId, intentId: id, now: new Date() })).toEqual({
        kind: "created",
      });
      const created = await accountRows(userId);
      expect(boundary.log).toEqual([]);
      claimLock.release();

      expect(await first.done).toBe(SIGN_IN_ERROR);
      expect((await outcomesSince(from)).claims).toEqual(["active"]);
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      const after = await accountRows(userId);
      expect(after).toEqual(created);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.profile).toBeDefined();
      expect(after.consents).toHaveLength(2);
      expect(after.fences).toEqual([]);
    } finally {
      await a.close();
    }
  });

  it("callback: claim throws, no deletion", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      const claimLock = a.hold({ match: isLock, nth: 2, phase: "before" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await claimLock.reached;
      claimLock.release("fail");
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      const after = await accountRows(userId);
      expect(after.account).toBeUndefined();
      expect(after.fences).toEqual([]);
    } finally {
      await a.close();
    }
  });

  it("callback: fenced user deleted once", async () => {
    const userId = await createAuthUser();
    const boundary = authBoundary();
    const from = mark();
    expect(await callback(boundary, userId)).toBe(SIGN_IN_ERROR);
    expect(await outcomesSince(from)).toEqual({
      signIns: [{ kind: "no_account" }],
      claims: ["fenced"],
    });
    // Sign-out ends before the deletion starts; one deletion, with the id as its only argument.
    expect(boundary.log).toEqual([
      "signOut:start",
      "signOut:resolved",
      "deleteUser:start",
      "deleteUser:resolved",
    ]);
    expect(boundary.deleteCalls).toEqual([[userId]]);
    expect(await authUserExists(userId)).toBe(false);
    const after = await accountRows(userId);
    expect(after.account).toBeUndefined();
    expect(after.fences).toHaveLength(1);
  });

  it("callback: active account signs in, no deletion", async () => {
    const boundary = authBoundary();
    const userId = await createAuthUser();
    expect(await callback(boundary, userId, { intentId: await intent() })).toBe(`${ORIGIN}/setup`);
    const created = await accountRows(userId);
    const from = mark();
    // The returning learner, with and without fresh declarations: today's outcome.
    expect(await callback(boundary, userId)).toBe(`${ORIGIN}/today`);
    expect(await callback(boundary, userId, { intentId: await intent() })).toBe(`${ORIGIN}/today`);
    expect(await outcomesSince(from)).toEqual({
      signIns: [{ kind: "signed_in" }, { kind: "signed_in" }],
      claims: [],
    });
    expect(boundary.log).toEqual([]);
    expect(boundary.deleteCalls).toEqual([]);
    expect(await authUserExists(userId)).toBe(true);
    const after = await accountRows(userId);
    expect(after.account).toEqual(created.account);
    expect(after.profile).toEqual(created.profile);
    expect(after.fences).toEqual([]);
  });

  it("callback: SZ, claim active, sign-out only, no deletion", async () => {
    // "Account + fence" arises only from a build before the fence; it is made by hand here.
    const userId = await newAccount();
    await db.insertInto("acc.signin_fence").values({ user_id: userId }).execute();
    const before = await accountRows(userId);
    const boundary = authBoundary();
    const from = mark();
    const id = await intent();
    expect(await callback(boundary, userId, { intentId: id })).toBe(SIGN_IN_ERROR);
    expect(await outcomesSince(from)).toEqual({
      signIns: [{ kind: "no_account" }],
      claims: ["active"],
    });
    expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
    expect(boundary.deleteCalls).toEqual([]);
    expect(await authUserExists(userId)).toBe(true);
    expect(await accountRows(userId)).toEqual(before);
    expect(await intentConsumed(id)).toBe(false);
  });
});

describe("sign-in callback step order (P12-12 AC-7, AC-21)", () => {
  it("T-order: while the claim is pending no signOut and no deleteUser starts; after the claim rejects, signOut runs and no deleteUser is sent", async () => {
    const a = await connection();
    try {
      // The claim's COMMIT ran, its answer is held: the claim is still pending.
      const pendingUser = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      const heldAnswer = a.hold({ match: isCommit, nth: 2, phase: "after" });
      const pending = track(callback(boundary, pendingUser, { database: a.db }));
      await heldAnswer.reached;
      await roundTrip();
      expect(boundary.log).toEqual([]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(pending.state.settled).toBe(false);
      heldAnswer.release();
      expect(await pending.done).toBe(SIGN_IN_ERROR);
      expect((await outcomesSince(from)).claims).toEqual(["fenced"]);
      expect(boundary.log).toEqual([
        "signOut:start",
        "signOut:resolved",
        "deleteUser:start",
        "deleteUser:resolved",
      ]);

      // The claim's COMMIT is held before it is sent, then fails: the claim rejects.
      const rejectedUser = await createAuthUser();
      const second = authBoundary();
      const fromRejected = mark();
      const heldCommit = a.hold({ match: isCommit, nth: 2, phase: "before" });
      const rejected = track(callback(second, rejectedUser, { database: a.db }));
      await heldCommit.reached;
      await roundTrip();
      expect(second.log).toEqual([]);
      expect(rejected.state.settled).toBe(false);
      heldCommit.release("fail");
      expect(await rejected.done).toBe(SIGN_IN_ERROR);
      expect((await outcomesSince(fromRejected)).claims).toEqual(["rejected"]);
      expect(second.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(second.deleteCalls).toEqual([]);
      expect(await authUserExists(rejectedUser)).toBe(true);
      expect((await accountRows(rejectedUser)).fences).toEqual([]);
    } finally {
      await a.close();
    }
  });

  it("T-order: no deleteUser while signOut is pending, and none after it rejects", async () => {
    const userId = await createAuthUser();
    const boundary = authBoundary();
    const started = deferred<void>();
    const gate = deferred<void>();
    boundary.signOutEffect = () => {
      started.resolve();
      return gate.promise;
    };
    const from = mark();
    const run = track(callback(boundary, userId));
    await started.promise;
    // The claim has resolved "fenced" and its fence is committed; sign-out has not ended.
    expect((await outcomesSince(from)).claims).toEqual(["fenced"]);
    expect((await accountRows(userId)).fences).toHaveLength(1);
    await roundTrip();
    expect(boundary.log).toEqual(["signOut:start"]);
    expect(boundary.deleteCalls).toEqual([]);
    expect(run.state.settled).toBe(false);
    gate.reject(new Error("Synthetic sign-out failure"));
    expect(await run.done).toBe(SIGN_IN_ERROR);
    expect(boundary.log).toEqual(["signOut:start", "signOut:rejected"]);
    expect(boundary.deleteCalls).toEqual([]);
    expect(await authUserExists(userId)).toBe(true);
    expect((await accountRows(userId)).fences).toHaveLength(1);
  });

  it("T-order: the callback does not return before deleteUser settles", async () => {
    const userId = await createAuthUser();
    const boundary = authBoundary();
    const started = deferred<void>();
    const gate = deferred<void>();
    boundary.deleteEffect = async (id) => {
      started.resolve();
      await gate.promise;
      await removeAuthUser(id);
    };
    const run = track(callback(boundary, userId));
    await started.promise;
    await roundTrip();
    expect(boundary.log).toEqual(["signOut:start", "signOut:resolved", "deleteUser:start"]);
    expect(run.state.settled).toBe(false);
    expect(await authUserExists(userId)).toBe(true);
    gate.resolve();
    expect(await run.done).toBe(SIGN_IN_ERROR);
    expect(boundary.log).toEqual([
      "signOut:start",
      "signOut:resolved",
      "deleteUser:start",
      "deleteUser:resolved",
    ]);
    expect(boundary.deleteCalls).toEqual([[userId]]);
    expect(await authUserExists(userId)).toBe(false);
  });
});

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

const insertsInto = (table: string) => (text: string) =>
  text.startsWith("insert into") && text.includes(`"acc"."${table}"`);

describe("sign-in callback and the COMMIT of each step (P12-12 AC-12, AC-22)", () => {
  it("T-commit, callback: created stays pending while the COMMIT answer of completeSignIn is held, and no deleteUser is sent", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      const id = await intent();
      // With valid declarations, the callback's first COMMIT is completeSignIn's: it ran, its
      // answer is held.
      const heldAnswer = a.hold({ match: isCommit, nth: 1, phase: "after" });
      const run = track(callback(boundary, userId, { intentId: id, database: a.db }));
      await heldAnswer.reached;
      await roundTrip();
      expect(run.state.settled).toBe(false);
      expect(vi.mocked(completeSignIn).mock.results.length - from.signIns).toBe(1);
      expect(vi.mocked(claimSignInFence).mock.results.length - from.claims).toBe(0);
      expect(boundary.log).toEqual([]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(a.statements.some(insertsInto("user_account"))).toBe(true);

      heldAnswer.release();
      expect(await run.done).toBe(`${ORIGIN}/setup`);
      expect(await outcomesSince(from)).toEqual({ signIns: [{ kind: "created" }], claims: [] });
      expect(boundary.log).toEqual([]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      // A second connection sees the account at once.
      const after = await accountRows(userId);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.profile).toBeDefined();
      expect(after.fences).toEqual([]);
      expect(await intentConsumed(id)).toBe(true);
    } finally {
      await a.close();
    }
  });

  it("T-commit, callback: a real COMMIT failure of completeSignIn rejects, writes nothing, and no signOut or deleteUser is sent", async () => {
    // A connection of its own: once ended it serves no other run.
    const a = await connection();
    try {
      const userId = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      const id = await intent();
      const heldCommit = a.hold({ match: isCommit, nth: 1, phase: "before" });
      const run = track(callback(boundary, userId, { intentId: id, database: a.db }));
      await heldCommit.reached;
      // The account was inserted in the open transaction; its COMMIT never reaches the database.
      expect(a.statements.some(insertsInto("user_account"))).toBe(true);
      await endBackend(a.pid);
      heldCommit.release();
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({ signIns: ["rejected"], claims: [] });
      expect(boundary.log).toEqual([]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      const after = await accountRows(userId);
      expect(after.account).toBeUndefined();
      expect(after.profile).toBeUndefined();
      expect(after.consents).toEqual([]);
      expect(after.fences).toEqual([]);
      expect(await intentConsumed(id)).toBe(false);
    } finally {
      await a.close();
    }
  });

  it("T-commit, callback: a real COMMIT failure of the claim rejects, writes no fence, and only signOut runs", async () => {
    const a = await connection();
    try {
      const userId = await createAuthUser();
      const boundary = authBoundary();
      const from = mark();
      // Without declarations: completeSignIn commits no_account first, then the claim's COMMIT.
      const heldCommit = a.hold({ match: isCommit, nth: 2, phase: "before" });
      const run = track(callback(boundary, userId, { database: a.db }));
      await heldCommit.reached;
      expect(a.statements.some(insertsInto("signin_fence"))).toBe(true);
      expect(boundary.log).toEqual([]);
      await endBackend(a.pid);
      heldCommit.release();
      expect(await run.done).toBe(SIGN_IN_ERROR);
      expect(await outcomesSince(from)).toEqual({
        signIns: [{ kind: "no_account" }],
        claims: ["rejected"],
      });
      expect(boundary.log).toEqual(["signOut:start", "signOut:resolved"]);
      expect(boundary.deleteCalls).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      const after = await accountRows(userId);
      expect(after.account).toBeUndefined();
      expect(after.fences).toEqual([]);
    } finally {
      await a.close();
    }
  });
});
