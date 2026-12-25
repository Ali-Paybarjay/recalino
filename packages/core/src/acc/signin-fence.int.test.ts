import { randomUUID } from "node:crypto";
import { Kysely, PostgresDialect, type PostgresPool, sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthUser } from "../../test/auth-users";
import { LOCAL_ADMIN_DATABASE_URL, testDatabaseUrl } from "../../test/local-db";
import { connectionConfig, createDatabase, type Database, type DB } from "../db";
import { tombstoneAccount } from "./account";
import { CURRENT_VERSIONS } from "./documents";
import {
  canonicalUserId,
  claimSignInFence,
  SignInIsolationError,
  SignInUserIdError,
  signInLockKey,
} from "./signin-fence";
import { completeSignIn, createSignupIntent } from "./signup";

// P12-12 (R2-P1209-02): the sign-in fence on real Postgres, with independent connections and an
// observer connection. Every row these tests write belongs to a fresh Auth user made here, and every
// assertion reads only the rows of those users: no assertion counts a whole table.
//
// The test-only tool below (AC-17) wraps one real pg client per "connection": it records every
// statement the connection sends, can hold a statement before it is sent or its answer after it
// ran until the test releases it (or turns it into a failure), and can rewrite an answer. It lives
// in this file only; packages/core/src/db/index.ts and the app's connection settings are unchanged.

const db = createDatabase(testDatabaseUrl(), { maxConnections: 4 });
/** The observer and the runbook connections: the local superuser, which the app never has. */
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
// Test-only connection tool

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

type Row = Record<string, unknown>;

interface Statement {
  sql: string;
  parameters: readonly unknown[];
  /** The rows the caller received. */
  rows?: Row[];
  /** The rows the database answered, when the test rewrote the answer. */
  actualRows?: Row[];
  /** Not sent: the test failed it before it reached the database. */
  notSent?: boolean;
  /** Ran on the database, but the caller got an error instead of the answer. */
  answerLost?: boolean;
  error?: string;
}

type Outcome = "pass" | "fail";

interface HoldSpec {
  match: (text: string) => boolean;
  /** The nth matching statement after the hold is made; 1 by default. */
  nth?: number;
  /** "before": the statement waits before it is sent; "after": its answer waits after it ran. */
  phase: "before" | "after";
}

interface Held {
  /** Resolves once the matching statement is held. */
  reached: Promise<void>;
  /** "fail" before: the statement is never sent; "fail" after: it ran, but its answer is lost. */
  release(outcome?: Outcome): void;
}

interface Harness {
  db: Database;
  pid: number;
  statements: Statement[];
  hold(spec: HoldSpec): Held;
  rewrite(match: (text: string) => boolean, rows: (rows: Row[]) => Row[]): void;
  close(): Promise<void>;
}

