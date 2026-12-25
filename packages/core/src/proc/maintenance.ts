import { sql } from "kysely";
import { z } from "zod";
import { accountRowOf, lockAccount } from "../acc";
import type { Database, Tx } from "../db";
import {
  AppError,
  assertJobAuthority,
  emptyPayload,
  isTestOnlyJobContext,
  type JobContext,
  type JobState,
  jobStates,
  type LearnerContext,
  latestJobStateForPayload,
  type PeriodicJob,
} from "../plt";
import { closeUnownedHoldAtMaximum, emptyAmounts, openHoldIds, settleAllowance } from "../quota";
import { getSource, readInputContract, temporaryAudioUploadStates } from "../src";
import { failAuxiliaryRun } from "./auxiliary";
import { snapshotSourceSchema } from "./contracts";
import { type AwaitingUploadFailure, failAwaitingUploadRun, ownedRun } from "./runs";
import { reconcileHoldCloseEnabled } from "./settings";
import { isJobLeaseLost } from "./steps/runtime";

const audioSourceIdsSchema = z.array(snapshotSourceSchema.shape.sourceId);

/**
 * Why an awaiting run ran out of time. Only a verifier rejection says the audio itself failed; an
 * upload that never started or never finished keeps the device original valid for a new attempt.
 */
export function expiredUploadCode(
  audioSourceIds: readonly string[],
  receipts: ReadonlyMap<string, string>,
): AwaitingUploadFailure {
  if (audioSourceIds.some((id) => receipts.get(id) === "rejected")) return "audio_upload_rejected";
  if (audioSourceIds.some((id) => receipts.has(id))) return "audio_upload_incomplete";
  return "audio_upload_not_started";
}
/**
 * Runs waiting for an audio upload, each with only the audio source ids of its snapshot. D73: a
 * regeneration's snapshot carries every extracted transcript and page (up to about 700 KB), and this
 * check runs every five minutes, so the snapshot itself never crosses the pooler here.
 */
export async function awaitingUploadRuns(db: Database) {
  return db
    .selectFrom("proc.processing_run")
    .select([
      "id",
      "user_id",
      "reservation_id",
      "created_at",
      // Not an array means a malformed snapshot: null fails validation, as the whole parse did.
      sql<unknown>`case when jsonb_typeof(input_snapshot->'sources') = 'array' then coalesce((
        select jsonb_agg(source->'sourceId' order by ordinal)
        from jsonb_array_elements(input_snapshot->'sources') with ordinality as sources(source, ordinal)
        where source->>'kind' = 'audio'), '[]'::jsonb) end`.as("audio_source_ids"),
    ])
    .where("state", "=", "awaiting_upload")
    .orderBy("created_at")
    .limit(250)
    .execute();
}
/** The recorded SRC contract sets each audio upload's timeout; commercial limits are never guessed. */
export async function expireAwaitingUploads(db: Database, now = new Date()): Promise<number> {
  let expired = 0;
  for (const run of await awaitingUploadRuns(db)) {
    const ctx = { userId: run.user_id, requestId: `expire:${run.id}` };
    let deadline = Number.POSITIVE_INFINITY;
    let missingSource = false;
    const audio = audioSourceIdsSchema.parse(run.audio_source_ids);
    try {
      for (const sourceId of audio) {
        const asset = await getSource(db, ctx, sourceId);
        const contract = await readInputContract(db, asset.contract_version);
        deadline = Math.min(deadline, run.created_at.getTime() + contract.uploadTtlSeconds * 1000);
      }
    } catch (error) {
      if (!(error instanceof AppError && error.code === "not_found")) throw error;
      deadline = 0;
      missingSource = true;
    }
    if (deadline <= now.getTime()) {
      // A deleted source keeps the earlier code: no saved original can be promised for it.
      const code = missingSource
        ? "audio_upload_rejected"
        : expiredUploadCode(audio, await temporaryAudioUploadStates(db, ctx, run.reservation_id));
      const result = await failAwaitingUploadRun(db, ctx, run.id, code, now);
      if (result.state === "needs_input") expired++;
    }
  }
  return expired;
}
/**
 * PRD-02: the fixed code of a run whose job ended without settling it, e.g. when the function
 * was stopped at its time limit on the last attempt and the sweep failed the job (`lease_expired`).
 * The learner sees the generic "could not finish" message with a retry.
 */
