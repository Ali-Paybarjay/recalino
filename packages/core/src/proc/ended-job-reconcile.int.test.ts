import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, expect, it } from "vitest";
import { z } from "zod";
import { testDatabaseUrl } from "../../test/local-db";
import { studyFixture } from "../../test/study-fixture";
import { createDatabase } from "../db";
import {
  cancelJob,
  DEFAULT_PLT_SETTINGS,
  enqueueJob,
  learnerNotifications,
  sweepJobs,
} from "../plt";
import {
  amounts,
  beginProviderStep,
  configureCostPolicy,
  grantEntitlement,
  reservationIsOpen,
  reserveAllowance,
} from "../quota";
import { closeUnownedHolds, ENDED_JOB_RUN_ERROR, reconcileEndedJobRuns } from "./maintenance";
import { recordProcessingNotification } from "./notifications";

const db = createDatabase(testDatabaseUrl(), { maxConnections: 2 });
afterAll(() => db.destroy());

/** A synthetic class run holding a real reservation, with its job in the given state. */
async function stuckRun(jobState: "running" | "queued") {
  const x = await studyFixture(db);
  await grantEntitlement(db, {
    userId: x.ctx.userId,
    startsAt: new Date(Date.now() - 1000),
    endsAt: new Date(Date.now() + 3_600_000),
    amounts: amounts({ audio: 100 }),
    operationKey: randomUUID(),
    actorId: "synthetic",
    reason: "Synthetic ended-job reconciliation tests",
  });
  const hold = await db
    .transaction()
    .execute((tx) => reserveAllowance(tx, x.ctx, randomUUID(), amounts({ audio: 4 })));
  const past = new Date(Date.now() - 600_000);
  const job = await db
    .insertInto("plt.job")
    .values({
      kind: "proc.synthetic_ended_job",
      payload: JSON.stringify({ runId: randomUUID(), userId: x.ctx.userId }),
      payload_version: 1,
      state: jobState,
      attempt: DEFAULT_PLT_SETTINGS.jobs.maxAttempts,
      max_attempts: DEFAULT_PLT_SETTINGS.jobs.maxAttempts,
      lease_seconds: DEFAULT_PLT_SETTINGS.jobs.leaseSeconds,
      lease_token: jobState === "running" ? randomUUID() : null,
      // The function was stopped at its limit: its lease ran out on the last attempt.
      lease_until: jobState === "running" ? past : null,
      retry_base_seconds: 30,
      retry_max_seconds: 3600,
      run_at: past,
      created_at: past,
      updated_at: past,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const run = await db
    .insertInto("proc.processing_run")
    .values({
      user_id: x.ctx.userId,
      session_id: x.session.id,
      operation_key: randomUUID(),
      request_hash: "synthetic-ended-job",
      sources_version: 0,
      source_fingerprint: "a".repeat(64),
      input_snapshot: "{}",
      settings: "{}",
      requested_amounts: JSON.stringify(amounts({ audio: 4 })),
      reservation_id: hold.id,
      state: "processing",
      job_id: job.id,
      created_at: past,
      updated_at: past,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { ...x, holdId: hold.id, jobId: job.id, runId: run.id };
}
const ledger = async (reservationId: string) =>
  (
    await db
      .selectFrom("quota.ledger")
      .select(["kind", "amount"])
      .where("reservation_id", "=", reservationId)
      // ids are random; order by time, and put a reserve before a release written in the same instant.
      .orderBy("created_at")
      .orderBy("kind", "desc")
      .execute()
  ).map((row) => ({ kind: row.kind, amount: Number(row.amount) }));

// PRD-02, PRD-COST-02: a job failed by the sweep after its last lease never strands its run.
it("closes a run whose job lease expired on its last attempt, releases its hold and notifies once", async () => {
  const x = await stuckRun("running");
  await sweepJobs(db, new Date());
  const job = await db
    .selectFrom("plt.job")
    .select(["state", "last_error"])
    .where("id", "=", x.jobId)
    .executeTakeFirstOrThrow();
  expect(job).toEqual({ state: "failed", last_error: "lease_expired" });

  const now = new Date();
  const options = { userId: x.ctx.userId, afterClose: recordProcessingNotification };
  expect(await reconcileEndedJobRuns(db, now, options)).toBe(1);
  const run = await db
    .selectFrom("proc.processing_run")
    .select(["state", "last_error", "finished_at"])
    .where("id", "=", x.runId)
    .executeTakeFirstOrThrow();
  expect(run.state).toBe("failed");
  expect(run.last_error).toBe(ENDED_JOB_RUN_ERROR);
  expect(run.finished_at).toBeTruthy();
  expect(await reservationIsOpen(db, x.ctx, x.holdId)).toBe(false);
  // Only a release: nothing is charged for unpublished work.
  expect(await ledger(x.holdId)).toEqual([
    { kind: "reserve", amount: 4 },
    { kind: "release", amount: 4 },
  ]);
  const notifications = (await learnerNotifications(db, x.ctx)).items;
  expect(notifications.map((item) => item.kind)).toEqual(["processing_failed"]);

  // Idempotent: another period changes nothing and releases nothing twice.
  expect(await reconcileEndedJobRuns(db, new Date(), options)).toBe(0);
  expect(await ledger(x.holdId)).toHaveLength(2);
  expect((await learnerNotifications(db, x.ctx)).items).toHaveLength(1);

  // The session no longer has an active run, so createProcessingRun's conflict is gone.
  const active = await db
    .selectFrom("proc.processing_run")
    .select("id")
    .where("session_id", "=", x.session.id)
    .where("state", "in", ["awaiting_upload", "queued", "processing"])
    .execute();
  expect(active).toEqual([]);
});

it("waits for the operator when a provider request was still in flight", async () => {
  const x = await stuckRun("running");
  await db
    .insertInto("proc.provider_attempt")
    .values({
      run_id: x.runId,
      user_id: x.ctx.userId,
      step: "synthetic",
      attempt: 1,
      operation_key: randomUUID(),
      hold_id: randomUUID(),
      provider: "synthetic",
      model: "synthetic/llm",
    })
    .execute();
  await sweepJobs(db, new Date());
  expect(await reconcileEndedJobRuns(db, new Date(), { userId: x.ctx.userId })).toBe(1);
  const run = await db
    .selectFrom("proc.processing_run")
    .select(["state", "last_error"])
    .where("id", "=", x.runId)
    .executeTakeFirstOrThrow();
  expect(run).toEqual({ state: "needs_input", last_error: "provider_outcome_unresolved" });
  expect(await reservationIsOpen(db, x.ctx, x.holdId)).toBe(false);
});

// P12-10 (AC-18): with the switch on, the reconciliation's own claimed job closes the cost hold of
// the attempt still in flight, apart from and after the run close above: one cost row at the hold's
// maximum, the attempt still started, the run still waiting for the operator. The switch is the
// injected environment parameter; process.env is not written.
it("closes the cost hold of a provider request in flight with the switch on", async () => {
  const x = await stuckRun("running");
  await configureCostPolicy(
    db,
    {
      version: "synthetic-ended-job",
      currency: "USD",
      killSwitch: false,
      limits: {
        session: 100000000,
        userMonth: 100000000,
        systemDay: 100000000,
        systemMonth: 100000000,
      },
    },
    { actorId: "synthetic", reason: "Synthetic ended-job reconciliation tests" },
  );
  const run = await db
    .selectFrom("proc.processing_run")
    .select(["session_id", "reservation_id"])
    .where("id", "=", x.runId)
    .executeTakeFirstOrThrow();
  const operationKey = `${x.runId}:synthetic:1`;
  const costHold = await db.transaction().execute((tx) =>
    beginProviderStep(tx, x.ctx, {
      sessionId: run.session_id,
      reservationId: run.reservation_id,
      operationKey,
      maximumMicros: 500,
      currency: "USD",
    }),
  );
  const attempt = await db
    .insertInto("proc.provider_attempt")
    .values({
      run_id: x.runId,
      user_id: x.ctx.userId,
      step: "synthetic",
      attempt: 1,
      operation_key: operationKey,
      hold_id: costHold.id,
      provider: "synthetic",
      model: "synthetic/llm",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await sweepJobs(db, new Date());
  expect(await reconcileEndedJobRuns(db, new Date(), { userId: x.ctx.userId })).toBe(1);

  const reconcileId = await db.transaction().execute((tx) =>
    enqueueJob(
      tx,
      { kind: "proc.ended_job_reconcile_fixture", version: 1, payload: z.strictObject({}) },
      {
        payload: {},
        now: new Date(),
        runAt: new Date(Date.now() + 86_400_000),
        singletonKey: randomUUID(),
        defaults: DEFAULT_PLT_SETTINGS.jobs,
      },
    ),
  );
  if (!reconcileId) throw new Error("Expected a reconciliation job");
  // Claimed as claimJobs does: a new token, the lease on the database clock, the generation.
  const { rows } = await sql<{ lease_token: string; lease_generation: number; attempt: number }>`
    update plt.job j
    set state = 'running', attempt = j.attempt + 1, lease_token = gen_random_uuid(),
        lease_until = statement_timestamp() + make_interval(secs => j.lease_seconds),
        lease_generation = (select g.generation from plt.job_lease_generation g)
    where j.id = ${reconcileId}
    returning j.lease_token, j.lease_generation, j.attempt`.execute(db);
  const claim = rows[0];
  if (!claim) throw new Error("Expected a claim");
  const job = {
    db,
    now: () => new Date(),
    lease: { id: reconcileId, token: claim.lease_token, generation: claim.lease_generation },
  };
  try {
    const off = { env: {}, userId: x.ctx.userId };
    expect(await closeUnownedHolds(job, off)).toBe(0);
    const on = { env: { RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: "on" }, userId: x.ctx.userId };
    expect(await closeUnownedHolds(job, on)).toBe(1);
    expect(await closeUnownedHolds(job, on)).toBe(0);
  } finally {
    await cancelJob(db, reconcileId, new Date());
  }
  const costs = await db
    .selectFrom("quota.provider_cost")
    .select(["attempt_id", "amount_micros", "estimated_micros"])
    .where("operation_key", "=", operationKey)
    .execute();
  expect(costs).toEqual([{ attempt_id: attempt.id, amount_micros: null, estimated_micros: "500" }]);
  const held = await db
    .selectFrom("quota.cost_hold")
    .select("closed_at")
    .where("id", "=", costHold.id)
    .executeTakeFirstOrThrow();
  expect(held.closed_at).not.toBeNull();
  const after = await db
    .selectFrom("proc.processing_run")
    .select(["state", "last_error"])
    .where("id", "=", x.runId)
    .executeTakeFirstOrThrow();
  expect(after).toEqual({ state: "needs_input", last_error: "provider_outcome_unresolved" });
  const state = await db
    .selectFrom("proc.provider_attempt")
    .select("state")
    .where("id", "=", attempt.id)
    .executeTakeFirstOrThrow();
  expect(state.state).toBe("started");
});

it("leaves a run whose job is still queued to that job", async () => {
  const x = await stuckRun("queued");
  expect(await reconcileEndedJobRuns(db, new Date(), { userId: x.ctx.userId })).toBe(0);
  const run = await db
    .selectFrom("proc.processing_run")
    .select("state")
    .where("id", "=", x.runId)
    .executeTakeFirstOrThrow();
  expect(run.state).toBe("processing");
  expect(await reservationIsOpen(db, x.ctx, x.holdId)).toBe(true);
});
