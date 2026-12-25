// P12-10 (part B1 of P12-01; C11-36 step two, not its close): reconciliation closes, behind a switch
// that is off unless exactly `on`, the open cost hold of a provider attempt no job owns any more, at
// the hold's maximum and currency, dated as the hold, in its own transaction and only under its own
// job's real claim. Every owner and reconciliation job here is enqueued and then really claimed
// (lease token, generation and lease end on the database clock); no hand-made test mark is used. A
// lease is lost by really running out. Seeded data is named
// where a test uses it: a backdated hold date or finished_at (time order only), a legacy `uncertain`
// attempt, a cleared pointer, a hold currency from an earlier setting, and a pointer moved by
// another writer. The switch reaches the runtime's two observation lines through the injected
// environment parameter of reconcileHoldCloseEnabled (the mock below); process.env is never written.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { LOCAL_ADMIN_DATABASE_URL, testDatabaseUrl } from "../../test/local-db";
import { studyFixture } from "../../test/study-fixture";
import { lockAccount } from "../acc";
import { type AiProvider, ProviderError, type ProviderResult, type ProviderSettings } from "../aip";
import { createDatabase, type Tx } from "../db";
import { createSession } from "../org";
import {
  type ClaimedJob,
  cancelJob,
  DEFAULT_PLT_SETTINGS,
  enqueueJob,
  type JobContext,
  type LogValue,
  learnerNotifications,
  purgeFinishedJobs,
  runJobStep,
  sweepJobs,
} from "../plt";
import {
  amounts,
  configureCostPolicy,
  emptyAmounts,
  grantEntitlement,
  providerSessionCostSummary,
  reserveAllowance,
} from "../quota";
import { scheduleAuxiliaryRun } from "./auxiliary";
import {
  closeUnownedHold,
  closeUnownedHolds,
  processingPeriodicJobs,
  reconcileEndedJobRuns,
  unownedHoldAttempts,
} from "./maintenance";
import { cancelRun, cancelSessionRuns } from "./runs";
import {
  holdClosedRecord,
  isJobLeaseLost,
  observeHoldClosedRecord,
  providerStep,
} from "./steps/runtime";

const switchState = vi.hoisted(() => ({ env: {} as Record<string, string | undefined> }));
vi.mock("./settings", async (original) => {
  const actual = await original<typeof import("./settings")>();
  return {
    ...actual,
    // The real function, given the test's environment as its parameter (AC-11).
    reconcileHoldCloseEnabled: (env?: Readonly<Record<string, string | undefined>>) =>
      actual.reconcileHoldCloseEnabled(env ?? switchState.env),
  };
});
const ON = { RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: "on" };
const OFF = {};
beforeEach(() => {
  switchState.env = {};
});
/** The switch as the runtime's observation reads it, for one test. */
function switchOn() {
  switchState.env = { ...ON };
}

const db = createDatabase(testDatabaseUrl(), { maxConnections: 6 });
const jobIds: string[] = [];
afterAll(async () => {
  try {
    // Only this file's jobs: none is left running or due for another file's runner.
    for (const id of jobIds) await cancelJob(db, id, new Date());
  } finally {
    await db.destroy();
  }
});

const DAY = 24 * 3600 * 1000;
const FAR = () => new Date(Date.now() + 30 * DAY);
const STEP = "synthetic:paid";
const MODEL = "synthetic/llm";
const MAXIMUM = 1000;
const ACTUAL = 7;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function settings(): ProviderSettings {
  return {
    version: "synthetic-cost-reconcile",
    llmModel: MODEL,
    visionModel: "synthetic/vision",
    sttModel: "synthetic/stt",
    ttsModel: "synthetic/tts",
    voice: "synthetic",
    promptVersion: "1",
    maxInputCharacters: 120000,
    maxOutputTokens: 6144,
    timeoutMs: 1000,
    maximumMicros: MAXIMUM,
    currency: "USD",
    priceVersion: "fixture",
    charactersPerPage: 3000,
    audioUrlSupported: false,
    sttProviderOptions: {},
    dataContractApproved: true,
  };
}
const provider: AiProvider = {
  name: "synthetic-cost-reconcile",
  mode: "mock",
  settings: settings(),
  async structured(): Promise<never> {
    throw new Error("Driven through providerStep's effect only");
  },
  async transcribe(): Promise<never> {
    throw new Error("Driven through providerStep's effect only");
  },
  async speech(): Promise<never> {
    throw new Error("Driven through providerStep's effect only");
  },
};
const outputSchema = z.strictObject({ ok: z.boolean() });
type Output = z.infer<typeof outputSchema>;

interface LogLine {
  event: string;
  fields: Record<string, LogValue> | undefined;
}
interface Claimed {
  ctx: JobContext;
  logs: LogLine[];
  jobId: string;
}
/**
 * Claims one queued job by id as claimJobs does (ADR-0004 rules 2 and 3): a new token, the lease
 * ending on the database clock and the current generation. By id, so no other file's job is taken.
 */
async function claim(
  jobId: string,
  options: { now?: () => Date; failingEvents?: readonly string[] } = {},
): Promise<Claimed> {
  const { rows } = await sql<{
    id: string;
    kind: string;
    payload: unknown;
    payload_version: number;
    attempt: number;
    lease_token: string;
    lease_seconds: number;
    lease_generation: number;
  }>`
    update plt.job j
    set state = 'running', attempt = j.attempt + 1, lease_token = gen_random_uuid(),
        lease_until = statement_timestamp() + make_interval(secs => j.lease_seconds),
        lease_generation = (select g.generation from plt.job_lease_generation g),
        updated_at = now()
    where j.id = ${jobId} and j.state in ('queued', 'retry_scheduled')
    returning j.id, j.kind, j.payload, j.payload_version, j.attempt, j.lease_token,
      j.lease_seconds, j.lease_generation`.execute(db);
  const row = rows[0];
  if (!row) throw new Error("Expected a queued job to claim");
  const claimed: ClaimedJob = {
    id: row.id,
    kind: row.kind,
    payload: row.payload,
    payloadVersion: row.payload_version,
    attempt: row.attempt,
    token: row.lease_token,
    leaseSeconds: row.lease_seconds,
    generation: row.lease_generation,
  };
  const logs: LogLine[] = [];
  const now = options.now ?? (() => new Date());
  const ctx: JobContext = {
    db,
    now,
    job: { id: row.id, attempt: row.attempt },
    lease: { id: row.id, token: row.lease_token, generation: row.lease_generation },
    log: (_level, event, fields) => {
      if (options.failingEvents?.includes(event)) throw new Error("synthetic logger failure");
      logs.push({ event, fields });
    },
    step: (name, effect) => runJobStep(db, claimed, name, effect, now()),
  };
  return { ctx, logs, jobId: row.id };
}