export const ENDED_JOB_RUN_ERROR = "processing_interrupted";
/** Run states only their job moves on; `awaiting_upload` has its own expiry above. */
const JOB_OWNED_RUN_STATES = new Set(["queued", "processing"]);
/** No handler runs such a job again. A finished job is purged later, so absence counts too. */
function jobEnded(state: JobState | undefined): boolean {
  return state === undefined || state === "failed" || state === "cancelled";
}
/**
 * How the worker itself ends such a run. A provider request still marked in flight may have been
 * answered and billed, so, like a reclaimed worker (`provider_outcome_unresolved`), the run waits
 * for the operator's review instead of offering a retry; otherwise it fails with the fixed code.
 */
export function endedJobRunOutcome(providerOutcomeUnresolved: boolean) {
  return providerOutcomeUnresolved
    ? ({ state: "needs_input", code: "provider_outcome_unresolved" } as const)
    : ({ state: "failed", code: ENDED_JOB_RUN_ERROR } as const);
}
/** The runs reconciliation closes: job-owned runs whose current job has ended. */
export function runsLeftByEndedJobs(
  runs: readonly { id: string; state: string; jobId: string | null }[],
  states: ReadonlyMap<string, JobState>,
): string[] {
  return runs
    .filter(
      (run) =>
        JOB_OWNED_RUN_STATES.has(run.state) &&
        run.jobId !== null &&
        jobEnded(states.get(run.jobId)),
    )
    .map((run) => run.id);
}
/**
 * Closes one run through the worker's own final-failure path: the whole reservation is released
 * (nothing is charged, FR-QUOTA-006) and the run ends as `endedJobRunOutcome` says. Re-checked
 * under the account and run locks, so a run the worker settled or a continuation re-queued is
 * left alone, and running it again has no further effect (PRD-COST-02).
 */
async function closeEndedJobRun(
  db: Database,
  ctx: LearnerContext,
  runId: string,
  now: Date,
  afterAuxiliaryClose?: AuxiliaryRunClosedHook,
) {
  // C11-4 (P11-02): effects a hook defers until this transaction commits (a byte delete).
  const afterCommit: (() => Promise<void>)[] = [];
  const kind = await db.transaction().execute(async (tx) => {
    await lockAccount(tx, ctx.userId);
    const run = await ownedRun(tx, ctx, runId, true);
    const states = run.job_id ? await jobStates(tx, [run.job_id]) : new Map<string, JobState>();
    if (!runsLeftByEndedJobs([{ id: run.id, state: run.state, jobId: run.job_id }], states).length)
      return null;
    const inFlight = await tx
      .selectFrom("proc.provider_attempt")
      .select("id")
      .where("run_id", "=", run.id)
      .where("state", "in", ["started", "uncertain"])
      .executeTakeFirst();
    const outcome = endedJobRunOutcome(inFlight !== undefined);
    if (run.kind === "auxiliary") {
      const closed = { code: outcome.code, uncertain: outcome.state === "needs_input" };
      await failAuxiliaryRun(tx, ctx, run.id, closed, now);
      // C8-4: the owning module ends its own record of this run (a speech asset) in the same
      // transaction, so a failing hook leaves the run open for the next reconciliation.
      await afterAuxiliaryClose?.(tx, ctx, run.id, closed, now, (effect) => {
        afterCommit.push(effect);
      });
      return run.kind;
    }
    await settleAllowance(tx, ctx, run.reservation_id, emptyAmounts(), now);
    await tx
      .updateTable("proc.processing_run")
      .set({
        state: outcome.state,
        last_error: outcome.code,
        finished_at: now,
        updated_at: now,
      })
      .where("id", "=", run.id)
      .execute();
    return run.kind;
  });
  for (const effect of afterCommit) await effect();
  return kind;
}
export type RunClosedHook = (
  db: Database,
  ctx: LearnerContext,
  runId: string,
  now: Date,
) => Promise<void>;
/**
 * C8-4: called when reconciliation fails an auxiliary run, after `failAuxiliaryRun` and inside its
 * transaction, with the code and certainty the run was closed with. The module that scheduled the
 * run (MEDIA for `media.tts`) injects it to end its own record of that run; PROC never imports
 * that module. A hook ignores runs it does not own.
 */