/** One real connection of the app role, recorded and controlled by the test. */
async function connection(defaultIsolation?: "repeatable read" | "serializable"): Promise<Harness> {
  const client = new pg.Client(connectionConfig(testDatabaseUrl()));
  let open = true;
  client.on("error", () => {
    open = false;
  });
  client.on("end", () => {
    open = false;
  });
  await client.connect();
  // Test-only setup, sent before recording starts.
  if (defaultIsolation !== undefined)
    await client.query(`set default_transaction_isolation = '${defaultIsolation}'`);
  const { rows: pidRows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
  const pid = Number(pidRows[0]?.pid);

  const statements: Statement[] = [];
  const holds: {
    spec: HoldSpec;
    seen: number;
    reached: Deferred<void>;
    gate: Deferred<Outcome>;
  }[] = [];
  const rewrites: { match: (text: string) => boolean; rows: (rows: Row[]) => Row[] }[] = [];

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
      const entry: Statement = { sql: text, parameters };
      statements.push(entry);
      if ((await pause(text, "before")) === "fail") {
        entry.notSent = true;
        throw new Error("Synthetic failure: the statement was not sent");
      }
      let result: pg.QueryResult<Row>;
      try {
        result = await client.query<Row>(text, [...parameters]);
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
      entry.rows = result.rows;
      const rewrite = rewrites.find((candidate) => candidate.match(text));
      if (rewrite !== undefined) {
        entry.actualRows = result.rows;
        result = { ...result, rows: rewrite.rows(result.rows) };
        entry.rows = result.rows;
      }
      if ((await pause(text, "after")) === "fail") {
        entry.answerLost = true;
        throw new Error("Synthetic failure: the statement ran, its answer was lost");
      }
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
    rewrite(match, rows) {
      rewrites.push({ match, rows });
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
const isRollback = (text: string) => text === "rollback";
const readsFence = (text: string) => text.includes('"acc"."signin_fence"');
const readsAccount = (text: string) => text.includes('"acc"."user_account"');
const readsIntent = (text: string) => text.includes('"acc"."signup_intent"');
/** A session-level advisory lock or a manual unlock: any advisory call without "xact". */
const SESSION_LOCK = /pg_(try_)?advisory_lock(_shared)?\s*\(|advisory_unlock/i;

/** The recorded statements, split into transactions from begin to commit or rollback. */
function transactions(statements: readonly Statement[]): Statement[][] {
  const out: Statement[][] = [];
  let current: Statement[] | undefined;
  for (const statement of statements) {
    if (statement.sql === "begin") {
      current = [statement];
      out.push(current);
      continue;
    }
    current?.push(statement);
    if (isCommit(statement.sql) || isRollback(statement.sql)) current = undefined;
  }
  return out;
}

/** Whether a promise has settled, without awaiting it. */
function track<T>(promise: Promise<T>) {
  const state = { settled: false };
  const done = promise.finally(() => {
    state.settled = true;
  });
  done.catch(() => {});
  return { state, done };
}

// ---------------------------------------------------------------------------------------------
// Observer

/** Waits until the observer sees `pid` waiting on a lock of `locktype` (a condition, not a delay). */
async function seenWaiting(pid: number, locktype: "advisory" | "relation") {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { rows } = await observer.query<{
      waiting: boolean;
      wait_event_type: string | null;
      wait_event: string | null;
    }>(
      `select exists (select 1 from pg_catalog.pg_locks l
                       where l.pid = $1 and l.locktype = $2 and not l.granted) as waiting,
              a.wait_event_type, a.wait_event
         from pg_catalog.pg_stat_activity a
        where a.pid = $1`,
      [pid, locktype],
    );
    const row = rows[0];
    if (row?.waiting === true && row.wait_event_type === "Lock") return row;
    if (Date.now() > deadline) throw new Error(`Backend never seen waiting on a ${locktype} lock`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** The pg_locks identity of the sign-in lock of `userId` (a bigint advisory key). */
function lockIdentity(userId: string) {
  const key = BigInt.asUintN(64, BigInt(signInLockKey(userId)));
  return { classid: String(key >> 32n), objid: String(key & 0xffffffffn) };
}

/** Granted sign-in locks of `userId` held by `pid`. */
async function signInLocksHeld(pid: number, userId: string): Promise<number> {
  const { classid, objid } = lockIdentity(userId);
  const { rows } = await observer.query<{ n: number }>(
    `select count(*)::int as n from pg_catalog.pg_locks
      where pid = $1 and locktype = 'advisory' and granted
        and classid = $2::oid and objid = $3::oid and objsubid = 1`,
    [pid, classid, objid],
  );
  return rows[0]?.n ?? 0;
}

/** Every advisory lock `pid` holds, of any key. */
async function advisoryLocksHeld(pid: number): Promise<number> {
  const { rows } = await observer.query<{ n: number }>(
    `select count(*)::int as n from pg_catalog.pg_locks
      where pid = $1 and locktype = 'advisory' and granted`,
    [pid],
  );
  return rows[0]?.n ?? 0;
}

/** The real effect of the callback's Auth deletion: Supabase removes auth.users, with cascade. */
async function removeAuthUser(userId: string) {
  await observer.query("delete from auth.users where id = $1", [userId]);
}

// ---------------------------------------------------------------------------------------------
// Fixtures, read through the shared app pool (a second, independent connection)

async function intent(now = new Date()) {
  return (await createSignupIntent(db, { versions: CURRENT_VERSIONS, ttlSeconds: 600, now })).id;
}

async function stateOf(userId: string) {
  const account = await db
    .selectFrom("acc.user_account")
    .selectAll()
    .where("id", "=", userId)
    .executeTakeFirst();
  const fences = await db
    .selectFrom("acc.signin_fence")
    .selectAll()
    .where("user_id", "=", userId)
    .execute();
  const profile = await db
    .selectFrom("acc.learning_profile")
    .selectAll()
    .where("user_id", "=", userId)
    .executeTakeFirst();
  const consents = await db
    .selectFrom("acc.consent")
    .selectAll()
    .where("user_id", "=", userId)
    .orderBy("id")
    .execute();
  return { account, fences, profile, consents };
}

async function intentConsumed(id: string): Promise<boolean> {
  const row = await db
    .selectFrom("acc.signup_intent")
    .select("consumed_at")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  return row.consumed_at !== null;
}

async function authUserExists(userId: string): Promise<boolean> {
  const { rows } = await observer.query("select 1 from auth.users where id = $1", [userId]);
  return rows.length === 1;
}

async function newAccount() {
  const userId = await createAuthUser();
  expect(await completeSignIn(db, { userId, intentId: await intent(), now: new Date() })).toEqual({
    kind: "created",
  });
  return userId;
}

/** Negative control 1 (AC-17, AC-19): the claim without the sign-in lock. */
function claimWithoutLock(database: Database, userId: string) {
  return database.transaction().execute(async (tx) => {
    const account = await tx
      .selectFrom("acc.user_account")
      .select("deleted_at")
      .where("id", "=", userId)
      .executeTakeFirst();
    if (account !== undefined) return account.deleted_at === null ? "active" : "tombstoned";
    await tx
      .insertInto("acc.signin_fence")
      .values({ user_id: userId })
      .onConflict((conflict) => conflict.column("user_id").doNothing())
      .execute();
    return "fenced";
  });
}

/** Negative control 2 (AC-19): the account is read in the lock statement itself. */
function claimReadingInLockStatement(database: Database, userId: string) {
  return database.transaction().execute(async (tx) => {
    const { rows } = await sql<{ accounts: string }>`
      select pg_catalog.pg_advisory_xact_lock(${signInLockKey(userId)}::bigint) as locked,
        (select count(*) from acc.user_account where id = ${userId}::uuid) as accounts
    `.execute(tx);
    if (Number(rows[0]?.accounts ?? 0) > 0) return "active";
    await tx
      .insertInto("acc.signin_fence")
      .values({ user_id: userId })
      .onConflict((conflict) => conflict.column("user_id").doNothing())
      .execute();
    return "fenced";
  });
}

// ---------------------------------------------------------------------------------------------

describe("sign-in fence: table and claim (P12-12 AC-2, AC-3, AC-5, AC-6)", () => {
  it("fence: migration shape, only user_id and fenced_at, RLS on, no FK, app role select and insert only", async () => {
    const { rows: columns } = await observer.query(
      `select column_name, data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'acc' and table_name = 'signin_fence'
        order by ordinal_position`,
    );
    expect(columns).toEqual([
      { column_name: "user_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      {
        column_name: "fenced_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
    ]);
    const { rows: table } = await observer.query(
      `select c.relrowsecurity, c.relforcerowsecurity, c.relkind
         from pg_catalog.pg_class c where c.oid = 'acc.signin_fence'::regclass`,
    );
    expect(table).toEqual([{ relrowsecurity: true, relforcerowsecurity: false, relkind: "r" }]);
    // Only the primary key on user_id: no foreign key either way, no other constraint or index.
    const { rows: constraints } = await observer.query(
      `select contype, pg_catalog.pg_get_constraintdef(oid) as definition
         from pg_catalog.pg_constraint where conrelid = 'acc.signin_fence'::regclass`,
    );
    expect(constraints).toEqual([{ contype: "p", definition: "PRIMARY KEY (user_id)" }]);
    const { rows: referencing } = await observer.query(
      `select count(*)::int as n from pg_catalog.pg_constraint
        where confrelid = 'acc.signin_fence'::regclass`,
    );
    expect(referencing).toEqual([{ n: 0 }]);
    const { rows: indexes } = await observer.query(
      `select count(*)::int as n from pg_catalog.pg_index where indrelid = 'acc.signin_fence'::regclass`,
    );
    expect(indexes).toEqual([{ n: 1 }]);
    const { rows: extras } = await observer.query(
      `select (select count(*)::int from pg_catalog.pg_trigger
                where tgrelid = 'acc.signin_fence'::regclass) as triggers,
              (select count(*)::int from pg_catalog.pg_policy
                where polrelid = 'acc.signin_fence'::regclass) as policies`,
    );
    expect(extras).toEqual([{ triggers: 0, policies: 0 }]);
    // The app role: select and insert, nothing else.
    const { rows: privileges } = await observer.query(
      `select p.privilege,
              pg_catalog.has_table_privilege('recalino_app', 'acc.signin_fence', p.privilege) as granted
         from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'])
              with ordinality as p(privilege, position)
        order by p.position`,
    );
    expect(privileges).toEqual([
      { privilege: "SELECT", granted: true },
      { privilege: "INSERT", granted: true },
      { privilege: "UPDATE", granted: false },
      { privilege: "DELETE", granted: false },
      { privilege: "TRUNCATE", granted: false },
      { privilege: "REFERENCES", granted: false },
      { privilege: "TRIGGER", granted: false },
    ]);
    // Seen from the app connection itself: an update or a delete is refused before any row.
    const nobody = randomUUID();
    await expect(
      db
        .updateTable("acc.signin_fence")
        .set({ fenced_at: new Date() })
        .where("user_id", "=", nobody)
        .execute(),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      sql`delete from acc.signin_fence where user_id = ${nobody}::uuid`.execute(db),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("fence: no account row commits one fence", async () => {
    const userId = await createAuthUser();
    expect(await claimSignInFence(db, userId)).toBe("fenced");
    const first = await stateOf(userId);
    expect(first.account).toBeUndefined();
    expect(first.fences).toHaveLength(1);
    // A repeated claim keeps the same fence: one row, the same time.
    expect(await claimSignInFence(db, userId)).toBe("fenced");
    const second = await stateOf(userId);
    expect(second.fences).toEqual(first.fences);
    expect(second.account).toBeUndefined();
  });

  it("fence: active account under the lock writes nothing", async () => {
    const userId = await newAccount();
    const before = await stateOf(userId);
    expect(await claimSignInFence(db, userId)).toBe("active");
    const after = await stateOf(userId);
    expect(after).toEqual(before);
    expect(after.fences).toEqual([]);
    expect(after.account?.deleted_at).toBeNull();
  });

  it("fence: tombstoned account under the lock writes nothing", async () => {
    const userId = await newAccount();
    await db
      .transaction()
      .execute((tx) => tombstoneAccount(tx, { userId, requestId: randomUUID() }));
    const before = await stateOf(userId);
    expect(before.account?.deleted_at).not.toBeNull();
    expect(await claimSignInFence(db, userId)).toBe("tombstoned");
    const after = await stateOf(userId);
    expect(after).toEqual(before);
    expect(after.fences).toEqual([]);
  });

  it("fence: completeSignIn after a fence returns no_account and inserts nothing", async () => {
    const userId = await createAuthUser();
    expect(await claimSignInFence(db, userId)).toBe("fenced");
    const id = await intent();
    expect(await completeSignIn(db, { userId, intentId: id, now: new Date() })).toEqual({
      kind: "no_account",
    });
    expect(await completeSignIn(db, { userId, intentId: null, now: new Date() })).toEqual({
      kind: "no_account",
    });
    const after = await stateOf(userId);
    expect(after.account).toBeUndefined();
    expect(after.profile).toBeUndefined();
    expect(after.consents).toEqual([]);
    expect(after.fences).toHaveLength(1);
    // The declarations were not used either.
    expect(await intentConsumed(id)).toBe(false);
  });

  it("fence: SZ, completeSignIn no_account, nothing changes", async () => {
    // "Account + fence" arises only from a build before the fence; it is made by hand here.
    const userId = await newAccount();
    await db.insertInto("acc.signin_fence").values({ user_id: userId }).execute();
    const before = await stateOf(userId);
    expect(before.account).toBeDefined();
    expect(before.fences).toHaveLength(1);
    const id = await intent();
    expect(await completeSignIn(db, { userId, intentId: id, now: new Date() })).toEqual({
      kind: "no_account",
    });
    expect(await completeSignIn(db, { userId, intentId: null, now: new Date() })).toEqual({
      kind: "no_account",
    });
    expect(await stateOf(userId)).toEqual(before);
    expect(await intentConsumed(id)).toBe(false);
    // The claim sees the account under the lock: active, no write, so the callback deletes nothing.
    expect(await claimSignInFence(db, userId)).toBe("active");
    expect(await stateOf(userId)).toEqual(before);
  });
});

describe("sign-in fence: races on two connections (P12-12 AC-3, AC-10, AC-11, AC-17, AC-19)", () => {
  it("fence: with a barrier on two connections a user never has both a fence and an account", async () => {
    const a = await connection();
    const b = await connection();
    try {
      // Order 1: the creation holds the lock first; the claim waits.
      const first = await createAuthUser();
      const firstIntent = await intent();
      const createHeld = a.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(a.db, {
        userId: first,
        intentId: firstIntent,
        now: new Date(),
      });
      await createHeld.reached;
      const claim = claimSignInFence(b.db, first);
      await seenWaiting(b.pid, "advisory");
      createHeld.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await claim).toBe("active");

      // Order 2: the claim holds the lock first; the creation waits.
      const second = await createAuthUser();
      const secondIntent = await intent();
      const claimHeld = b.hold({ match: isCommit, phase: "before" });
      const fence = claimSignInFence(b.db, second);
      await claimHeld.reached;
      const late = completeSignIn(a.db, {
        userId: second,
        intentId: secondIntent,
        now: new Date(),
      });
      await seenWaiting(a.pid, "advisory");
      claimHeld.release();
      expect(await fence).toBe("fenced");
      expect(await late).toEqual({ kind: "no_account" });

      const one = await stateOf(first);
      expect(one.account).toBeDefined();
      expect(one.fences).toEqual([]);
      const two = await stateOf(second);
      expect(two.account).toBeUndefined();
      expect(two.fences).toHaveLength(1);
      for (const state of [one, two])
        expect(state.account !== undefined && state.fences.length > 0).toBe(false);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("fence: negative control, a variant without the lock reproduces the destructive race", async () => {
    const b = await connection();
    try {
      // B creates the account and holds before its COMMIT; the claim without the lock does not wait.
      const userId = await createAuthUser();
      const id = await intent();
      const held = b.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(b.db, { userId, intentId: id, now: new Date() });
      await held.reached;
      expect(await claimWithoutLock(db, userId)).toBe("fenced");
      held.release();
      expect(await create).toEqual({ kind: "created" });
      const raced = await stateOf(userId);
      expect(raced.account?.deleted_at).toBeNull();
      expect(raced.fences).toHaveLength(1);
      // "fenced" lets the callback delete the Auth user: the real effect removes B's account.
      await removeAuthUser(userId);
      const lost = await stateOf(userId);
      expect(lost.account).toBeUndefined();
      expect(lost.profile).toBeUndefined();
      expect(lost.consents).toEqual([]);
    } finally {
      await b.close();
    }
  });

  it("fence: positive control, the design keeps the real account of B", async () => {
    const a = await connection();
    const b = await connection();
    try {
      // The same timeline as the negative control, with the claim of the design.
      const userId = await createAuthUser();
      const id = await intent();
      const held = b.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(b.db, { userId, intentId: id, now: new Date() });
      await held.reached;
      const claim = track(claimSignInFence(a.db, userId));
      await seenWaiting(a.pid, "advisory");
      expect(claim.state.settled).toBe(false);
      held.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await claim.done).toBe("active");
      // No "fenced", so no deletion: B's real account, profile and acceptances remain.
      const kept = await stateOf(userId);
      expect(kept.account?.deleted_at).toBeNull();
      expect(kept.profile).toBeDefined();
      expect(kept.consents).toHaveLength(2);
      expect(kept.fences).toEqual([]);
      expect(await authUserExists(userId)).toBe(true);
      expect(await intentConsumed(id)).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("T-race: create first, waiting claim active, no fence", async () => {
    const a = await connection();
    const b = await connection();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      const held = a.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(a.db, { userId, intentId: id, now: new Date() });
      await held.reached;
      const claim = track(claimSignInFence(b.db, userId));
      await seenWaiting(b.pid, "advisory");
      expect(claim.state.settled).toBe(false);
      held.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await claim.done).toBe("active");
      const after = await stateOf(userId);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.fences).toEqual([]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("T-race: fence first, waiting completeSignIn no_account, no account", async () => {
    const a = await connection();
    const b = await connection();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      const held = a.hold({ match: isCommit, phase: "before" });
      const claim = claimSignInFence(a.db, userId);
      await held.reached;
      const create = track(completeSignIn(b.db, { userId, intentId: id, now: new Date() }));
      await seenWaiting(b.pid, "advisory");
      expect(create.state.settled).toBe(false);
      held.release();
      expect(await claim).toBe("fenced");
      expect(await create.done).toEqual({ kind: "no_account" });
      const after = await stateOf(userId);
      expect(after.account).toBeUndefined();
      expect(after.profile).toBeUndefined();
      expect(after.fences).toHaveLength(1);
      expect(await intentConsumed(id)).toBe(false);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("T-race: negative control, account read in the lock statement races", async () => {
    const a = await connection();
    const b = await connection();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      const held = a.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(a.db, { userId, intentId: id, now: new Date() });
      await held.reached;
      // The variant waits on the same lock, but its account read shares the lock statement's
      // snapshot, taken before A committed.
      const variant = track(claimReadingInLockStatement(b.db, userId));
      await seenWaiting(b.pid, "advisory");
      held.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await variant.done).toBe("fenced");
      const raced = await stateOf(userId);
      expect(raced.account?.deleted_at).toBeNull();
      expect(raced.fences).toHaveLength(1);
      // The callback would now delete the Auth user and, with it, the account just created.
      await removeAuthUser(userId);
      expect((await stateOf(userId)).account).toBeUndefined();
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("T-race: the waiting side is seen waiting on the lock in both directions", async () => {
    const a = await connection();
    const b = await connection();
    try {
      // Direction 1: A creates and stands before COMMIT; B's claim is not granted the lock.
      const first = await createAuthUser();
      const heldCreate = a.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(a.db, {
        userId: first,
        intentId: await intent(),
        now: new Date(),
      });
      await heldCreate.reached;
      expect(await signInLocksHeld(a.pid, first)).toBe(1);
      const claim = track(claimSignInFence(b.db, first));
      const waitingClaim = await seenWaiting(b.pid, "advisory");
      expect(waitingClaim).toMatchObject({ waiting: true, wait_event_type: "Lock" });
      expect(waitingClaim.wait_event).toBe("advisory");
      expect(await signInLocksHeld(b.pid, first)).toBe(0);
      expect(claim.state.settled).toBe(false);
      heldCreate.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await claim.done).toBe("active");

      // Direction 2: A claims and stands before COMMIT; B's creation is not granted the lock.
      const second = await createAuthUser();
      const heldClaim = a.hold({ match: isCommit, phase: "before" });
      const fence = claimSignInFence(a.db, second);
      await heldClaim.reached;
      expect(await signInLocksHeld(a.pid, second)).toBe(1);
      const late = track(
        completeSignIn(b.db, { userId: second, intentId: await intent(), now: new Date() }),
      );
      const waitingCreate = await seenWaiting(b.pid, "advisory");
      expect(waitingCreate).toMatchObject({ waiting: true, wait_event_type: "Lock" });
      expect(waitingCreate.wait_event).toBe("advisory");
      expect(await signInLocksHeld(b.pid, second)).toBe(0);
      expect(late.state.settled).toBe(false);
      heldClaim.release();
      expect(await fence).toBe("fenced");
      expect(await late.done).toEqual({ kind: "no_account" });
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("T-race: the lock is gone right after COMMIT and after ROLLBACK, before any further statement", async () => {
    const a = await connection();
    try {
      const runs: { name: string; run: (userId: string) => Promise<unknown> }[] = [
        { name: "claim", run: (userId) => claimSignInFence(a.db, userId) },
        {
          name: "completeSignIn",
          run: async (userId) =>
            completeSignIn(a.db, { userId, intentId: await intent(), now: new Date() }),
        },
      ];
      for (const { name, run } of runs) {
        // COMMIT: held before it is sent, the lock is there; held after it ran, it is gone.
        const committing = await createAuthUser();
        const beforeCommit = a.hold({ match: isCommit, phase: "before" });
        const afterCommit = a.hold({ match: isCommit, phase: "after" });
        const committed = track(run(committing));
        await beforeCommit.reached;
        expect(await signInLocksHeld(a.pid, committing), name).toBe(1);
        const sentBefore = a.statements.length;
        beforeCommit.release();
        await afterCommit.reached;
        expect(a.statements.length, name).toBe(sentBefore);
        expect(a.statements.at(-1)?.sql, name).toBe("commit");
        expect(await advisoryLocksHeld(a.pid), name).toBe(0);
        expect(committed.state.settled, name).toBe(false);
        afterCommit.release();
        await committed.done;

        // ROLLBACK: the read after the lock fails, so the transaction rolls back.
        const rolling = await createAuthUser();
        const failRead = a.hold({
          match: (text) => readsFence(text) || readsAccount(text),
          phase: "before",
        });
        const beforeRollback = a.hold({ match: isRollback, phase: "before" });
        const afterRollback = a.hold({ match: isRollback, phase: "after" });
        const rolled = track(run(rolling));
        await failRead.reached;
        failRead.release("fail");
        await beforeRollback.reached;
        expect(await signInLocksHeld(a.pid, rolling), name).toBe(1);
        const sentBeforeRollback = a.statements.length;
        beforeRollback.release();
        await afterRollback.reached;
        expect(a.statements.length, name).toBe(sentBeforeRollback);
        expect(a.statements.at(-1)?.sql, name).toBe("rollback");
        expect(await advisoryLocksHeld(a.pid), name).toBe(0);
        expect(rolled.state.settled, name).toBe(false);
        afterRollback.release();
        await expect(rolled.done, name).rejects.toThrow(/Synthetic failure/);
        const state = await stateOf(rolling);
        expect(state.account, name).toBeUndefined();
        expect(state.fences, name).toEqual([]);
      }
      expect(a.statements.some((statement) => SESSION_LOCK.test(statement.sql))).toBe(false);
    } finally {
      await a.close();
    }
  });

  it("T-race: recorded statements, the lock statement is separate and both reads follow it", async () => {
    const a = await connection();
    const b = await connection();
    try {
      // Both directions of the race, recorded on both connections.
      const first = await createAuthUser();
      const heldCreate = a.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(a.db, {
        userId: first,
        intentId: await intent(),
        now: new Date(),
      });
      await heldCreate.reached;
      const claim = claimSignInFence(b.db, first);
      await seenWaiting(b.pid, "advisory");
      heldCreate.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await claim).toBe("active");

      const second = await createAuthUser();
      const heldClaim = b.hold({ match: isCommit, phase: "before" });
      const fence = claimSignInFence(b.db, second);
      await heldClaim.reached;
      const late = completeSignIn(a.db, {
        userId: second,
        intentId: await intent(),
        now: new Date(),
      });
      await seenWaiting(a.pid, "advisory");
      heldClaim.release();
      expect(await fence).toBe("fenced");
      expect(await late).toEqual({ kind: "no_account" });

      const recorded = [...transactions(a.statements), ...transactions(b.statements)];
      expect(recorded).toHaveLength(4);
      for (const tx of recorded) {
        const texts = tx.map((statement) => statement.sql);
        expect(texts[0]).toBe("begin");
        // The lock statement is the first after begin, alone, and reads no table.
        const lock = texts[1] ?? "";
        expect(isLock(lock)).toBe(true);
        expect(lock).not.toMatch(/\bfrom\b|\bjoin\b|\bwith\b|"acc"|\bacc\./i);
        expect(lock).not.toContain(";");
        expect(texts.filter(isLock)).toHaveLength(1);
        expect(tx[1]?.rows).toHaveLength(1);
        expect(tx[1]?.rows?.[0]?.isolation).toBe("read committed");
        // Every read of the account or the fence is a separate statement after it.
        const reads = texts
          .map((text, index) => ({ text, index }))
          .filter(({ text }) => readsFence(text) || readsAccount(text));
        expect(reads.length).toBeGreaterThan(0);
        for (const { text, index } of reads) {
          expect(index).toBeGreaterThan(1);
          expect(isLock(text)).toBe(false);
        }
        expect(["commit", "rollback"]).toContain(texts.at(-1));
      }
      // completeSignIn reads the fence before the intent and before the account.
      for (const tx of transactions(a.statements)) {
        const texts = tx.map((statement) => statement.sql);
        const fenceRead = texts.findIndex(readsFence);
        expect(fenceRead).toBe(2);
        const accountRead = texts.findIndex(readsAccount);
        if (accountRead !== -1) expect(accountRead).toBeGreaterThan(fenceRead);
        const intentRead = texts.findIndex(readsIntent);
        if (intentRead !== -1) expect(intentRead).toBeGreaterThan(fenceRead);
      }
      // No session lock and no manual unlock anywhere.
      for (const statement of [...a.statements, ...b.statements])
        expect(statement.sql).not.toMatch(SESSION_LOCK);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("fence: a creation that has read the fence table holds the runbook lock until it ends, and the runbook insert then sees its account", async () => {
    const a = await connection();
    const runbook = new pg.Client({ connectionString: LOCAL_ADMIN_DATABASE_URL });
    runbook.on("error", () => {});
    await runbook.connect();
    try {
      const { rows } = await runbook.query<{ pid: number }>("select pg_backend_pid() as pid");
      const runbookPid = Number(rows[0]?.pid);
      const userId = await createAuthUser();
      // A has read acc.signin_fence and stands before its next statement (the intent).
      const held = a.hold({ match: readsIntent, phase: "before" });
      const create = completeSignIn(a.db, { userId, intentId: await intent(), now: new Date() });
      await held.reached;
      const current = transactions(a.statements).at(-1) ?? [];
      expect(current.some((statement) => readsFence(statement.sql))).toBe(true);

      // The runbook step: its table lock waits for A's transaction to end.
      await runbook.query("begin");
      const locked = track(runbook.query("lock table acc.signin_fence in access exclusive mode"));
      await seenWaiting(runbookPid, "relation");
      expect(locked.state.settled).toBe(false);
      held.release();
      expect(await create).toEqual({ kind: "created" });
      await locked.done;
      const insert = await runbook.query(
        `insert into acc.signin_fence (user_id)
         select $1::uuid
          where not exists (select 1 from acc.user_account a where a.id = $1::uuid)
         on conflict (user_id) do nothing`,
        [userId],
      );
      expect(insert.rowCount).toBe(0);
      await runbook.query("commit");
      const after = await stateOf(userId);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.fences).toEqual([]);
    } finally {
      await runbook.query("rollback").catch(() => {});
      await runbook.end();
      await a.close();
    }
  });

  it("fence: a creation that reaches the fence table under the runbook lock waits and then returns no_account", async () => {
    const b = await connection();
    const runbook = new pg.Client({ connectionString: LOCAL_ADMIN_DATABASE_URL });
    runbook.on("error", () => {});
    await runbook.connect();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      await runbook.query("begin");
      await runbook.query("lock table acc.signin_fence in access exclusive mode");
      const create = track(completeSignIn(b.db, { userId, intentId: id, now: new Date() }));
      // B holds its sign-in lock and waits on the table, at its read of the fence.
      await seenWaiting(b.pid, "relation");
      expect(await signInLocksHeld(b.pid, userId)).toBe(1);
      const waitingOn = b.statements.at(-1)?.sql ?? "";
      expect(readsFence(waitingOn)).toBe(true);
      expect(create.state.settled).toBe(false);
      const insert = await runbook.query(
        `insert into acc.signin_fence (user_id)
         select $1::uuid
          where not exists (select 1 from acc.user_account a where a.id = $1::uuid)
         on conflict (user_id) do nothing`,
        [userId],
      );
      expect(insert.rowCount).toBe(1);
      await runbook.query("commit");
      expect(await create.done).toEqual({ kind: "no_account" });
      const after = await stateOf(userId);
      expect(after.account).toBeUndefined();
      expect(after.fences).toHaveLength(1);
      expect(await intentConsumed(id)).toBe(false);
    } finally {
      await runbook.query("rollback").catch(() => {});
      await runbook.end();
      await b.close();
    }
  });
});

/** Other text forms of the canonical uuid `userId`, each of which PostgreSQL reads as that uuid. */
function otherForms(userId: string) {
  const hex = userId.replaceAll("-", "");
  return {
    upper: userId.toUpperCase(),
    noHyphens: hex,
    braced: `{${userId}}`,
    bracedUpperNoHyphens: `{${hex.toUpperCase()}}`,
    hyphenEveryFour: (hex.match(/.{4}/g) ?? []).join("-"),
  };
}

/** Texts PostgreSQL does not read as a uuid. */
function notUuids(userId: string) {
  const hex = userId.replaceAll("-", "");
  return [
    "",
    "not-a-uuid",
    ` ${userId}`,
    `${userId} `,
    `{${userId}`,
    `${userId}}`,
    `${hex.slice(0, 3)}-${hex.slice(3)}`,
    `${hex.slice(0, 4)}--${hex.slice(4)}`,
    `${hex}-`,
    hex.slice(1),
    `${hex}0`,
    `g${hex.slice(1)}`,
  ];
}

describe("sign-in lock key: one uuid, one key (P12-12 AC-3, AC-5, AC-19)", () => {
  it("fence: every text form PostgreSQL reads as one uuid gives one lock key", async () => {
    const userId = randomUUID();
    const key = signInLockKey(userId);
    for (const [name, form] of Object.entries(otherForms(userId))) {
      const { rows } = await observer.query<{ same: boolean }>(
        "select $1::uuid = $2::uuid as same",
        [userId, form],
      );
      expect(rows[0]?.same, name).toBe(true);
      expect(canonicalUserId(form), name).toBe(userId);
      expect(signInLockKey(form), name).toBe(key);
    }
    expect(signInLockKey(randomUUID())).not.toBe(key);
  });

  it("fence: two text forms of one uuid wait on one lock in both directions, and a user never has both a fence and an account", async () => {
    const a = await connection();
    const b = await connection();
    try {
      // Direction 1: A creates with the usual form and stands before COMMIT; B claims with another.
      const first = await createAuthUser();
      const heldCreate = a.hold({ match: isCommit, phase: "before" });
      const create = completeSignIn(a.db, {
        userId: first,
        intentId: await intent(),
        now: new Date(),
      });
      await heldCreate.reached;
      expect(await signInLocksHeld(a.pid, first)).toBe(1);
      const claim = track(claimSignInFence(b.db, otherForms(first).bracedUpperNoHyphens));
      const waitingClaim = await seenWaiting(b.pid, "advisory");
      expect(waitingClaim.wait_event).toBe("advisory");
      expect(claim.state.settled).toBe(false);
      heldCreate.release();
      expect(await create).toEqual({ kind: "created" });
      expect(await claim.done).toBe("active");
      const one = await stateOf(first);
      expect(one.account?.deleted_at).toBeNull();
      expect(one.fences).toEqual([]);

      // Direction 2: A claims with another form and stands before COMMIT; B creates, usual form.
      const second = await createAuthUser();
      const id = await intent();
      const heldClaim = a.hold({ match: isCommit, phase: "before" });
      const fence = claimSignInFence(a.db, otherForms(second).hyphenEveryFour);
      await heldClaim.reached;
      expect(await signInLocksHeld(a.pid, second)).toBe(1);
      const late = track(completeSignIn(b.db, { userId: second, intentId: id, now: new Date() }));
      const waitingCreate = await seenWaiting(b.pid, "advisory");
      expect(waitingCreate.wait_event).toBe("advisory");
      expect(late.state.settled).toBe(false);
      heldClaim.release();
      expect(await fence).toBe("fenced");
      expect(await late.done).toEqual({ kind: "no_account" });
      const two = await stateOf(second);
      expect(two.account).toBeUndefined();
      expect(two.fences).toHaveLength(1);
      expect(await intentConsumed(id)).toBe(false);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("fence: a user id PostgreSQL does not read as a uuid is refused before any statement", async () => {
    const h = await connection();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      for (const form of notUuids(userId)) {
        // PostgreSQL refuses the same text, so the refusal adds no case the database would accept.
        await expect(observer.query("select $1::uuid", [form]), form).rejects.toThrow(/uuid/);
        expect(() => canonicalUserId(form), form).toThrow(SignInUserIdError);
        await expect(claimSignInFence(h.db, form), form).rejects.toBeInstanceOf(SignInUserIdError);
        await expect(
          completeSignIn(h.db, { userId: form, intentId: id, now: new Date() }),
          form,
        ).rejects.toBeInstanceOf(SignInUserIdError);
      }
      expect(h.statements).toEqual([]);
      const after = await stateOf(userId);
      expect(after.account).toBeUndefined();
      expect(after.fences).toEqual([]);
      expect(await intentConsumed(id)).toBe(false);
    } finally {
      await h.close();
    }
  });
});

/**
 * T-iso (1): a connection whose default isolation is `level` (set by the test only). The level is
 * not set explicitly by the code, so the effective level is that default, read back from the lock
 * statement's own answer; both functions refuse it with no read and no write.
 */
async function refusedAtDefaultIsolation(level: "repeatable read" | "serializable") {
  const h = await connection(level);
  try {
    const fenced = await createAuthUser();
    await expect(claimSignInFence(h.db, fenced)).rejects.toBeInstanceOf(SignInIsolationError);
    const created = await createAuthUser();
    const id = await intent();
    await expect(
      completeSignIn(h.db, { userId: created, intentId: id, now: new Date() }),
    ).rejects.toBeInstanceOf(SignInIsolationError);

    const recorded = transactions(h.statements);
    expect(recorded).toHaveLength(2);
    for (const tx of recorded) {
      expect(tx.map((statement) => statement.sql)).toEqual([
        "begin",
        expect.stringContaining("pg_advisory_xact_lock"),
        "rollback",
      ]);
      expect(tx[1]?.rows?.[0]?.isolation).toBe(level);
      expect(tx[1]?.actualRows).toBeUndefined();
    }
    expect((await stateOf(fenced)).fences).toEqual([]);
    const after = await stateOf(created);
    expect(after.account).toBeUndefined();
    expect(after.fences).toEqual([]);
    expect(await intentConsumed(id)).toBe(false);
  } finally {
    await h.close();
  }
}

describe("sign-in transaction contract (P12-12 AC-20, AC-22, AC-23)", () => {
  it("T-iso: repeatable read default, effective level recorded, a refusal sends no read and writes nothing", async () => {
    await refusedAtDefaultIsolation("repeatable read");
  });

  it("T-iso: serializable default, effective level recorded, a refusal sends no read and writes nothing", async () => {
    await refusedAtDefaultIsolation("serializable");
  });

  it("T-iso: a lock statement that reports repeatable read or serializable makes both throw with no further statement", async () => {
    for (const level of ["repeatable read", "serializable"]) {
      const h = await connection();
      try {
        h.rewrite(isLock, (rows) => rows.map((row) => ({ ...row, isolation: level })));
        const fenced = await createAuthUser();
        await expect(claimSignInFence(h.db, fenced)).rejects.toBeInstanceOf(SignInIsolationError);
        const created = await createAuthUser();
        const id = await intent();
        await expect(
          completeSignIn(h.db, { userId: created, intentId: id, now: new Date() }),
        ).rejects.toBeInstanceOf(SignInIsolationError);
        const recorded = transactions(h.statements);
        expect(recorded).toHaveLength(2);
        for (const tx of recorded) {
          expect(tx.map((statement) => statement.sql)).toEqual([
            "begin",
            expect.stringContaining("pg_advisory_xact_lock"),
            "rollback",
          ]);
          expect(tx[1]?.rows?.[0]?.isolation).toBe(level);
          expect(tx[1]?.actualRows?.[0]?.isolation).toBe("read committed");
        }
        expect((await stateOf(fenced)).fences).toEqual([]);
        expect((await stateOf(created)).account).toBeUndefined();
        expect(await intentConsumed(id)).toBe(false);
      } finally {
        await h.close();
      }
    }
  });

  it("T-nested: transaction handle, both throw with no recorded statement before the throw, nothing after outer commit", async () => {
    const h = await connection();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      await h.db.transaction().execute(async (tx) => {
        const sent = h.statements.length;
        expect(h.statements.at(-1)?.sql).toBe("begin");
        await expect(claimSignInFence(tx, userId)).rejects.toThrow(/root database handle/);
        expect(h.statements.length).toBe(sent);
        await expect(completeSignIn(tx, { userId, intentId: id, now: new Date() })).rejects.toThrow(
          /root database handle/,
        );
        expect(h.statements.length).toBe(sent);
      });
      expect(h.statements.map((statement) => statement.sql)).toEqual(["begin", "commit"]);
      const after = await stateOf(userId);
      expect(after.fences).toEqual([]);
      expect(after.account).toBeUndefined();
      expect(await intentConsumed(id)).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("T-commit: fenced stays pending while the COMMIT answer is held, then a second connection sees the fence", async () => {
    const h = await connection();
    try {
      const userId = await createAuthUser();
      const held = h.hold({ match: isCommit, phase: "after" });
      const claim = track(claimSignInFence(h.db, userId));
      await held.reached;
      // The COMMIT ran; its answer is held, so the promise has no value yet.
      expect(await stateOf(userId)).toMatchObject({ account: undefined });
      expect(claim.state.settled).toBe(false);
      held.release();
      expect(await claim.done).toBe("fenced");
      const after = await stateOf(userId);
      expect(after.fences).toHaveLength(1);
      expect(after.account).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("T-commit: created stays pending while the COMMIT answer is held, then a second connection sees the account", async () => {
    const h = await connection();
    try {
      const userId = await createAuthUser();
      const id = await intent();
      const held = h.hold({ match: isCommit, phase: "after" });
      const create = track(completeSignIn(h.db, { userId, intentId: id, now: new Date() }));
      await held.reached;
      expect(await stateOf(userId)).toMatchObject({ fences: [] });
      expect(create.state.settled).toBe(false);
      held.release();
      expect(await create.done).toEqual({ kind: "created" });
      const after = await stateOf(userId);
      expect(after.account?.deleted_at).toBeNull();
      expect(after.profile).toBeDefined();
      expect(after.fences).toEqual([]);
      expect(await intentConsumed(id)).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("T-commit: a failed COMMIT rejects fenced and created and writes nothing", async () => {
    const runs: {
      name: string;
      run: (h: Harness, userId: string, id: string) => Promise<unknown>;
    }[] = [
      { name: "claim", run: (h, userId) => claimSignInFence(h.db, userId) },
      {
        name: "completeSignIn",
        run: (h, userId, id) => completeSignIn(h.db, { userId, intentId: id, now: new Date() }),
      },
    ];
    for (const { name, run } of runs) {
      const h = await connection();
      try {
        const userId = await createAuthUser();
        const id = await intent();
        const held = h.hold({ match: isCommit, phase: "before" });
        const outcome = track(run(h, userId, id));
        await held.reached;
        expect(await signInLocksHeld(h.pid, userId), name).toBe(1);
        // The connection ends before the COMMIT reaches the database: a real failure to commit.
        const { rows } = await observer.query<{ ended: boolean }>(
          "select pg_catalog.pg_terminate_backend($1, 10000) as ended",
          [h.pid],
        );
        expect(rows[0]?.ended, name).toBe(true);
        held.release();
        await expect(outcome.done, name).rejects.toThrow();
        const after = await stateOf(userId);
        expect(after.fences, name).toEqual([]);
        expect(after.account, name).toBeUndefined();
        expect(after.profile, name).toBeUndefined();
        expect(await intentConsumed(id), name).toBe(false);
        expect(await signInLocksHeld(h.pid, userId), name).toBe(0);
      } finally {
        await h.close();
      }
    }
  });
});