/** The reconciliation's own job, really claimed; never due for any runner (run_at far ahead). */
async function reconcileJob(options: { leaseSeconds?: number; at?: Date } = {}) {
  const id = await db.transaction().execute((tx) =>
    enqueueJob(
      tx,
      {
        kind: "proc.cost_reconcile_fixture",
        version: 1,
        payload: z.strictObject({}),
        options: { leaseSeconds: options.leaseSeconds ?? 60, maxAttempts: 1 },
      },
      {
        payload: {},
        now: new Date(),
        runAt: FAR(),
        singletonKey: randomUUID(),
        defaults: DEFAULT_PLT_SETTINGS.jobs,
      },
    ),
  );
  if (!id) throw new Error("Expected a reconciliation job");
  jobIds.push(id);
  const at = options.at;
  return claim(id, at ? { now: () => at } : {});
}

type OwnerKind =
  | "proc.process"
  | "proc.capture_transcription"
  | "proc.voice_analysis"
  | "media.tts"
  | "eval.lesson_review";
const classPayload = z.strictObject({ runId: z.uuid(), userId: z.uuid() });
const auxPayload = z.strictObject({ runId: z.uuid(), userId: z.uuid(), subjectId: z.uuid() });
/** Each auxiliary kind's operation key and request, as its own scheduler writes them. */
function auxiliaryRequest(kind: Exclude<OwnerKind, "proc.process">, subjectId: string) {
  if (kind === "proc.capture_transcription")
    return {
      operationKey: `capture_transcription:${subjectId}:${randomUUID()}`,
      request: { kind: "capture_transcription", sourceId: subjectId, objectId: randomUUID() },
    };
  if (kind === "proc.voice_analysis")
    return {
      operationKey: `voice:${subjectId}:${"b".repeat(64)}`,
      request: { sourcesVersion: 1, fingerprint: "synthetic", sources: [{ sourceId: subjectId }] },
    };
  if (kind === "media.tts")
    return { operationKey: `media-tts:${subjectId}`, request: { text: "Synthetic speech." } };
  return {
    operationKey: `lesson-review:${randomUUID()}`,
    request: { kind: "lesson_review", knowledgeVersionId: subjectId, rubricVersion: "1" },
  };
}

type Fixture = Awaited<ReturnType<typeof studyFixture>>;
interface Subject {
  kind: OwnerKind;
  x: Fixture;
  userCtx: { userId: string; requestId: string };
  sessionId: string;
  runId: string;
  ownerJobId: string;
  /** The speech run's own asset record (media.tts only), as requestTts writes it. */
  assetId: string | null;
}
async function costPolicy(currency = "USD") {
  await configureCostPolicy(
    db,
    {
      version: "synthetic-cost-reconcile",
      currency,
      killSwitch: false,
      limits: {
        session: 100000000,
        userMonth: 100000000,
        systemDay: 100000000,
        systemMonth: 100000000,
      },
    },
    { actorId: "synthetic-test", reason: "Synthetic cost reconciliation fixture" },
  );
}
/**
 * A run of the given owner kind and its owner job, enqueued with a short lease and one attempt so
 * that it really ends by running out; nothing has claimed it yet.
 */
