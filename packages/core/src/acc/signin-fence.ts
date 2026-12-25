import { createHash } from "node:crypto";
import { sql } from "kysely";
import { type Database, type Tx, withTransaction } from "../db";

/**
 * P12-12 (R2-P1209-02): the sign-in fence. The callback removes the Auth user of a sign-in that
 * found no account only after claimSignInFence has committed a fence row for it. Account creation
 * (completeSignIn) takes the same per-user transaction lock and reads the fence before it accepts
 * an account row, so a fenced user never gets an account and an account is never removed with its
 * Auth user. A fence is never lifted: no code path updates or deletes acc.signin_fence.
 *
 * Transaction contract (AC-19 to AC-23):
 *  - the lock is a transaction lock (pg_advisory_xact_lock) taken inside the transaction, held to
 *    its end and freed by commit, rollback or a lost connection; no session lock, no manual unlock;
 *  - the lock statement reads no table; every read that decides on the account or the fence is a
 *    separate statement after the lock statement has returned, in the same transaction;
 *  - only READ COMMITTED: the lock statement also returns the effective isolation level, and any
 *    other level throws before any read, so the transaction rolls back and writes nothing;
 *  - every statement and the transaction itself are awaited; a result is the resolved value of
 *    withTransaction, which resolves only after a successful COMMIT;
 *  - no outer transaction: both entry points refuse a transaction handle before any statement;
 *  - one uuid, one key: the lock key comes from the canonical text of the user id, and both entry
 *    points refuse, before any statement, a text PostgreSQL does not read as a uuid.
 */

/** The outcome of a fence claim; "fenced" only after its COMMIT succeeded. */
export type SignInFenceClaim =
  /** An account row that is not tombstoned exists: nothing was written. */
  | "active"
  /** A tombstoned account row exists: nothing was written. */
  | "tombstoned"
  /** No account row under the lock: the fence is committed (new, or already there). */
  | "fenced";

/** Domain of the sign-in lock key, so it never shares a key with another advisory lock. */
const LOCK_DOMAIN = "recalino.acc.signin_fence.v1:";

/**
 * Every text form PostgreSQL's uuid input reads (string_to_uuid): 32 hex digits of either case,
 * an optional hyphen after any group of four digits but the last, the whole optionally in braces.
 */
const PG_UUID_TEXT = /^(\{?)((?:[0-9a-fA-F]{4}-?){7}[0-9a-fA-F]{4})(\}?)$/;

/** Thrown when a sign-in user id is not a text PostgreSQL reads as a uuid. */
export class SignInUserIdError extends Error {
  constructor() {
    super("Sign-in needs a user id that PostgreSQL reads as a uuid");
    this.name = "SignInUserIdError";
  }
}

/**
 * The canonical text of a user id (lower case, 8-4-4-4-12), so that every text form of one uuid
 * names one user and one lock key: both tables key the user by a uuid column, which reads all of
 * these forms as the same value. A text PostgreSQL does not read as a uuid throws.
 */
export function canonicalUserId(userId: string): string {
  const match = PG_UUID_TEXT.exec(userId);
  if (match === null) throw new SignInUserIdError();
  const [, open = "", digits = "", close = ""] = match;
  if (open.length !== close.length) throw new SignInUserIdError();
  const hex = digits.replaceAll("-", "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * A fixed 64-bit lock key of one user: every text form of the same uuid gives the same key, as
 * the key is taken from its canonical text (canonicalUserId).
 */
export function signInLockKey(userId: string): string {
  const digest = createHash("sha256")
    .update(`${LOCK_DOMAIN}${canonicalUserId(userId)}`)
    .digest();
  return digest.readBigInt64BE(0).toString();
}

/** Thrown when a sign-in transaction does not run at READ COMMITTED (AC-20). */
export class SignInIsolationError extends Error {
  constructor(level: string) {
    super(`Sign-in transactions need read committed isolation, not ${level}`);
    this.name = "SignInIsolationError";
  }
}

/**
 * AC-23: completeSignIn and claimSignInFence open their own top-level transaction. A transaction
 * handle is refused before any statement is sent on it.
 */
export function assertRootHandle(db: Database): void {
  if (db.isTransaction)
    throw new Error("Sign-in must run on the root database handle, not inside a transaction");
}

/**
 * The checks both entry points make before any statement is sent: the root handle (AC-23), and a
 * user id PostgreSQL reads as a uuid, so its lock key is the one every form of that uuid takes.
 */
export function assertSignInEntry(db: Database, userId: string): void {
  assertRootHandle(db);
  canonicalUserId(userId);
}

/**
 * Takes the per-user sign-in lock in `tx`, held until that transaction ends (AC-5, AC-19). One
 * statement that reads no table; it also returns the effective isolation level, and throws unless
 * that level is read committed (AC-20).
 */
export async function lockSignIn(tx: Tx, userId: string): Promise<void> {
  const result = await sql<{ isolation: string }>`
    select pg_catalog.pg_advisory_xact_lock(${signInLockKey(userId)}::bigint) as locked,
      pg_catalog.current_setting('transaction_isolation') as isolation
  `.execute(tx);
  const isolation = result.rows[0]?.isolation ?? "unknown";
  if (isolation !== "read committed") throw new SignInIsolationError(isolation);
}

/** Whether `userId` has a fence; a separate statement, after lockSignIn in the same transaction. */
export async function hasSignInFence(tx: Tx, userId: string): Promise<boolean> {
  const fence = await tx
    .selectFrom("acc.signin_fence")
    .select("user_id")
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return fence !== undefined;
}

/**
 * P12-12 (AC-5): before the callback removes an Auth user that has no account, fence it. In one
 * transaction: the sign-in lock, then the account row. With a row, active or tombstoned, nothing
 * is written. Without one, a fence row is inserted (an existing fence stays) and "fenced" is
 * returned, only once the COMMIT has succeeded. Any throw, the COMMIT's included, is an unknown
 * outcome: the caller must not remove the Auth user.
 */
export async function claimSignInFence(db: Database, userId: string): Promise<SignInFenceClaim> {
  assertSignInEntry(db, userId);
  return await withTransaction(db, async (tx): Promise<SignInFenceClaim> => {
    await lockSignIn(tx, userId);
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