export type AuxiliaryRunClosedHook = (
  tx: Tx,
  ctx: LearnerContext,
  runId: string,
  outcome: { code: string; uncertain: boolean },
  now: Date,
  /** C11-4 (P11-02): runs `effect` once the transaction committed, e.g. a byte delete. */
  afterCommit?: (effect: () => Promise<void>) => void,
) => Promise<void>;
/**
 * PRD-02: closes runs whose job ended without the worker settling them, so the reservation is
 * released, the learner is told, and the same session can be processed again (or, with a provider
 * request in flight, reviewed by the operator first). Stuck runs are never updated, so they sort
 * first. One failing run does not hold back the others; the first failure is rethrown at the end,
 * so the job is logged as failed and retried next period.
 */
export async function reconcileEndedJobRuns(
  db: Database,
  now = new Date(),
  options: {
    afterClose?: RunClosedHook;
    afterAuxiliaryClose?: AuxiliaryRunClosedHook;
    userId?: string;
    limit?: number;
  } = {},
): Promise<number> {
  const runs = await db
    .selectFrom("proc.processing_run")
    .select(["id", "user_id", "state", "job_id as jobId"])
    .where("state", "in", [...JOB_OWNED_RUN_STATES])
    .where("job_id", "is not", null)
    .$if(!!options.userId, (query) => query.where("user_id", "=", options.userId as string))
    .orderBy("updated_at")
    .limit(Math.min(250, options.limit ?? 250))
    .execute();
  const states = await jobStates(
    db,
    runs.flatMap((run) => (run.jobId ? [run.jobId] : [])),
  );
  const owners = new Map(runs.map((run) => [run.id, run.user_id]));
  let closed = 0;
  let failure: unknown;
  for (const runId of runsLeftByEndedJobs(runs, states)) {
    const ctx = { userId: owners.get(runId) as string, requestId: `reconcile:${runId}` };
    try {
      const kind = await closeEndedJobRun(db, ctx, runId, now, options.afterAuxiliaryClose);
      if (!kind) continue;
      closed++;
      // Like the worker's completion hook; the minute notification sweep repairs a failure here.
      if (kind === "class") await options.afterClose?.(db, ctx, runId, now);
    } catch (error) {
      // A deleted account or run is cleaned up by its own deletion path.
      if (error instanceof AppError && error.code === "not_found") continue;
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return closed;
}
/**
 * P12-10 (AC-10): the job kind that owns a run, read from the run's own row (never from a job row,
 * which a purge removes): a class run is `proc.process`; an auxiliary run is known by its operation
 * key and its request together, and exactly one kind must match. Eval's lesson review
 * (`request.kind = lesson_review`) is out by name (AC-15); any other or malformed auxiliary run is
 * not guessed and is left out (null).
 */
export type OwnerJobKind =
  | "proc.process"
  | "proc.capture_transcription"
  | "proc.voice_analysis"
  | "media.tts";
export function runOwnerJobKind(run: {
  kind: string;
  operationKey: string;
  /** The auxiliary run's `input_snapshot.request`; unused for a class run. */
  request: unknown;
}): OwnerJobKind | null {
  if (run.kind === "class") return "proc.process";
  if (run.kind !== "auxiliary") return null;
  const request = run.request;
  if (typeof request !== "object" || request === null || Array.isArray(request)) return null;
  const fields = request as Record<string, unknown>;
  if (fields.kind === "lesson_review") return null;
  const key = run.operationKey;
  const matches: OwnerJobKind[] = [];
  if (key.startsWith("capture_transcription:") && fields.kind === "capture_transcription")
    matches.push("proc.capture_transcription");
  if (key.startsWith("voice:") && !("kind" in fields) && Array.isArray(fields.sources))
    matches.push("proc.voice_analysis");
  if (key.startsWith("media-tts:") && !("kind" in fields) && typeof fields.text === "string")
    matches.push("media.tts");
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * P12-10 (AC-1): the run states whose unresolved attempts may hold a cost no job owns any more.
 * Wider than JOB_OWNED_RUN_STATES only for the hold: no run here is closed or changed (AC-14).
 */
const UNOWNED_HOLD_RUN_STATES = ["queued", "processing", "needs_input", "cancelled"] as const;
const UNRESOLVED_ATTEMPT_STATES = ["started", "uncertain"] as const;
/** A pointer job that no handler runs again; a purged one sets the pointer to null (FK). */
function ownerJobEnded(state: JobState | undefined): boolean {
  return state === "failed" || state === "cancelled";
}

/** One provider attempt whose open hold no job owns any more (P12-10 AC-22). */
export interface UnownedHoldAttempt {
  attemptId: string;
  runId: string;
  userId: string;
  holdId: string;
}
interface AttemptRow {
  attemptId: string;
  holdId: string;
  runId: string;
  userId: string;
  runState: string;
  kind: string;
  operationKey: string;
  jobId: string | null;
  request: unknown;
}
/**
 * Whether no job owns the run any more, read in the caller's transaction or database: its pointer
 * job ended (failed or cancelled), or, with a null pointer, no job of the run's owner kind is left
 * for it at all (AC-9: any row, even failed or succeeded, means no close). Null proves absence of
 * a row only, never why the pointer is null.
 */
async function runUnowned(
  db: Database | Tx,
  run: {
    runId: string;
    kind: string;
    operationKey: string;
    jobId: string | null;
    request: unknown;
  },
): Promise<boolean> {
  const owner = runOwnerJobKind(run);
  if (owner === null) return false;
  if (run.jobId !== null) return ownerJobEnded((await jobStates(db, [run.jobId])).get(run.jobId));
  return (await latestJobStateForPayload(db, owner, { runId: run.runId })) === null;
}
/**
 * P12-10 (AC-22): the one selection of attempts whose hold reconciliation may close: started or
 * uncertain, in a queued, processing, needs_input or cancelled run of a known owner kind (AC-10)
 * that no job owns any more, with the hold still open. Read only; it authorises nothing: the
 * close checks every condition again under its locks (closeUnownedHold). The count of holds still
 * open without an owner (part B2) reads this same function. `userId` limits it to one account.
 */
export async function unownedHoldAttempts(
  db: Database | Tx,
  options: { userId?: string; limit?: number } = {},
): Promise<UnownedHoldAttempt[]> {
  const limit = Math.min(250, options.limit ?? 250);
  const found: UnownedHoldAttempt[] = [];
  let after: string | null = null;
  // Most unresolved attempts already have their hold closed; read them in pages by id.
  for (;;) {
    const page: AttemptRow[] = await db
      .selectFrom("proc.provider_attempt as attempt")
      .innerJoin("proc.processing_run as run", "run.id", "attempt.run_id")
      .select([
        "attempt.id as attemptId",
        "attempt.hold_id as holdId",
        "run.id as runId",
        "run.user_id as userId",
        "run.state as runState",
        "run.kind as kind",
        "run.operation_key as operationKey",
        "run.job_id as jobId",
        // Only the request of an auxiliary run; a class snapshot can be large (D73).
        sql<unknown>`case when run.kind = 'auxiliary' then run.input_snapshot->'request' end`.as(
          "request",
        ),
      ])
      .where("attempt.state", "in", [...UNRESOLVED_ATTEMPT_STATES])
      .where("run.state", "in", [...UNOWNED_HOLD_RUN_STATES])
      .$if(!!options.userId, (query) => query.where("run.user_id", "=", options.userId as string))
      .$if(after !== null, (query) => query.where("attempt.id", ">", after as string))
      .orderBy("attempt.id")
      .limit(500)
      .execute();
    const open = await openHoldIds(
      db,
      page.map((row) => row.holdId),
    );
    for (const row of page) {
      if (!open.has(row.holdId) || !(await runUnowned(db, row))) continue;
      found.push({
        attemptId: row.attemptId,
        runId: row.runId,
        userId: row.userId,
        holdId: row.holdId,
      });
      if (found.length >= limit) return found;
    }
    const last = page.at(-1);
    if (!last || page.length < 500) return found;
    after = last.attemptId;
  }
}

/** The job a reconciliation close runs under: its claim and clock (ADR-0004 rule 4). */
export type HoldCloseJob = Pick<JobContext, "db" | "now" | "lease">;
/** The switch is read from this environment (AC-11); the default is process.env. */
export interface HoldCloseOptions {
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * P12-10 (AC-1, AC-2, AC-5, AC-7, AC-9, AC-14): closes one selected attempt's open hold at the
 * hold's maximum, in its own transaction, never with closeEndedJobRun, and only with the
 * reconciliation job's own claim. Off unless the switch is on (AC-11, AC-12). A context without a
 * claim, or with PLT's hand-made test mark, is refused before any write (`JobLeaseLost`): its claim
 * is the authority, never a stale lease of a worker. Under the locks job (this job's row), account,
 * run, attempt, then quota (as the runtime orders them; account, run and attempt are taken without
 * waiting, so the close never waits while it holds this job's row or the account, and a row
 * another transaction holds means not closed this time), it reads again that no job owns the run,
 * that the attempt is still started or uncertain and, in the close, that the hold is still open;
 * the cost row and the hold's close then commit together. The attempt, the run, its last error and
 * any asset stay as they were, and no hook runs. True only when this call closed the hold; an
 * account or run no longer there is left to part C (false).
 */
export async function closeUnownedHold(
  job: HoldCloseJob,
  attempt: UnownedHoldAttempt,
  options: HoldCloseOptions = {},
): Promise<boolean> {
  if (!reconcileHoldCloseEnabled(options.env)) return false;
  const lease = isTestOnlyJobContext(job) ? undefined : job.lease;
  const ctx = { userId: attempt.userId, requestId: `reconcile-hold:${attempt.attemptId}` };
  return job.db.transaction().execute(async (tx) => {
    // Refuses a missing lease or a test-marked context before any query (fail-closed).
    await assertJobAuthority(tx, lease);
    // No wait while this job's row is held: a cancellation can hold the account and wait for a job
    // row that a sweep holds while it waits for this job's row. ACC's own account row is taken with
    // skip locked; a row another transaction holds, or no account row, means not closed this time
    // (false), and the next periodic run selects the attempt again. lockAccount then finds the row
    // already held by this transaction, so it does not wait, and keeps its own active-account check.
    const account = await accountRowOf(tx, sql<string>`${ctx.userId}`)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!account) return false;
    await lockAccount(tx, ctx.userId);
    // No wait for the run either: cancelSessionRuns can hold the run and then wait for this
    // account. A run another transaction holds reads as no run (false), as a missing run does.
    const run = await tx
      .selectFrom("proc.processing_run")
      .select([
        "id as runId",
        "state",
        "kind",
        "operation_key as operationKey",
        "job_id as jobId",
        sql<unknown>`case when kind = 'auxiliary' then input_snapshot->'request' end`.as("request"),
      ])
      .where("id", "=", attempt.runId)
      .where("user_id", "=", ctx.userId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!run || !(UNOWNED_HOLD_RUN_STATES as readonly string[]).includes(run.state)) return false;
    // AC-9: read after the account and run locks, in this transaction.
    if (!(await runUnowned(tx, run))) return false;
    const current = await tx
      .selectFrom("proc.provider_attempt")
      .selectAll()
      .where("id", "=", attempt.attemptId)
      .where("run_id", "=", run.runId)
      // A step holding the attempt holds this account too; skip locked only keeps the close from
      // ever waiting here (not closed this time).
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!current || !(UNRESOLVED_ATTEMPT_STATES as readonly string[]).includes(current.state))
      return false;
    return closeUnownedHoldAtMaximum(
      tx,
      ctx,
      current.hold_id,
      {
        operationKey: current.operation_key,
        provider: current.provider,
        model: current.model,
        priceVersion: current.estimate_price_version,
        runId: run.runId,
        attemptId: current.id,
      },
      job.now(),
    );
  });
}

/**
 * P12-10: the reconciliation's close of open holds no job owns any more (ADR-0004 rule 7), one
 * transaction per attempt, after and apart from the run closes of reconcileEndedJobRuns. Off
 * unless the switch is on. A refused claim stops at once (`JobLeaseLost`); an account or run no
 * longer there is skipped; any other failure is rethrown after the rest, as reconcileEndedJobRuns
 * does. Returns how many holds this run closed.
 */
export async function closeUnownedHolds(
  job: HoldCloseJob,
  options: HoldCloseOptions & { userId?: string; limit?: number } = {},
): Promise<number> {
  if (!reconcileHoldCloseEnabled(options.env)) return 0;
  const candidates = await unownedHoldAttempts(job.db, {
    ...(options.userId ? { userId: options.userId } : {}),
    ...(options.limit ? { limit: options.limit } : {}),
  });
  let closed = 0;
  // Kept whatever its value: a rejection with a falsy value is a failure too.
  let failure: { error: unknown } | undefined;
  for (const attempt of candidates) {
    try {
      if (await closeUnownedHold(job, attempt, options)) closed++;
    } catch (error) {
      if (isJobLeaseLost(error)) throw error;
      if (error instanceof AppError && error.code === "not_found") continue;
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return closed;
}

export function processingPeriodicJobs(
  options: { afterRunClosed?: RunClosedHook; afterAuxiliaryClose?: AuxiliaryRunClosedHook } = {},
): PeriodicJob[] {
  return [
    {
      everySeconds: 300,
      definition: {
        kind: "proc.expire_uploads",
        version: 1,
        payload: emptyPayload,
        async run(_payload, job) {
          await expireAwaitingUploads(job.db, job.now());
        },
      },
    },
    {
      everySeconds: 300,
      definition: {
        kind: "proc.reconcile_ended_jobs",
        version: 1,
        payload: emptyPayload,
        async run(_payload, job) {
          // Every rejection is kept, whatever its value (0, false or "" included), as the base's
          // direct await passed every rejection to the job runner.
          let failure: { error: unknown } | undefined;
          try {
            await reconcileEndedJobRuns(job.db, job.now(), {
              afterClose: options.afterRunClosed,
              afterAuxiliaryClose: options.afterAuxiliaryClose,
            });
          } catch (error) {
            failure = { error };
          }
          // P12-10 (AC-12, AC-14): the one entry of the hold close, in its own transactions, with
          // this job's claim; off unless the switch is on. A failure of either is rethrown, the
          // first one first.
          try {
            await closeUnownedHolds(job);
          } catch (error) {
            failure ??= { error };
          }
          if (failure) throw failure.error;
        },
      },
    },
  ];
}