async function subject(
  kind: OwnerKind,
  options: { x?: Fixture; leaseSeconds?: number } = {},
): Promise<Subject> {
  const x = options.x ?? (await studyFixture(db));
  const userCtx = { userId: x.ctx.userId, requestId: randomUUID() };
  const sessionId = options.x
    ? (await createSession(db, x.ctx, {}, { key: randomUUID(), now: new Date() })).id
    : x.session.id;
  if (!options.x)
    await grantEntitlement(db, {
      userId: x.ctx.userId,
      startsAt: new Date(Date.now() - 1000),
      endsAt: new Date(Date.now() + DAY),
      amounts: amounts({ audio: 100, regeneration: 5, tts: 10000, storage: 100000 }),
      operationKey: randomUUID(),
      actorId: "synthetic",
      reason: "Synthetic cost reconciliation",
    });
  await costPolicy();
  const jobOptions = { leaseSeconds: options.leaseSeconds ?? 60, maxAttempts: 1 };
  let runId: string;
  let assetId: string | null = null;
  if (kind === "proc.process") {
    runId = randomUUID();
    const reservation = await db
      .transaction()
      .execute((tx) => reserveAllowance(tx, x.ctx, randomUUID(), amounts({ audio: 4 })));
    const jobId = await db.transaction().execute((tx) =>
      enqueueJob(
        tx,
        { kind, version: 1, payload: classPayload, options: jobOptions },
        {
          payload: { runId, userId: x.ctx.userId },
          now: new Date(),
          runAt: FAR(),
          defaults: DEFAULT_PLT_SETTINGS.jobs,
        },
      ),
    );
    if (!jobId) throw new Error("Expected a class job");
    await db
      .insertInto("proc.processing_run")
      .values({
        id: runId,
        kind: "class",
        user_id: x.ctx.userId,
        session_id: sessionId,
        operation_key: randomUUID(),
        request_hash: "synthetic-cost-reconcile",
        sources_version: 0,
        source_fingerprint: "a".repeat(64),
        input_snapshot: "{}",
        settings: "{}",
        requested_amounts: JSON.stringify(amounts({ audio: 4 })),
        reservation_id: reservation.id,
        state: "processing",
        job_id: jobId,
      })
      .execute();
  } else {
    const subjectId = randomUUID();
    const { operationKey, request } = auxiliaryRequest(kind, subjectId);
    runId = await db.transaction().execute((tx) =>
      scheduleAuxiliaryRun(tx, x.ctx, {
        sessionId,
        operationKey,
        subjectId,
        requested: emptyAmounts(),
        request,
        settings: { synthetic: true },
        job: {
          kind,
          version: 1,
          payload: auxPayload,
          options: jobOptions,
          async run() {
            throw new Error("Driven by the test");
          },
        },
      }),
    );
    if (kind === "media.tts") {
      const asset = await db
        .insertInto("media.asset")
        .values({
          id: subjectId,
          user_id: x.ctx.userId,
          session_id: sessionId,
          kind: "tts",
          state: "queued",
          synthetic: true,
          export_allowed: false,
          operation_key: randomUUID(),
          request_hash: "c".repeat(64),
          cache_key: "d".repeat(64),
          request: JSON.stringify({ text: "Synthetic speech." }),
          generation: JSON.stringify(settings()),
          run_id: runId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      assetId = asset.id;
    }
  }
  const run = await db
    .selectFrom("proc.processing_run")
    .select("job_id")
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  if (!run.job_id) throw new Error("Expected an owner job");
  jobIds.push(run.job_id);
  return { kind, x, userCtx, sessionId, runId, ownerJobId: run.job_id, assetId };
}

/** One paid provider step of the owner job, held in flight until the test opens it. */
function inFlight(owner: Claimed, s: Subject, outcome: "response" | "uncertain" = "response") {
  let open: () => void = () => {};
  let began: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const started = new Promise<"started">((resolve) => {
    began = () => resolve("started");
  });
  const settled: Promise<unknown> = providerStep(
    owner.ctx,
    s.userCtx,
    s.runId,
    STEP,
    MODEL,
    provider,
    outputSchema,
    async (): Promise<ProviderResult<Output>> => {
      began();
      await gate;
      if (outcome === "uncertain") throw new ProviderError("provider_timeout", false, true);
      return {
        output: { ok: true },
        requestId: "synthetic-request",
        provider: provider.name,
        model: MODEL,
        actualMicros: ACTUAL,
        usage: { inputTokens: 3, outputTokens: 3 },
      };
    },
  ).then(
    () => "committed",
    (error: unknown) => error,
  );
  return {
    open: () => open(),
    settled,
    async started() {
      expect(await Promise.race([started, settled])).toBe("started");
    },
  };
}

/** Everything the close may touch, read with the test's own access. */
async function state(s: Subject) {
  const [run, attempts, holds, costs, asset] = await Promise.all([
    db
      .selectFrom("proc.processing_run")
      .select(["state", "last_error", "finished_at", "job_id"])
      .where("id", "=", s.runId)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("proc.provider_attempt")
      .select(["id", "state", "hold_id", "operation_key"])
      .where("run_id", "=", s.runId)
      .orderBy("attempt")
      .execute(),
    db
      .selectFrom("quota.cost_hold")
      .select(["id", "closed_at", "created_at", "currency", "maximum_micros"])
      .where("user_id", "=", s.x.ctx.userId)
      .where("session_id", "=", s.sessionId)
      .execute(),
    db
      .selectFrom("quota.provider_cost")
      .select([
        "attempt_id",
        "amount_micros",
        "estimated_micros",
        "currency",
        "created_at",
        "usage",
      ])
      .where("user_id", "=", s.x.ctx.userId)
      .where("session_id", "=", s.sessionId)
      .execute(),
    s.assetId
      ? db
          .selectFrom("media.asset")
          .select(["state", "last_error", "completed_at"])
          .where("id", "=", s.assetId)
          .executeTakeFirst()
      : Promise.resolve(undefined),
  ]);
  return { run, attempts, holds, costs, asset };
}
async function onlyAttempt(s: Subject) {
  const { attempts } = await state(s);
  expect(attempts).toHaveLength(1);
  const attempt = attempts[0];
  if (!attempt) throw new Error("Expected one attempt");
  return attempt;
}

/** The owner's lease really runs out; the real sweep then fails it on its last attempt. */
async function loseOwnerLease() {
  await sleep(1600);
  await sweepJobs(db, new Date());
}
/** Real finish of the run's job, then its real purge; the FK sets the pointer to null. */
async function purgeOwner(s: Subject) {
  // Accepted backdate (time order only): this purge then removes this job and no recent one.
  await db
    .updateTable("plt.job")
    .set({ finished_at: new Date(Date.now() - 400 * DAY) })
    .where("id", "=", s.ownerJobId)
    .where("finished_at", "is not", null)
    .execute();
  await purgeFinishedJobs(db, new Date(Date.now() - 399 * DAY));
  const run = await db
    .selectFrom("proc.processing_run")
    .select("job_id")
    .where("id", "=", s.runId)
    .executeTakeFirstOrThrow();
  expect(run.job_id).toBeNull();
}
type Ending = "needs_input" | "cancelled" | "processing";
/**
 * The natural chain: the owner's paid step is in flight, then its run is left by a job that ends
 * (needs_input: lease lost on the last attempt, swept, run closed by reconcileEndedJobRuns;
 * cancelled: the run is cancelled; processing: lease lost and swept, run not yet reconciled), then
 * the late response is refused. The attempt stays started and its hold open.
 */
async function strandedAttempt(kind: OwnerKind, ending: Ending, x?: Fixture) {
  const s = await subject(kind, { leaseSeconds: 1, ...(x ? { x } : {}) });
  const owner = await claim(s.ownerJobId);
  const flight = inFlight(owner, s);
  await flight.started();
  if (ending === "cancelled") await cancelRun(db, s.x.ctx, s.runId);
  else {
    await loseOwnerLease();
    if (ending === "needs_input")
      expect(await reconcileEndedJobRuns(db, new Date(), { userId: s.x.ctx.userId })).toBe(1);
  }
  return { s, owner, flight };
}
const events = (logs: LogLine[], event: string) => logs.filter((line) => line.event === event);
const SETTLE_LINE = "provider_settle_after_hold_closed";
const RESULT_LINE = "provider_result_after_hold_closed";

/** The one-row, one-close expectation of a positive close (AC-2, AC-6, AC-7). */
async function expectClosedAtMaximum(
  s: Subject,
  before: Awaited<ReturnType<typeof state>>,
  closedAt?: Date,
) {
  const after = await state(s);
  const attempt = after.attempts[0];
  const hold = after.holds.find((row) => row.id === attempt?.hold_id);
  expect(hold?.closed_at).not.toBeNull();
  if (closedAt) expect(hold?.closed_at?.getTime()).toBe(closedAt.getTime());
  const rows = after.costs.filter((row) => row.attempt_id === attempt?.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ amount_micros: null, usage: {}, currency: hold?.currency });
  expect(Number(rows[0]?.estimated_micros)).toBe(Number(hold?.maximum_micros));
  expect(rows[0]?.created_at.getTime()).toBe(hold?.created_at.getTime());
  // The attempt, the run, its last error and the asset stay as they were (AC-6, AC-14).
  expect(after.attempts).toEqual(before.attempts);
  expect(after.run).toEqual(before.run);
  expect(after.asset).toEqual(before.asset);
  return after;
}
/** AC-5: a second reconciliation after a positive close changes nothing. */
async function secondRunChangesNothing(s: Subject) {
  const after = await state(s);
  const again = await reconcileJob();
  expect(await closeUnownedHolds(again.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(after);
}

// AC-16, AC-18 (7), P7: the seeded legacy shape on a speech run, with the job row ended and after a
// real purge (FK). The seeding is the attempt's `uncertain`: today's only writer of uncertain closes
// the hold at its maximum in the same place (runtime.ts:850, :874-880), so this shape is a fixed set
// that today's code does not grow, and its close is a one-time clean-up.
async function legacySpeechClose(owner: "ended" | "purged") {
  switchOn();
  const { s, owner: ownerJob, flight } = await strandedAttempt("media.tts", "needs_input");
  flight.open();
  // L6: a plain refusal with the hold still open gets no new line.
  expect(isJobLeaseLost(await flight.settled)).toBe(true);
  expect(events(ownerJob.logs, "provider_result_not_committed")).toHaveLength(1);
  expect(events(ownerJob.logs, RESULT_LINE)).toEqual([]);
  const attempt = await onlyAttempt(s);
  await db
    .updateTable("proc.provider_attempt")
    .set({ state: "uncertain", error_code: "provider_outcome_unknown", finished_at: new Date() })
    .where("id", "=", attempt.id)
    .execute();
  if (owner === "purged") await purgeOwner(s);
  const before = await state(s);
  expect(before.run.state).toBe("needs_input");
  expect(before.holds.find((row) => row.id === attempt.hold_id)?.closed_at).toBeNull();
  expect(before.costs).toEqual([]);
  const notices = (await learnerNotifications(db, s.x.ctx)).items.length;

  // Switch off: nothing changes.
  const off = await reconcileJob();
  expect(await closeUnownedHolds(off.ctx, { env: OFF, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(before);

  const closedAt = new Date();
  const job = await reconcileJob({ at: closedAt });
  const hooks = { afterClose: vi.fn(async () => {}), afterAuxiliaryClose: vi.fn(async () => {}) };
  expect(await reconcileEndedJobRuns(db, new Date(), { userId: s.x.ctx.userId, ...hooks })).toBe(0);
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  const after = await expectClosedAtMaximum(s, before, closedAt);
  expect(after.attempts[0]?.state).toBe("uncertain");
  expect(after.run).toMatchObject({
    state: "needs_input",
    last_error: "provider_outcome_unresolved",
  });
  expect(after.asset).toEqual(before.asset);
  expect(hooks.afterClose).not.toHaveBeenCalled();
  expect(hooks.afterAuxiliaryClose).not.toHaveBeenCalled();
  expect((await learnerNotifications(db, s.x.ctx)).items).toHaveLength(notices);
  // No new line: the close itself writes none, and nothing answered after it.
  expect(job.logs).toEqual([]);
  expect(off.logs).toEqual([]);
  expect(events(ownerJob.logs, RESULT_LINE)).toEqual([]);
  expect(events(ownerJob.logs, SETTLE_LINE)).toEqual([]);

  // AC-5: a second reconciliation changes nothing.
  const again = await reconcileJob();
  expect(await closeUnownedHolds(again.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(after);
}
for (const owner of ["ended", "purged"] as const)
  it(`closes the seeded legacy speech hold once (owner job ${owner})`, () =>
    legacySpeechClose(owner));

// AC-9, AC-18 (4) and (7), P4 and P9: the natural shape, an attempt left started with an open hold
// by the real chain, in each run state, with its job row ended and after the real purge.
async function naturalClose(kind: OwnerKind, ending: Ending, owner: "ended" | "purged") {
  switchOn();
  const { s, flight } = await strandedAttempt(kind, ending);
  flight.open();
  expect(isJobLeaseLost(await flight.settled)).toBe(true);
  if (owner === "purged") await purgeOwner(s);
  const before = await state(s);
  expect(before.run.state).toBe(ending);
  expect(before.attempts[0]?.state).toBe("started");
  if (owner === "purged") {
    // AC-9: the pointer is null and no job of the owner kind is left for the run.
    const [selected] = await unownedHoldAttempts(db, { userId: s.x.ctx.userId });
    expect(selected?.runId).toBe(s.runId);
  }
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  const after = await expectClosedAtMaximum(s, before);
  const again = await reconcileJob();
  expect(await closeUnownedHolds(again.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(after);
}
for (const [kind, ending, owner] of [
  ["proc.process", "processing", "purged"],
  ["proc.voice_analysis", "needs_input", "ended"],
  ["proc.voice_analysis", "needs_input", "purged"],
  ["media.tts", "cancelled", "ended"],
  ["proc.capture_transcription", "cancelled", "purged"],
] as const)
  it(`closes the natural ${kind} hold in a ${ending} run (job ${owner})`, () =>
    naturalClose(kind, ending, owner));

// AC-18 (1), (2), P1 and P2, with L4 and L3: the run is cancelled, or its class deleted, during
// dispatch; the close is positive and the late response, refused after the close, gets exactly one
// provider_result_after_hold_closed line, and none with the switch off.
async function interruptedDispatch(name: string, kind: OwnerKind, lineOn: boolean) {
  const s = await subject(kind);
  const owner = await claim(s.ownerJobId);
  const flight = inFlight(owner, s);
  await flight.started();
  if (name.startsWith("session"))
    await db.transaction().execute((tx) => cancelSessionRuns(tx, s.x.ctx, s.sessionId));
  else await cancelRun(db, s.x.ctx, s.runId);
  const before = await state(s);
  expect(before.run.state).toBe("cancelled");
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  const after = await expectClosedAtMaximum(s, before);
  if (lineOn) switchOn();
  flight.open();
  expect(isJobLeaseLost(await flight.settled)).toBe(true);
  expect(events(owner.logs, "provider_result_not_committed")).toHaveLength(1);
  expect(events(owner.logs, RESULT_LINE)).toHaveLength(lineOn ? 1 : 0);
  expect(events(owner.logs, SETTLE_LINE)).toEqual([]);
  const line = events(owner.logs, RESULT_LINE)[0];
  if (line) {
    expect(Object.keys(line.fields ?? {}).sort()).toEqual(
      ["attempt", "code", "job_id", "module", "reason", "request_id"].sort(),
    );
    expect(line.fields?.code).toBe("refused_after_hold_closed");
    expect(line.fields?.reason).toBe(after.attempts[0]?.operation_key);
  }
  // L5: a fresh observer on the same committed records makes the same decision.
  const attemptId = after.attempts[0]?.id ?? "";
  expect(await observeHoldClosedRecord(db, attemptId, true)).toBe(true);
  expect(await observeHoldClosedRecord(db, attemptId, false)).toBe(false);
  // No second row and nothing else changed by the refusal.
  expect(await state(s)).toEqual(after);
  await secondRunChangesNothing(s);
}
for (const [name, kind, lineOn] of [
  ["run cancelled", "proc.process", true],
  ["session deleted", "media.tts", true],
  ["run cancelled, switch off for the line", "proc.process", false],
] as const)
  it(`closes the hold of a dispatch interrupted by ${name}`, () =>
    interruptedDispatch(name, kind, lineOn));

// AC-7, AC-18 (5), P5: the row is dated as its hold; day, month and session totals are the same
// before and after the close, the operator's reserved amount goes down by the hold and the
// estimated amount up by it. The hold's date is an accepted backdate (time order only).
async function datedClose(when: "earlier this month" | "last month") {
  const { s, flight } = await strandedAttempt("media.tts", "cancelled");
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const created =
    when === "last month"
      ? new Date(month.getTime() - 3 * DAY)
      : new Date(Math.max(month.getTime(), now.getTime() - DAY));
  const attempt = await onlyAttempt(s);
  await db
    .updateTable("quota.cost_hold")
    .set({ created_at: created })
    .where("id", "=", attempt.hold_id)
    .execute();
  const totals = async () => {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const { rows } = await sql<{ session: string; month: string; day: string }>`
      select
        coalesce(sum(amount) filter (where session_id = ${s.sessionId}), 0) as session,
        coalesce(sum(amount) filter (where created_at >= ${month}), 0) as month,
        coalesce(sum(amount) filter (where created_at >= ${day}), 0) as day
      from (
        select session_id, created_at, coalesce(amount_micros, estimated_micros) as amount
        from quota.provider_cost
        where user_id = ${s.x.ctx.userId} and (created_at >= ${month} or session_id = ${s.sessionId})
        union all
        select session_id, created_at, maximum_micros as amount
        from quota.cost_hold
        where user_id = ${s.x.ctx.userId} and closed_at is null
      ) as spend`.execute(db);
    return rows[0];
  };
  const beforeTotals = await totals();
  const beforeSummary = await providerSessionCostSummary(db, s.sessionId, s.x.ctx.userId);
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  expect(await totals()).toEqual(beforeTotals);
  const afterSummary = await providerSessionCostSummary(db, s.sessionId, s.x.ctx.userId);
  expect(afterSummary.reservedMicros).toBe(beforeSummary.reservedMicros - MAXIMUM);
  expect(afterSummary.estimatedMicros).toBe(beforeSummary.estimatedMicros + MAXIMUM);
  const after = await state(s);
  expect(after.costs).toHaveLength(1);
  expect(after.costs[0]?.created_at.getTime()).toBe(created.getTime());
  expect(after.costs[0]?.created_at.getUTCMonth()).toBe(created.getUTCMonth());
  // AC-5: a second run changes nothing; the late response, refused, adds no second row.
  await secondRunChangesNothing(s);
  flight.open();
  expect(isJobLeaseLost(await flight.settled)).toBe(true);
  expect(await state(s)).toEqual(after);
}
for (const when of ["earlier this month", "last month"] as const)
  it(`dates the close of a hold from ${when} as the hold`, () => datedClose(when));

// AC-2, AC-18 (6), P6: a hold taken under an earlier currency (seeded: EUR) closes in its own
// amount and currency after the stored setting changed (to GBP); the late response adds no row.
// Clean-up only (finally): the EUR row is deleted through the local administrator connection and
// hold and setting go back to USD, so no non-USD data outlives this test in the shared database.
it("closes in the hold's own amount and currency after the currency setting changed", async () => {
  const s = await subject("proc.voice_analysis");
  const owner = await claim(s.ownerJobId);
  const flight = inFlight(owner, s);
  await flight.started();
  await cancelRun(db, s.x.ctx, s.runId);
  const attempt = await onlyAttempt(s);
  const holdCurrency = (currency: string) =>
    db.updateTable("quota.cost_hold").set({ currency }).where("id", "=", attempt.hold_id).execute();
  const admin = createDatabase(LOCAL_ADMIN_DATABASE_URL, { maxConnections: 1 });
  try {
    await holdCurrency("EUR");
    await costPolicy("GBP");
    const before = await state(s);
    const job = await reconcileJob();
    expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
    const after = await expectClosedAtMaximum(s, before);
    expect(after.costs[0]).toMatchObject({ currency: "EUR" });
    expect(Number(after.costs[0]?.estimated_micros)).toBe(MAXIMUM);
    await secondRunChangesNothing(s);
    flight.open();
    expect(isJobLeaseLost(await flight.settled)).toBe(true);
    expect(await state(s)).toEqual(after);
  } finally {
    flight.open();
    await flight.settled;
    await admin.deleteFrom("quota.provider_cost").where("attempt_id", "=", attempt.id).execute();
    await holdCurrency("USD");
    await costPolicy();
    await admin.destroy();
  }
});

// AC-12, AC-18 (8), N1: the same closable data with the switch off: no close, no row, no line.
it("closes nothing with the switch off, and the same data with it on", async () => {
  const { s, flight } = await strandedAttempt("proc.capture_transcription", "needs_input");
  flight.open();
  await flight.settled;
  const before = await state(s);
  for (const env of [OFF, { RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: "ON" }]) {
    const job = await reconcileJob();
    expect(await closeUnownedHolds(job.ctx, { env, userId: s.x.ctx.userId })).toBe(0);
    const [selected] = await unownedHoldAttempts(db, { userId: s.x.ctx.userId });
    if (!selected) throw new Error("Expected a closable attempt");
    expect(await closeUnownedHold(job.ctx, selected, { env })).toBe(false);
    expect(job.logs).toEqual([]);
  }
  expect(await state(s)).toEqual(before);
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  await expectClosedAtMaximum(s, before);
  await secondRunChangesNothing(s);
});

// AC-1, AC-7, AC-18 (9), AC-29 (3), N2 and T3: a reconciliation job whose lease ran out closes
// nothing, also for an old hold; neither does a context without a claim or with the test mark.
// An owner that comes back between selection and write is seen inside the money transaction.
it("refuses a reconciliation without authority, and re-reads the owner under its locks", async () => {
  const { s, flight } = await strandedAttempt("media.tts", "needs_input");
  flight.open();
  await flight.settled;
  const attempt = await onlyAttempt(s);
  // An old hold (accepted backdate): its date gives no authority.
  await db
    .updateTable("quota.cost_hold")
    .set({ created_at: new Date(Date.now() - 40 * DAY) })
    .where("id", "=", attempt.hold_id)
    .execute();
  const before = await state(s);
  const [selected] = await unownedHoldAttempts(db, { userId: s.x.ctx.userId });
  if (!selected) throw new Error("Expected a closable attempt");

  const expiring = await reconcileJob({ leaseSeconds: 1 });
  await sleep(1600);
  await expect(
    closeUnownedHolds(expiring.ctx, { env: ON, userId: s.x.ctx.userId }),
  ).rejects.toSatisfy(isJobLeaseLost);
  await expect(closeUnownedHold(expiring.ctx, selected, { env: ON })).rejects.toSatisfy(
    isJobLeaseLost,
  );
  await expect(
    closeUnownedHold({ db, now: () => new Date() }, selected, { env: ON }),
  ).rejects.toSatisfy(isJobLeaseLost);
  await expect(
    closeUnownedHolds({ db, now: () => new Date() }, { env: ON, userId: s.x.ctx.userId }),
  ).rejects.toSatisfy(isJobLeaseLost);
  // The refusal of a context with PLT's hand-made test mark is in closeUnownedHold itself
  // (maintenance.ts); this file is not on the closed list of files that may set that mark.
  const valid = await reconcileJob();
  expect(await state(s)).toEqual(before);

  // The owner comes back after the selection: a new job of the run's owner kind, then the pointer
  // purged away. The money transaction reads it again and refuses.
  await purgeOwner(s);
  const [again] = await unownedHoldAttempts(db, { userId: s.x.ctx.userId });
  if (!again) throw new Error("Expected a closable attempt");
  const revived = await db.transaction().execute((tx) =>
    enqueueJob(
      tx,
      { kind: "media.tts", version: 1, payload: auxPayload },
      {
        payload: { runId: s.runId, userId: s.x.ctx.userId, subjectId: randomUUID() },
        now: new Date(),
        runAt: FAR(),
        defaults: DEFAULT_PLT_SETTINGS.jobs,
      },
    ),
  );
  if (revived) jobIds.push(revived);
  expect(await closeUnownedHold(valid.ctx, again, { env: ON })).toBe(false);
  expect((await state(s)).costs).toEqual([]);
});

// AC-9, AC-18 (10), N3: "pointer cleared by retry while the continuation job is alive keeps the
// hold open". Seeded legacy input: the pointer is cleared by the test, as no current code path
// does (runtime.ts:1137-1144 and voice-jobs.ts:310-318 refuse a null pointer), while a real
// continuation job of the owner kind is alive.
async function clearedPointer(ending: "needs_input" | "cancelled") {
  switchOn();
  const { s, flight } = await strandedAttempt("proc.voice_analysis", ending);
  flight.open();
  await flight.settled;
  const continuation = await db.transaction().execute((tx) =>
    enqueueJob(
      tx,
      { kind: "proc.voice_analysis", version: 1, payload: auxPayload },
      {
        payload: { runId: s.runId, userId: s.x.ctx.userId, subjectId: randomUUID() },
        now: new Date(),
        runAt: FAR(),
        defaults: DEFAULT_PLT_SETTINGS.jobs,
      },
    ),
  );
  if (!continuation) throw new Error("Expected a continuation job");
  jobIds.push(continuation);
  await db
    .updateTable("proc.processing_run")
    .set({ job_id: null })
    .where("id", "=", s.runId)
    .execute();
  const before = await state(s);
  const job = await reconcileJob();
  expect(await unownedHoldAttempts(db, { userId: s.x.ctx.userId })).toEqual([]);
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(before);
  expect(job.logs).toEqual([]);
}
for (const ending of ["needs_input", "cancelled"] as const)
  it(`pointer cleared by retry while the continuation job is alive keeps the hold open (${ending})`, () =>
    clearedPointer(ending));

// AC-15, AC-18 (11), N4: eval's lesson review run is out by name, while a proc attempt of the same
// shape in the same reconciliation closes.
it("leaves the eval lesson review hold open while a proc hold of the same shape closes", async () => {
  const proc = await strandedAttempt("proc.capture_transcription", "cancelled");
  proc.flight.open();
  await proc.flight.settled;
  const evalRun = await strandedAttempt("eval.lesson_review", "cancelled", proc.s.x);
  evalRun.flight.open();
  await evalRun.flight.settled;
  const evalBefore = await state(evalRun.s);
  const procBefore = await state(proc.s);
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: proc.s.x.ctx.userId })).toBe(1);
  await expectClosedAtMaximum(proc.s, procBefore);
  await secondRunChangesNothing(proc.s);
  expect(await state(evalRun.s)).toEqual(evalBefore);
  expect(evalBefore.holds.every((hold) => hold.closed_at === null)).toBe(true);
});

// AC-17, AC-18 (12), P8 and N5: a live owner's attempt is not touched, for each owner kind; its
// normal settle then closes the hold with its measured cost.
async function liveOwner(kind: OwnerKind) {
  switchOn();
  const s = await subject(kind);
  const owner = await claim(s.ownerJobId);
  const flight = inFlight(owner, s);
  await flight.started();
  const before = await state(s);
  const job = await reconcileJob();
  expect(await unownedHoldAttempts(db, { userId: s.x.ctx.userId })).toEqual([]);
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(before);
  flight.open();
  expect(await flight.settled).toBe("committed");
  const after = await state(s);
  expect(after.attempts[0]?.state).toBe("succeeded");
  expect(after.holds[0]?.closed_at).not.toBeNull();
  expect(after.costs).toHaveLength(1);
  expect(Number(after.costs[0]?.amount_micros)).toBe(ACTUAL);
  expect(events(owner.logs, SETTLE_LINE)).toEqual([]);
  expect(events(owner.logs, RESULT_LINE)).toEqual([]);
}
for (const kind of [
  "proc.process",
  "proc.capture_transcription",
  "proc.voice_analysis",
  "media.tts",
] as const)
  it(`keeps the hold of a live ${kind} owner open until its normal settle`, () => liveOwner(kind));

// AC-4, AC-28 (2), (3) and (6), L2 and L3: after an existing close of the dispatch path (the same
// job dispatching the same step again), the late settle commits once, writes no second row and
// gets exactly one provider_settle_after_hold_closed line, only with the switch on; a failing
// logger changes neither the result nor the rows.
async function settleAfterDispatchClose(switchValue: "on" | "off", failing: boolean) {
  if (switchValue === "on") switchOn();
  const s = await subject("proc.process");
  const owner = await claim(s.ownerJobId, failing ? { failingEvents: [SETTLE_LINE] } : {});
  const flight = inFlight(owner, s);
  await flight.started();
  await expect(
    providerStep(owner.ctx, s.userCtx, s.runId, STEP, MODEL, provider, outputSchema, async () => {
      throw new Error("A dispatch close never calls the provider");
    }),
  ).rejects.toMatchObject({ code: "provider_outcome_unresolved" });
  const closed = await state(s);
  expect(closed.costs).toHaveLength(1);
  flight.open();
  expect(await flight.settled).toBe("committed");
  const after = await state(s);
  expect(after.costs).toEqual(closed.costs);
  expect(after.attempts[0]?.state).toBe("succeeded");
  expect(events(owner.logs, SETTLE_LINE)).toHaveLength(switchValue === "on" && !failing ? 1 : 0);
  expect(events(owner.logs, RESULT_LINE)).toEqual([]);
}
for (const [switchValue, failing] of [
  ["on", false],
  ["off", false],
  ["on", true],
] as const)
  it(`observes a late settle after a dispatch close (switch ${switchValue}, failing logger ${failing})`, () =>
    settleAfterDispatchClose(switchValue, failing));

// AC-4, AC-28 (1), L1: a settle that commits after a reconciliation close. Its only committing
// responder today is an older job with a valid claim whose run's pointer moved to a job that then
// ended (data another writer moved, as in part A). That older live job behind the pointer is C11-95,
// left to part C; here it only shows the line: one, and no second row.
it("observes a late settle that commits after a reconciliation close", async () => {
  switchOn();
  const s = await subject("proc.process");
  const owner = await claim(s.ownerJobId);
  const flight = inFlight(owner, s);
  await flight.started();
  const moved = await db.transaction().execute((tx) =>
    enqueueJob(
      tx,
      { kind: "proc.process", version: 1, payload: classPayload },
      {
        payload: { runId: s.runId, userId: s.x.ctx.userId },
        now: new Date(),
        runAt: FAR(),
        defaults: DEFAULT_PLT_SETTINGS.jobs,
      },
    ),
  );
  if (!moved) throw new Error("Expected another job");
  jobIds.push(moved);
  await db
    .updateTable("proc.processing_run")
    .set({ job_id: moved })
    .where("id", "=", s.runId)
    .execute();
  await cancelJob(db, moved, new Date());
  const before = await state(s);
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  const closed = await expectClosedAtMaximum(s, before);
  flight.open();
  expect((await flight.settled) instanceof Error).toBe(true);
  const after = await state(s);
  expect(after.costs).toEqual(closed.costs);
  expect(events(owner.logs, SETTLE_LINE)).toHaveLength(1);
  expect(events(owner.logs, SETTLE_LINE)[0]?.fields?.code).toBe("settled_after_hold_closed");
  expect(events(owner.logs, RESULT_LINE)).toEqual([]);
});

// AC-14, AC-29 (1), T1: the run and its hooks are closed by the existing path, then the execution
// stops before the money close; the next reconciliation closes the hold with no hook and no
// notification, and the run's earlier commit stays. Covers a class run and an auxiliary run.
async function afterRunClose(kind: OwnerKind) {
  const { s, flight } = await strandedAttempt(kind, "processing");
  const first = { afterClose: vi.fn(async () => {}), afterAuxiliaryClose: vi.fn(async () => {}) };
  expect(await reconcileEndedJobRuns(db, new Date(), { userId: s.x.ctx.userId, ...first })).toBe(1);
  // The existing path runs its own hook once (class: afterClose; auxiliary: afterAuxiliaryClose).
  expect(first.afterClose.mock.calls.length + first.afterAuxiliaryClose.mock.calls.length).toBe(1);
  flight.open();
  await flight.settled;
  const before = await state(s);
  expect(before.run.state).toBe("needs_input");
  const notices = (await learnerNotifications(db, s.x.ctx)).items.length;
  const next = { afterClose: vi.fn(async () => {}), afterAuxiliaryClose: vi.fn(async () => {}) };
  expect(await reconcileEndedJobRuns(db, new Date(), { userId: s.x.ctx.userId, ...next })).toBe(0);
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  await expectClosedAtMaximum(s, before);
  expect(next.afterClose).not.toHaveBeenCalled();
  expect(next.afterAuxiliaryClose).not.toHaveBeenCalled();
  expect((await learnerNotifications(db, s.x.ctx)).items).toHaveLength(notices);
  await secondRunChangesNothing(s);
}
for (const kind of ["proc.process", "media.tts"] as const)
  it(`closes the hold of a ${kind} run after its run close, without any hook`, () =>
    afterRunClose(kind));

// AC-29 (2) and (4), T2 and T4: a money transaction rolled back after the selection writes no row
// and closes nothing (the cost row and the hold's close are atomic); the next run closes. A run that
// finds the hold already closed counts nothing.
it("rolls back the money close as a whole and closes on the next run", async () => {
  const { s, flight } = await strandedAttempt("proc.voice_analysis", "cancelled");
  flight.open();
  await flight.settled;
  const attempt = await onlyAttempt(s);
  const before = await state(s);
  const admin = createDatabase(LOCAL_ADMIN_DATABASE_URL, { maxConnections: 1 });
  const name = `p12_10_rollback_${randomUUID().replaceAll("-", "")}`;
  try {
    await sql
      .raw(
        `create function public.${name}() returns trigger language plpgsql as $$
         begin
           if new.id = '${attempt.hold_id}' then raise exception 'synthetic money rollback'; end if;
           return new;
         end $$`,
      )
      .execute(admin);
    await sql
      .raw(
        `create trigger ${name} before update on quota.cost_hold
         for each row execute function public.${name}()`,
      )
      .execute(admin);
    const job = await reconcileJob();
    await expect(closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).rejects.toThrow();
    expect(await state(s)).toEqual(before);
  } finally {
    await sql.raw(`drop trigger if exists ${name} on quota.cost_hold`).execute(admin);
    await sql.raw(`drop function if exists public.${name}()`).execute(admin);
    await admin.destroy();
  }
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  const after = await expectClosedAtMaximum(s, before);
  const selected = {
    attemptId: attempt.id,
    runId: s.runId,
    userId: s.x.ctx.userId,
    holdId: attempt.hold_id,
  };
  // T4: the hold is already closed, so this close writes nothing and is no success.
  expect(await closeUnownedHold(job.ctx, selected, { env: ON })).toBe(false);
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(0);
  expect(await state(s)).toEqual(after);
});

// AC-29 (4), T4: a close whose conditional update of the open hold changes zero rows is no success,
// and its error rolls back the cost row inserted with it (costs.ts, the count check after the
// update). Seeded through the local administrator connection, which only installs and removes it:
// a temporary row-level BEFORE UPDATE trigger that returns NULL for this hold only, so PostgreSQL
// skips the row and the update ends normally with a count of zero. The insert and the update
// themselves are the application role's own.
it("counts a close that updates zero rows of an open hold as no success, and rolls back its row", async () => {
  const { s, flight } = await strandedAttempt("proc.capture_transcription", "cancelled");
  flight.open();
  await flight.settled;
  const attempt = await onlyAttempt(s);
  const before = await state(s);
  expect(before.holds.find((row) => row.id === attempt.hold_id)?.closed_at).toBeNull();
  expect(before.costs).toEqual([]);
  const [selected] = await unownedHoldAttempts(db, { userId: s.x.ctx.userId });
  if (!selected) throw new Error("Expected a closable attempt");
  const admin = createDatabase(LOCAL_ADMIN_DATABASE_URL, { maxConnections: 1 });
  const name = `p12_10_zero_rows_${randomUUID().replaceAll("-", "")}`;
  try {
    await sql
      .raw(
        `create function public.${name}() returns trigger language plpgsql as $$
         begin
           if old.id = '${attempt.hold_id}' then return null; end if;
           return new;
         end $$`,
      )
      .execute(admin);
    await sql
      .raw(
        `create trigger ${name} before update on quota.cost_hold
         for each row execute function public.${name}()`,
      )
      .execute(admin);
    const job = await reconcileJob();
    await expect(closeUnownedHold(job.ctx, selected, { env: ON })).rejects.toThrow(
      "cost hold close updated no row",
    );
    await expect(closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).rejects.toThrow(
      "cost hold close updated no row",
    );
    // No cost row survives and the hold is still open.
    expect(await state(s)).toEqual(before);
    expect(job.logs).toEqual([]);
  } finally {
    await sql.raw(`drop trigger if exists ${name} on quota.cost_hold`).execute(admin);
    await sql.raw(`drop function if exists public.${name}()`).execute(admin);
    await admin.destroy();
  }
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  await expectClosedAtMaximum(s, before);
  await secondRunChangesNothing(s);
});

/**
 * Holds a row lock in an open transaction on another connection while `during` runs; `then` runs
 * in that same transaction after `during`, before it commits.
 */
async function whileHeld(
  lock: (tx: Tx) => Promise<unknown>,
  during: () => Promise<void>,
  then: (tx: Tx) => Promise<unknown> = async () => {},
) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: () => void = () => {};
  const taken = new Promise<void>((resolve) => {
    held = resolve;
  });
  const holder = db.transaction().execute(async (tx) => {
    await lock(tx);
    held();
    await gate;
    await then(tx);
  });
  await Promise.race([taken, holder]);
  try {
    await during();
  } finally {
    release();
    await holder;
  }
}
const WAITING = "still waiting" as const;
/** The close's result, or WAITING if it has not ended within five seconds. */
const withinFiveSeconds = <T>(work: Promise<T>) =>
  Promise.race([work, sleep(5000).then(() => WAITING)]);

// AC-1, AC-29 (3); finding E, order one: cancelSessionRuns locks the session's runs and only then
// the account. While another transaction holds the run row, the close (which holds the account by
// then) does not wait for it: it ends with nothing closed, no row and the hold open, and that other
// transaction then takes the account and commits. The next run closes. The natural shape: a
// processing run whose job row was purged, pointer null.
it("does not wait for a run row another transaction holds, and closes on the next run", async () => {
  const { s, flight } = await strandedAttempt("proc.process", "processing");
  flight.open();
  await flight.settled;
  await purgeOwner(s);
  const before = await state(s);
  const job = await reconcileJob();
  await whileHeld(
    (tx) =>
      tx
        .selectFrom("proc.processing_run")
        .select("id")
        .where("id", "=", s.runId)
        .forUpdate()
        .execute(),
    async () => {
      expect(
        await withinFiveSeconds(closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })),
      ).toBe(0);
      expect(await state(s)).toEqual(before);
    },
    // As cancelSessionRuns goes on to settleAllowance: the account, after the run.
    (tx) => lockAccount(tx, s.x.ctx.userId),
  );
  expect(job.logs).toEqual([]);
  const next = await reconcileJob();
  expect(await closeUnownedHolds(next.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  await expectClosedAtMaximum(s, before);
  await secondRunChangesNothing(s);
});

// AC-1, AC-29 (3); finding E, order two: while another transaction holds the account (as cancelRun
// does while it waits for a job row a sweep holds), the close, which holds its own job's row, does
// not wait for the account: it ends with nothing closed, no row and the hold open. The next run
// closes. The authority check still comes first and the account lock is still taken by lockAccount.
it("does not wait for an account another transaction holds, and closes on the next run", async () => {
  const { s, flight } = await strandedAttempt("media.tts", "needs_input");
  flight.open();
  await flight.settled;
  const before = await state(s);
  const [selected] = await unownedHoldAttempts(db, { userId: s.x.ctx.userId });
  if (!selected) throw new Error("Expected a closable attempt");
  const job = await reconcileJob();
  await whileHeld(
    (tx) => lockAccount(tx, s.x.ctx.userId),
    async () => {
      expect(await withinFiveSeconds(closeUnownedHold(job.ctx, selected, { env: ON }))).toBe(false);
      expect(
        await withinFiveSeconds(closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })),
      ).toBe(0);
      expect(await state(s)).toEqual(before);
    },
  );
  expect(job.logs).toEqual([]);
  const next = await reconcileJob();
  expect(await closeUnownedHolds(next.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  await expectClosedAtMaximum(s, before);
  await secondRunChangesNothing(s);
});

// AC-12; finding A: the periodic entry passes every rejection to the job runner whatever its value,
// so the runner fails the job as the base did. No database: a handle whose reads reject with a falsy
// value, first in reconcileEndedJobRuns (switch off and on), then only in the hold close (switch on).
it("passes a falsy rejection of the periodic reconciliation to the job runner", async () => {
  const periodic = processingPeriodicJobs().find(
    (entry) => entry.definition.kind === "proc.reconcile_ended_jobs",
  );
  if (!periodic) throw new Error("Expected the periodic reconciliation");
  const context = (handle: unknown) =>
    ({
      db: handle,
      now: () => new Date(),
      job: { id: randomUUID(), attempt: 1 },
      lease: { id: randomUUID(), token: randomUUID(), generation: 1 },
      log: () => {},
      step: async () => {
        throw new Error("No step here");
      },
    }) as unknown as JobContext;
  /** Reads that succeed with no rows for the first `reads` calls, then reject with `value`. */
  const handle = (value: unknown, reads: number) => {
    let calls = 0;
    const empty: Record<string, unknown> = {};
    for (const method of ["select", "where", "$if", "orderBy", "limit"])
      empty[method] = () => empty;
    empty.execute = async () => [];
    return {
      selectFrom() {
        calls++;
        if (calls > reads) throw value;
        return empty;
      },
    };
  };
  for (const value of [0, false, ""]) {
    for (const env of [OFF, ON]) {
      switchState.env = { ...env };
      await expect(periodic.definition.run({}, context(handle(value, 0)))).rejects.toBe(value);
    }
    switchState.env = { ...ON };
    await expect(periodic.definition.run({}, context(handle(value, 1)))).rejects.toBe(value);
    switchState.env = { ...OFF };
    await expect(periodic.definition.run({}, context(handle(value, 1)))).resolves.toBeUndefined();
  }
});

// AC-5, AC-18 (13), C1: two reconciliations at once write one row and one close.
it("writes one row and one close for two concurrent reconciliations", async () => {
  const { s, flight } = await strandedAttempt("media.tts", "cancelled");
  flight.open();
  await flight.settled;
  const before = await state(s);
  const [a, b] = await Promise.all([reconcileJob(), reconcileJob()]);
  const counts = await Promise.all([
    closeUnownedHolds(a.ctx, { env: ON, userId: s.x.ctx.userId }),
    closeUnownedHolds(b.ctx, { env: ON, userId: s.x.ctx.userId }),
  ]);
  expect(counts[0] + counts[1]).toBe(1);
  await expectClosedAtMaximum(s, before);
  await secondRunChangesNothing(s);
});

// AC-3, AC-18 (14), S1: the record is recognised only from all three parts of the same attempt: an
// unresolved attempt, its own closed hold and a cost row with its id. A hold closed without a row
// and a normal settle (estimated or measured, attempt resolved) are not that record.
it("recognises the closed-hold record only from all three parts", async () => {
  const live = await subject("proc.process");
  const owner = await claim(live.ownerJobId);
  const flight = inFlight(owner, live);
  await flight.started();
  const attempt = await onlyAttempt(live);
  expect(await holdClosedRecord(db, attempt.id)).toBe(false);
  // A hold closed with no row (seeded): two parts only.
  await db
    .updateTable("quota.cost_hold")
    .set({ closed_at: new Date() })
    .where("id", "=", attempt.hold_id)
    .execute();
  expect(await holdClosedRecord(db, attempt.id)).toBe(false);
  expect(await unownedHoldAttempts(db, { userId: live.x.ctx.userId })).toEqual([]);
  await db
    .updateTable("quota.cost_hold")
    .set({ closed_at: null })
    .where("id", "=", attempt.hold_id)
    .execute();
  flight.open();
  expect(await flight.settled).toBe("committed");
  // A normal settle: hold closed and a row, but the attempt is resolved.
  expect(await holdClosedRecord(db, attempt.id)).toBe(false);

  const { s, flight: stranded } = await strandedAttempt("proc.process", "cancelled");
  stranded.open();
  await stranded.settled;
  const closedAttempt = await onlyAttempt(s);
  const job = await reconcileJob();
  expect(await closeUnownedHolds(job.ctx, { env: ON, userId: s.x.ctx.userId })).toBe(1);
  expect(await holdClosedRecord(db, closedAttempt.id)).toBe(true);
});
