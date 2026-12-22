// Run-step primitives shared by the processing job and its stages (audit QUA-01): checkpoints,
// the paid provider step, timing and the continuation job. Moved verbatim from worker.ts.

import { type Selectable, sql } from "kysely";
import { z } from "zod";
import { lockAccount, lockAccountForCleanup } from "../../acc";
import {
  type AiProvider,
  effectiveProviderTimeoutMs,
  estimatedUsageCost,
  estimateRatesSchema,
  maximumProviderCost,
  ProviderError,
  type ProviderResult,
  readEstimateRates,
  transcriptSchema,
} from "../../aip";
import type { Database, DB, Tx } from "../../db";
import { assertSessionOwner } from "../../org";
import {
  AppError,
  assertJobAuthority,
  deleteObject,
  enqueueJob,
  errors,
  isTestOnlyJobContext,
  JobCancelled,
  type JobContext,
  type JobDefinition,
  type LearnerContext,
  type ObjectStore,
  readOwnedObject,
  readPltSettings,
} from "../../plt";
import { beginProviderStep, closedHoldCostRecorded, finishProviderStep } from "../../quota";
import { appendContentVersion, automaticSourceRole, sourceContentSchema } from "../../src";
import type { RunSource } from "../contracts";
import { knowledgeTruncationSchema } from "../knowledge-compact";
import { usesContentKnowledgeContract } from "../knowledge-contract";
import { knowledgeRepairDetailSchema } from "../knowledge-generation";
import { knowledgeSchemaFailureSchema } from "../knowledge-generation-step";
import { ownedRun } from "../runs";
import { reconcileHoldCloseEnabled } from "../settings";

// The voice diarizer's types, moved verbatim from voice-processing.ts, which re-exports them: that
// module now imports its write boundary from here (P12-01 AC-35), and a type import back from it
// would make a cycle.
export interface VoiceDiarization {
  modelRevision: string;
  /** A bounded composite covers distributed excerpts rather than the entire selection. */
  sampled?: boolean;
  /** Planned excerpts were skipped or decoded short; disclosed apart from planned sampling. */
  partial?: boolean;
  segments: {
    speakerId: string;
    startMs: number;
    endMs: number;
    overlap: boolean;
    boundaryUnsafe: boolean;
  }[];
  speakers: { speakerId: string; embedding: number[]; cleanSpeechMs: number }[];
  /**
   * Voiceprints of single clean turns, only when target-speaker turns were requested. They are
   * scored against the learner's sample when the analysis is saved and never stored.
   */
  turns?: { speakerId: string; startMs: number; endMs: number; embedding: number[] }[];
}
export interface VoiceDiarizationOptions {
  /** Excerpt plan of a background check; absent keeps the standard plan. */
  plan?: { windowMs: number; maxWindows: number };
  /** Embed clean single turns at least this long (target-speaker turns). */
  targetTurnMinMs?: number;
}
export type VoiceDiarizer = (input: {
  db: Database;
  ctx: LearnerContext;
  source: RunSource;
  options?: VoiceDiarizationOptions;
}) => Promise<VoiceDiarization>;

export const audioChunkSchema = z.strictObject({
  id: z.string().min(1).max(100),
  sourceId: z.uuid(),
  objectId: z.uuid(),
  offsetMs: z.number().int().nonnegative(),
  durationMs: z.number().int().positive(),
  format: z.literal("mp3"),
});
export type AudioChunk = z.infer<typeof audioChunkSchema>;
export type AudioPreparer = (input: {
  db: Database;
  store: ObjectStore;
  ctx: LearnerContext;
  runId: string;
  source: RunSource;
  now: Date;
  /**
   * The JobContext the preparation runs for (ADR-0004 rule 4, P11-02 AC-19): each object record is
   * created and verified only with that job's authority (writeOwnedObject). Absent outside a job.
   */
  job?: Pick<JobContext, "lease">;
}) => Promise<AudioChunk[]>;
export interface PdfPageImage {
  page: number;
  objectId: string;
  mimeType: "image/png" | "image/jpeg";
}
export type PdfPagePreparer = (input: {
  db: Database;
  store: ObjectStore;
  ctx: LearnerContext;
  runId: string;
  source: RunSource;
  page: number;
  now: Date;
  /** As in AudioPreparer (P11-02 AC-19): the job whose authority each object record needs. */
  job?: Pick<JobContext, "lease">;
}) => Promise<PdfPageImage>;
/** Bound speculative page rendering without increasing paid provider calls per invocation. */
export const PDF_PAGE_PREPARATION_BATCH_SIZE = 3;
/**
 * Audio chunks transcribed at once. Each keeps its own attempt, cost hold and idempotency key;
 * the bound keeps one class from sending its whole recording to the provider in one burst.
 */
export const TRANSCRIPTION_CONCURRENCY = 4;
/** After this long a job starts no further chunk; the rest continue in the next job. */
export const TRANSCRIPTION_LAUNCH_WINDOW_MS = 120_000;
/** Photos or scanned pages read at once by one job (diagnosis 2026-10-12, 0.5). */
export const VISION_CONCURRENCY = 4;
/** Time kept after the last provider call a job starts, before its runner's deadline. */
export const PROVIDER_CALL_SAFETY_MS = 15_000;
/** A class's acoustic check starts only with this much time left (twice a 128-minute class's). */
export const VOICE_ANALYSIS_TIME_MS = 360_000;
/** A job that cannot fit its next step leaves it to a fresh runner after this delay. */
export const YIELD_DELAY_SECONDS = 30;

export function hasTime(job: JobContext, ms: number): boolean {
  return !job.deadline || job.deadline.getTime() - job.now().getTime() >= ms;
}

/** Whether one request on this model's own deadline can still finish before the runner's. */
export function callFits(job: JobContext, provider: AiProvider, model: string): boolean {
  return hasTime(
    job,
    effectiveProviderTimeoutMs(provider.settings, model) + PROVIDER_CALL_SAFETY_MS,
  );
}

/**
 * Which of several lanes' failures a job reports: cancellation first, then an unknown provider
 * outcome, then a definite failure, and a retryable one last, so a retry never hides the others.
 */
export function failureRank(error: unknown): number {
  if (error instanceof JobCancelled) return 3;
  if (error instanceof ProviderError) return error.uncertain ? 2 : error.retryable ? 0 : 1;
  return 1;
}

export type PdfPagesPreparer = (
  input: Omit<Parameters<PdfPagePreparer>[0], "page"> & {
    pages: number[];
  },
) => Promise<PdfPageImage[]>;
export interface ProcessingDependencies {
  provider?: AiProvider;
  store: ObjectStore;
  prepareAudio?: AudioPreparer;
  preparePdfPage?: PdfPagePreparer;
  /** May return a prepared prefix when a later page cannot be rendered. */
  preparePdfPages?: PdfPagesPreparer;
  prepareImage?: (input: { bytes: Uint8Array; mimeType: string }) => Promise<{
    bytes: Uint8Array;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
  }>;
  onTranscribed?: (db: Database, ctx: LearnerContext, sourceId: string, now: Date) => Promise<void>;
  diarizeVoice?: VoiceDiarizer;
  /** Defaults to TRANSCRIPTION_CONCURRENCY. */
  transcriptionConcurrency?: number;
  /** Defaults to VISION_CONCURRENCY. */
  visionConcurrency?: number;
}
export const pdfTextSchema = sourceContentSchema.pick({ units: true, blocks: true });
export const pdfPageImageSchema = z.strictObject({
  page: z.number().int().positive(),
  objectId: z.uuid(),
  mimeType: z.enum(["image/png", "image/jpeg"]),
});

/**
 * ADR-0004 rule 4 (P11-02, C11-12): a write made on a job's behalf passes the job's authority check
 * in its own transaction, before any lock of its own, so it is ordered with a reclaim of the job
 * (the job row is locked first, as in runJobStep). The check is the public PLT one, with the
 * claim's token and generation from JobContext; a refused check throws `JobLeaseLost` and the
 * transaction rolls back. The run's own state is no authority. The runner always sets the lease; a
 * JobContext without one is refused too (fail-closed, AC-13), unless it carries PLT's explicit
 * test-only mark (AC-14), which keeps the earlier behaviour. No job (a caller outside a job) keeps
 * the earlier behaviour.
 */
export async function assertWriteAuthority(
  tx: Tx,
  job: Pick<JobContext, "lease"> | undefined,
): Promise<void> {
  if (job === undefined || (job.lease === undefined && isTestOnlyJobContext(job))) return;
  await assertJobAuthority(tx, job.lease);
}

/** Whether the error is PLT's refused authority check (a `JobCancelled` named JobLeaseLost). */
export function isJobLeaseLost(error: unknown): boolean {
  return error instanceof JobCancelled && error.name === "JobLeaseLost";
}

/**
 * P12-01 (C11-77, AC-15 to AC-17; owner answer to E553): a job that does not own its run stands
 * aside. Thrown for a class run, it is a `JobCancelled`, so the processing job's own failure path
 * (failRun) ends quietly: the run is not failed, its allowance is not settled, and the runner then
 * completes the job as a success with nothing more done (a response it already bought keeps only
 * its own attempt's accounting, AC-27). Not a `JobLeaseLost`: the claim itself is valid.
 */
export class RunNotOwned extends JobCancelled {
  constructor() {
    super();
    this.message = "run not owned";
    this.name = "RunNotOwned";
  }
}
/**
 * The code of an auxiliary job's stand-aside at its provider step (AC-16). It is a retryable
 * ProviderError so that no caller records it as a definite failure of the run's work (the voice
 * check passes such an error on instead of marking its analysis failed); every auxiliary handler
 * then reaches its owner check (voice-jobs.ts failOwnedAuxiliaryRun), which finds the job does not
 * own the run, writes nothing, logs the one stand-aside line and ends the job as a success.
 */
export const RUN_NOT_OWNED_CODE = "run_not_owned";

/** The one distinguishable line of a processing job that stands aside: identifiers and codes only. */
function logRunNotOwner(
  job: Partial<Pick<JobContext, "job" | "log">>,
  code: "not_owner" | "continuation_exists" | "pointer_moved",
  reason: "live_run" | "continue" | "response" | "write",
  kind?: string,
) {
  job.log?.("warn", "processing_run_not_owner", {
    module: "proc",
    ...(kind ? { kind } : {}),
    job_id: job.job?.id,
    attempt: job.job?.attempt,
    code,
    reason,
  });
}

/**
 * P12-01 (AC-15, AC-16, AC-27): the run, when its pointer (proc.processing_run.job_id) names another
 * job, or none; undefined when this job owns it (or no such run is there). Read in the caller's
 * transaction, after its authority check and under the account lock, with the run row locked, so
 * it is ordered with every pointer write (lock order job, account, run). It asks for a reason to
 * refuse: a row is returned only when its pointer is not this job's id; a null pointer is never
 * this job's.
 */
async function runOwnedByAnother(
  tx: Tx,
  runId: string,
  jobId: string,
): Promise<{ kind: string } | undefined> {
  return tx
    .selectFrom("proc.processing_run")
    .select("kind")
    .where("id", "=", runId)
    .where(sql<boolean>`job_id is distinct from ${jobId}`)
    .forUpdate()
    .executeTakeFirst();
}
/**
 * P12-01 (AC-16, AC-27): the stand-aside a job that does not own its run throws. A class run's job
 * logs its one line here and ends through failRun's quiet `JobCancelled` path; an auxiliary job's
 * handler logs its own line (voice-jobs.ts failOwnedAuxiliaryRun) on a retryable ProviderError
 * with RUN_NOT_OWNED_CODE.
 */
function runNotOwned(
  job: Partial<Pick<JobContext, "job" | "log">>,
  kind: string | undefined,
  reason: "live_run" | "response",
): Error {
  if (kind === "auxiliary") return new ProviderError(RUN_NOT_OWNED_CODE, true, false);
  logRunNotOwner(job, "not_owner", reason);
  return new RunNotOwned();
}
/**
 * P12-01 (AC-27): a valid response or failure of a responder that no longer owns its run, after
 * its accounting committed. Carried out of providerStep's own failure path (so the attempt is not
 * recorded a second time) and then thrown to the caller as the stand-aside of `runNotOwned`.
 */
class ResponseNotOwned extends Error {
  constructor(readonly kind: string | undefined) {
    super("response not owned");
    this.name = "ResponseNotOwned";
  }
}

/**
 * P12-01 (AC-31, AC-32): whether the error is a stand-aside or a cancellation (`JobCancelled`, which
 * includes `JobLeaseLost` and `RunNotOwned`, or an auxiliary job's RUN_NOT_OWNED_CODE). Such an
 * error passes every recovery catch untouched: no fallback, no failure mark, no other write.
 */
export function isStandAside(error: unknown): boolean {
  return (
    error instanceof JobCancelled ||
    (error instanceof ProviderError && error.code === RUN_NOT_OWNED_CODE)
  );
}

/**
 * The one stand-aside line of a class job's voice write refused by writeAsRunOwner, kept until the
 * refusal reaches the handler: an acoustic check beside the lesson may be refused after the lesson's
 * own response already stood aside (and logged), and only waited for (settled) then; so the line is
 * written only where the refusal itself ends the handler (reportStandAside), once per stop.
 */
const pendingStandAside = new WeakMap<object, () => void>();
/** Writes the pending stand-aside line of a refused voice write, once; any other error: nothing. */
export function reportStandAside(error: unknown): void {
  if (typeof error !== "object" || error === null) return;
  const report = pendingStandAside.get(error);
  if (!report) return;
  pendingStandAside.delete(error);
  report();
}
/**
 * P12-01 (AC-41, AC-43): the stand-aside of an auxiliary job's voice write refused by
 * writeAsRunOwner, before the job reached its continuation. Its origin is the refused write, not a
 * provider step (the start guard of a new attempt or a refused response, `runNotOwned`) and not a
 * real error; so the handler records it as `pointer_moved`/`continue` (voice-jobs.ts), once, and
 * writes nothing else. It is still the retryable ProviderError with RUN_NOT_OWNED_CODE, so every
 * recovery catch on its way passes it on as a stand-aside (isStandAside): no fallback, mark or read.
 */
class AuxiliaryWriteNotOwned extends ProviderError {
  constructor() {
    super(RUN_NOT_OWNED_CODE, true, false);
    this.name = "AuxiliaryWriteNotOwned";
  }
}
/** Whether the error is an auxiliary job's refused voice write (AC-41); never any other refusal. */
export function isRefusedAuxiliaryWrite(error: unknown): boolean {
  return error instanceof AuxiliaryWriteNotOwned;
}
/** Thrown inside writeAsRunOwner's transaction so that it rolls back; never leaves this file. */
class WriteNotOwned extends Error {
  constructor(readonly kind: string | undefined) {
    super("write not owned");
    this.name = "WriteNotOwned";
  }
}

/** The Job authority a voice write runs under (P12-01 AC-35): the job's claim and its log. */
export type VoiceWriteJob = Pick<JobContext, "lease"> & Partial<Pick<JobContext, "job" | "log">>;

/**
 * P12-01 (AC-31, AC-32, AC-35): the write boundary of a voice analysis made on a job's behalf (its
 * save and relink, its failure mark). Building the input that carries `job` runs nothing; the
 * checks run here, when the write is made, in the transaction that writes, and `effect` gets that
 * same transaction (voiceTransaction reuses a transaction it is given), so the analysis' insert and
 * the class relink happen under the same locks. Three cases:
 * 1. A job with a lease: always the real checks, whatever else the context carries: its claim is
 *    valid (ADR-0004 rule 4; the job row locked first), then the account lock, then the run row
 *    locked and its pointer equal to this claim's job. Both conditions are needed: a valid claim of
 *    a job the run does not name is no ownership, and a run that is missing or whose pointer is
 *    null is no proven ownership. Lock order job, account, run, as liveRun; the account lock the
 *    effect takes again is already held.
 * 2. A job without a lease that carries PLT's existing hand-made test mark (read only through
 *    isTestOnlyJobContext): the earlier, unchecked write, for the existing tests only. This is a test
 *    exception, no proof of authority.
 * 3. No job, or a job with neither a lease nor that mark: refused before any write (`JobLeaseLost`).
 *    A missing field never means a free API.
 * A refused claim throws `JobLeaseLost`. A valid claim of a job that does not own the run writes
 * nothing and stands aside: an auxiliary run's job gets `AuxiliaryWriteNotOwned`, the retryable
 * ProviderError with RUN_NOT_OWNED_CODE told apart by its origin (its handler logs its one
 * `pointer_moved`/`continue` line, voice-jobs.ts; AC-41, AC-43); a class run's job gets
 * `RunNotOwned`, whose one line is written by reportStandAside.
 */
export async function writeAsRunOwner<T>(
  db: Database,
  ctx: LearnerContext,
  runId: string,
  job: unknown,
  effect: (db: Database | Tx) => Promise<T>,
): Promise<T> {
  const claim =
    typeof job === "object" && job !== null ? (job as Partial<VoiceWriteJob>) : undefined;
  if (claim !== undefined && claim.lease === undefined && isTestOnlyJobContext(claim))
    return effect(db);
  try {
    return await db.transaction().execute(async (tx) => {
      // No job, no lease, a malformed or a void claim: refused here, before any write.
      await assertJobAuthority(tx, claim?.lease);
      await lockAccount(tx, ctx.userId);
      const run = await tx
        .selectFrom("proc.processing_run")
        .select(["kind", "job_id"])
        .where("id", "=", runId)
        .where("user_id", "=", ctx.userId)
        .forUpdate()
        .executeTakeFirst();
      if (!run || run.job_id === null || run.job_id !== claim?.lease?.id)
        throw new WriteNotOwned(run?.kind);
      return effect(tx);
    });
  } catch (error) {
    if (!(error instanceof WriteNotOwned)) throw error;
    if (error.kind === "auxiliary") throw new AuxiliaryWriteNotOwned();
    const refused = new RunNotOwned();
    pendingStandAside.set(refused, () => logRunNotOwner(claim ?? {}, "not_owner", "write"));
    throw refused;
  }
}

/**
 * The run, locked under its owner's account, while it is still queued or processing. Given the
 * job it runs for, the job's authority is checked first in the same transaction
 * (assertWriteAuthority), so a worker whose claim is void writes nothing under this lock.
 *
 * P12-01 (C11-77; AC-15 to AC-17, owner answer to E553): with a claim, the job must also own the
 * run: its pointer names this job. Both conditions are checked here, in the transaction that then
 * writes, in the lock order job, account, run. A job with a valid claim that does not own the run
 * stands aside before any write of its own: no pointer, no new provider attempt, no close of an
 * unresolved attempt's hold (beginProviderAttempt), no result, and the run is not failed. This is
 * the one guard of every caller: the processing stages, checkpointAndContinue, and every provider
 * step of the three job kinds (proc.process, proc.capture_transcription, proc.voice_analysis). A
 * hand-made test context without a lease (PLT's explicit test-only mark) keeps the earlier
 * behaviour, as assertWriteAuthority does.
 */
export async function liveRun(
  tx: Tx,
  ctx: LearnerContext,
  id: string,
  job?: Pick<JobContext, "lease"> & Partial<Pick<JobContext, "job" | "log">>,
) {
  await assertWriteAuthority(tx, job);
  await lockAccount(tx, ctx.userId);
  const run = await ownedRun(tx, ctx, id, true);
  if (!["queued", "processing"].includes(run.state)) throw new JobCancelled();
  if (job?.lease !== undefined && (await runOwnedByAnother(tx, run.id, job.lease.id)))
    throw runNotOwned(job, run.kind, "live_run");
  await assertSessionOwner(tx, ctx, run.session_id);
  return run;
}
const undispatchedProviderErrors = new Set([
  "provider_request_too_large",
  "provider_input_too_large",
  "provider_bounded_images_unsupported",
  "provider_url_invalid",
  "provider_request_schema_too_complex",
]);
const knowledgeGenerationSteps = [
  "knowledge",
  "knowledge:compact",
  "knowledge:repair",
  "knowledge:study-repair",
  "knowledge:repair-language",
];
export async function cached<T>(
  db: Database | Tx,
  runId: string,
  step: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const row = await db
    .selectFrom("proc.run_step")
    .select("output")
    .where("run_id", "=", runId)
    .where("step", "=", step)
    .executeTakeFirst();
  return row ? schema.parse(row.output) : null;
}
export async function saveStep(tx: Tx, runId: string, step: string, output: unknown, now: Date) {
  await tx
    .insertInto("proc.run_step")
    .values({ run_id: runId, step, output: JSON.stringify(output), completed_at: now })
    .onConflict((oc) => oc.columns(["run_id", "step"]).doNothing())
    .execute();
}
/** One read for many checkpoints, e.g. every transcribed chunk of a long class. */
export async function completedSteps(
  db: Database,
  runId: string,
  steps: readonly string[],
): Promise<Set<string>> {
  if (!steps.length) return new Set();
  const rows = await db
    .selectFrom("proc.run_step")
    .select("step")
    .where("run_id", "=", runId)
    .where("step", "in", [...steps])
    .execute();
  return new Set(rows.map((row) => row.step));
}

/** QUA-01: one paid provider call of a run step, as providerStep's helpers share it. */
interface ProviderCall<T> {
  job: JobContext;
  ctx: LearnerContext;
  runId: string;
  step: string;
  model: string;
  provider: AiProvider;
  schema: z.ZodType<T>;
  maximumMicros: number;
}
type ProviderAttempt = Selectable<DB["proc.provider_attempt"]>;
/** Which estimate rates price a step's usage when the provider reports no cost. */
function usageKind(step: string) {
  return step.startsWith("stt:")
    ? "transcription"
    : step.startsWith("vision:")
      ? "vision"
      : step === "speech"
        ? "tts"
        : "generation";
}
/**
 * The estimated cost of usage without an actual one, at the rates the attempt started with.
 * P5-02 (P4-04 nit): an estimate above the step's hold (`maximumMicros`) is recorded as it is,
 * never clamped, so the recorded cost is not understated; it is only logged, with numbers and
 * identifiers, never user text: `measured` is the estimate and `hold_micros` the hold, both in
 * micros (P6-03).
 */
function estimatedAttemptCost<T>(
  call: ProviderCall<T>,
  attempt: ProviderAttempt,
  model: string,
  usage: ProviderResult<unknown>["usage"],
) {
  const { job, step, maximumMicros } = call;
  const estimate =
    (attempt.estimate_rates
      ? estimatedUsageCost(
          estimateRatesSchema.parse(attempt.estimate_rates),
          model,
          usage,
          usageKind(step),
        )
      : null) ?? maximumMicros;
  if (estimate > maximumMicros)
    job.log?.("warn", "provider_estimate_above_hold", {
      module: "proc",
      job_id: job.job.id,
      attempt: job.job.attempt,
      kind: usageKind(step),
      measured: estimate,
      hold_micros: maximumMicros,
    });
  return estimate;
}
/** The step's latest attempt, read under the account lock of the dispatch transaction. */
async function latestAttempt<T>(tx: Tx, call: ProviderCall<T>) {
  return tx
    .selectFrom("proc.provider_attempt")
    .selectAll()
    .where("run_id", "=", call.runId)
    .where("step", "=", call.step)
    .orderBy("attempt", "desc")
    .executeTakeFirst();
}
/**
 * P9-05 (C9-1, C9-2, C8-3; E215-R): the hold of an attempt whose provider outcome is unknown,
 * left started by a stopped job or answered with an uncertain result, closes at the hold's own
 * maximum, the conservative cost, once (a hold already closed is left as it is). The attempt
 * itself is not touched here: it stays started or uncertain, so every retry guard still reads it
 * as an unknown outcome awaiting operator review. Nothing here calls the provider again or
 * schedules a retry. The cost row takes the hold's own currency, so a currency setting changed
 * since the hold was taken still closes it (P10-02, C9-11).
 */
async function closeHoldAtMaximum<T>(tx: Tx, call: ProviderCall<T>, attempt: ProviderAttempt) {
  const { job, ctx, runId, provider } = call;
  await finishProviderStep(
    tx,
    ctx,
    attempt.hold_id,
    {
      operationKey: attempt.operation_key,
      provider: attempt.provider,
      model: attempt.model,
      currency: provider.settings.currency,
      actualMicros: null,
      estimatedMicros: "hold_maximum",
      priceVersion: attempt.estimate_price_version ?? provider.settings.priceVersion,
      usage: {},
      runId,
      attemptId: attempt.id,
    },
    job.now(),
  );
}
/**
 * QUA-01: the guards that share the account lock and the transaction that inserts the next
 * attempt, for a step whose latest attempt (`previous`) is resolved.
 */
async function assertAttemptAllowed<T>(
  tx: Tx,
  call: ProviderCall<T>,
  previous: ProviderAttempt | undefined,
  singleResponse: boolean | undefined,
) {
  const { runId, step, model, provider } = call;
  if (singleResponse && previous) {
    const attempts = await tx
      .selectFrom("proc.provider_attempt")
      .select(["state", "error_code"])
      .where("run_id", "=", runId)
      .where("step", "=", step)
      .execute();
    // This guard shares the account lock and transaction that inserts the next attempt.
    // A reclaimed worker cannot pass a preflight then rebill after another worker records
    // its paid invalid response. Definite HTTP refusals alone can be attempted again.
    const response = attempts.find(
      (entry) =>
        entry.state !== "failed" || !/^provider_http_[45]\d\d$/.test(entry.error_code ?? ""),
    );
    if (response)
      throw new ProviderError(
        response.error_code ?? "provider_response_already_recorded",
        false,
        false,
      );
  }
  // Content-contract lessons have at most two generation dispatches per run, whichever steps
  // used them. This also covers a retried job after a paid response whose commit failed.
  if (
    usesContentKnowledgeContract(provider.settings, model) &&
    knowledgeGenerationSteps.includes(step)
  ) {
    const attempts = await tx
      .selectFrom("proc.provider_attempt")
      .select(["state", "error_code"])
      .where("run_id", "=", runId)
      .where("step", "in", knowledgeGenerationSteps)
      .execute();
    // A known HTTP 4xx or local request refusal never generated a lesson; all else counts.
    const generations = attempts.filter(
      (entry) =>
        entry.state !== "failed" ||
        !(
          /^provider_http_4\d\d$/.test(entry.error_code ?? "") ||
          undispatchedProviderErrors.has(entry.error_code ?? "")
        ),
    );
    if (generations.length >= 2)
      throw errors.validationFailed({ output: ["knowledge_repair_exhausted"] });
  }
  // Each bounded correction has one paid dispatch, including known failed responses.
  if (
    [
      "knowledge:repair",
      "knowledge:repair-language",
      "knowledge:study-repair",
      "knowledge:compact",
    ].includes(step) &&
    previous
  )
    throw errors.validationFailed({ output: ["knowledge_repair_exhausted"] });
}
/**
 * QUA-01: the dispatch transaction. A concurrent single response is reused; an unresolved latest
 * attempt keeps its state, has its hold closed at its maximum cost and is reported, never
 * dispatched again (P9-05); otherwise the next attempt and its maximum cost hold are committed
 * before any dispatch.
 */
async function beginProviderAttempt<T>(
  call: ProviderCall<T>,
  estimateSchedule: Awaited<ReturnType<typeof readEstimateRates>>,
  singleResponse: boolean | undefined,
): Promise<{ cachedOutput: T } | { unresolved: ProviderError } | ProviderAttempt> {
  const { job, ctx, runId, step, model, provider, schema, maximumMicros } = call;
  return job.db.transaction().execute(async (tx) => {
    // ADR-0004 rule 4: the attempt, its hold and a close at the maximum only with the authority.
    // P12-01 (AC-16, F-8): and only by the run's owner; a job that does not own the run stops in
    // liveRun, before the close of another attempt's hold below and before any new attempt.
    const run = await liveRun(tx, ctx, runId, job);
    if (singleResponse) {
      // A concurrent worker may have committed its valid response after our optimistic read.
      // Reuse it under the dispatch lock, before deciding whether another response is allowed.
      const checkpoint = await cached(tx, runId, step, schema);
      if (checkpoint !== null) return { cachedOutput: checkpoint };
    }
    const previous = await latestAttempt(tx, call);
    if (previous && ["started", "uncertain"].includes(previous.state)) {
      // Committed with this transaction, so the hold closes even though the step then fails;
      // the attempt stays started or uncertain for the retry guards (E215-R).
      await closeHoldAtMaximum(tx, call, previous);
      return { unresolved: new ProviderError("provider_outcome_unresolved", false, true) };
    }
    await assertAttemptAllowed(tx, call, previous, singleResponse);
    const number = (previous?.attempt ?? 0) + 1;
    const operationKey = `${runId}:${step}:${number}`;
    const hold = await beginProviderStep(
      tx,
      ctx,
      {
        sessionId: run.session_id,
        reservationId: run.reservation_id,
        operationKey,
        maximumMicros,
        currency: provider.settings.currency,
      },
      job.now(),
    );
    return tx
      .insertInto("proc.provider_attempt")
      .values({
        run_id: runId,
        user_id: ctx.userId,
        step,
        attempt: number,
        operation_key: operationKey,
        hold_id: hold.id,
        provider: provider.name,
        model,
        estimate_rates: estimateSchedule ? JSON.stringify(estimateSchedule.rates) : null,
        estimate_price_version: estimateSchedule?.version ?? null,
        started_at: job.now(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  });
}
/**
 * P12-10 (AC-3): the one definition of the record of a hold closed at the maximum, for one attempt:
 * the attempt is unresolved (started or uncertain), its own hold is closed, and a provider cost row
 * carries its id (the quota part, closedHoldCostRecorded). All three parts of the same attempt are
 * needed. They say nothing about who closed the hold: a dispatch close (closeHoldAtMaximum) and a
 * reconciliation close (proc/maintenance.ts) leave the same record.
 */
export async function holdClosedRecord(db: Database | Tx, attemptId: string): Promise<boolean> {
  const attempt = await db
    .selectFrom("proc.provider_attempt")
    .select(["id", "state", "hold_id", "operation_key"])
    .where("id", "=", attemptId)
    .executeTakeFirst();
  if (!attempt || !["started", "uncertain"].includes(attempt.state)) return false;
  return closedHoldCostRecorded(db, {
    holdId: attempt.hold_id,
    operationKey: attempt.operation_key,
    attemptId: attempt.id,
  });
}
/**
 * P12-10 (AC-4): whether an outcome of this attempt is observed as one that came after its hold
 * was closed. Decided only from the database and the switch (AC-11), never from process memory;
 * with the switch off nothing is read, so every statement stays as before.
 */
export async function observeHoldClosedRecord(
  db: Database | Tx,
  attemptId: string,
  enabled: boolean = reconcileHoldCloseEnabled(),
): Promise<boolean> {
  if (!enabled) return false;
  return holdClosedRecord(db, attemptId);
}
/**
 * P12-10 (AC-4): the two observation lines, with the keys of provider_result_not_committed only.
 * `provider_settle_after_hold_closed`: a settle that committed on a hold already closed (no second
 * row); `provider_result_after_hold_closed`: a response or failure refused, after its rollback.
 * Observation only: a failing logger changes no result and no record.
 */
function logAfterHoldClosed<T>(
  call: ProviderCall<T>,
  attempt: ProviderAttempt,
  event: "provider_settle_after_hold_closed" | "provider_result_after_hold_closed",
  requestId: string | null | undefined,
) {
  const { job } = call;
  try {
    job.log?.("warn", event, {
      module: "proc",
      job_id: job.job.id,
      attempt: job.job.attempt,
      code:
        event === "provider_settle_after_hold_closed"
          ? "settled_after_hold_closed"
          : "refused_after_hold_closed",
      reason: attempt.operation_key,
      request_id: requestId ?? undefined,
    });
  } catch {
    // Observation only (AC-4).
  }
}
/** P12-10 (AC-4): after a refused outcome rolled back, the committed record decides the line. */
async function observeRefusedAfterHoldClosed<T>(
  call: ProviderCall<T>,
  attempt: ProviderAttempt,
  requestId: string | null | undefined,
) {
  try {
    if (await observeHoldClosedRecord(call.job.db, attempt.id))
      logAfterHoldClosed(call, attempt, "provider_result_after_hold_closed", requestId);
  } catch {
    // Observation only (AC-4): a failed read changes nothing of the refusal.
  }
}

/**
 * QUA-01: settles a valid response and saves its checkpoint in one commit. ADR-0004 rule 4
 * (P11-02, C8-6, C9-13): only with the job's authority, checked first in the same transaction.
 * A response that arrives after the claim became void commits nothing from this worker: no
 * settle, no cost row, no attempt state, no checkpoint (`JobLeaseLost`, rolled back). Ending or
 * deleting the run cancels its job, so a response that arrives after the run was cancelled or its
 * class was deleted during dispatch is refused the same way (ADR-0004 rule 5): the attempt stays
 * started and its hold stays open until category 12 reconciles it (C11-36).
 *
 * P12-01 (AC-27, R2-P1201-03): a responder with a valid claim that no longer owns the run (its
 * pointer names another job, or none) keeps the accounting of its own attempt: the settle and the
 * attempt's state commit, exactly once. In the same transaction, after that accounting and with
 * the run row locked (lock order job, account, run), the pointer is read; such a responder writes
 * no run result: no `onCommit` callback and no checkpoint. Its stand-aside reaches the caller only
 * after the commit (`notOwned`), so the caller writes nothing further.
 */
async function commitProviderOutput<T>(
  call: ProviderCall<T>,
  attempt: ProviderAttempt,
  result: ProviderResult<T>,
  output: T,
  onCommit: ((tx: Tx, output: T) => Promise<void>) | undefined,
): Promise<T> {
  const { job, ctx, runId, step, provider } = call;
  // P12-10 (AC-4): read in the transaction before the settle; the line is written after commit.
  let settledAfterHoldClosed = false;
  return job.db
    .transaction()
    .execute(async (tx): Promise<{ output: T } | { notOwned: string | undefined } | null> => {
      await assertWriteAuthority(tx, job);
      // Reached only with the authority (or PLT's test-only mark). If the run has nonetheless
      // ended, the accounting still persists here and the job then ends.
      await lockAccountForCleanup(tx, ctx.userId);
      // P12-01 (AC-33): the same attempt's response consumed again at this boundary (a replay)
      // finds the attempt already resolved by its first commit and accounts nothing twice: no
      // second settle or cost row, the attempt's record as it was. Locked in the order of
      // recordProviderFailure (job, account, attempt); a hand-made test context without a lease
      // keeps the earlier statements.
      const replayed =
        job.lease !== undefined &&
        (
          await tx
            .selectFrom("proc.provider_attempt")
            .select("state")
            .where("id", "=", attempt.id)
            .forUpdate()
            .executeTakeFirstOrThrow()
        ).state === "succeeded";
      if (!replayed) {
        settledAfterHoldClosed = await observeHoldClosedRecord(tx, attempt.id);
        await finishProviderStep(
          tx,
          ctx,
          attempt.hold_id,
          {
            operationKey: attempt.operation_key,
            provider: result.provider,
            model: result.model,
            currency: provider.settings.currency,
            actualMicros: result.actualMicros,
            estimatedMicros:
              result.actualMicros === null
                ? estimatedAttemptCost(call, attempt, result.model, result.usage)
                : null,
            priceVersion: attempt.estimate_price_version ?? provider.settings.priceVersion,
            usage: result.usage,
            runId,
            attemptId: attempt.id,
          },
          job.now(),
        );
        await tx
          .updateTable("proc.provider_attempt")
          .set({
            state: "succeeded",
            provider_request_id: result.requestId,
            finished_at: job.now(),
          })
          .where("id", "=", attempt.id)
          .execute();
      }
      const run = await ownedRun(tx, ctx, runId, true);
      if (!["queued", "processing"].includes(run.state)) return null;
      // P12-01 (AC-27): the accounting above commits; a non-owner's run result does not.
      if (job.lease !== undefined && (await runOwnedByAnother(tx, runId, job.lease.id)))
        return { notOwned: run.kind };
      try {
        await assertSessionOwner(tx, ctx, run.session_id);
      } catch (error) {
        if (error instanceof AppError && error.code === "not_found") return null;
        throw error;
      }
      await onCommit?.(tx, output);
      await saveStep(tx, runId, step, output, job.now());
      return { output };
    })
    .then((committed) => {
      if (settledAfterHoldClosed)
        logAfterHoldClosed(call, attempt, "provider_settle_after_hold_closed", result.requestId);
      if (committed === null) throw new JobCancelled();
      // Committed by now: only the accounting of the attempt; the caller stands aside.
      if ("notOwned" in committed) throw new ResponseNotOwned(committed.notOwned);
      return committed.output;
    });
}
/**
 * QUA-01: records a failed or unknown outcome once. A definite failure is settled at its
 * reported or estimated cost; an unknown one stays uncertain with its hold closed at the hold's
 * maximum (P9-05); a known invalid or truncated lesson keeps a checkpoint for its single recovery.
 * Only with the job's authority (ADR-0004 rule 4), checked first in the same transaction.
 *
 * P12-01 (AC-27): a responder with a valid claim that no longer owns the run keeps this accounting
 * of its own attempt, but writes neither knowledge checkpoint; the run's pointer is read after the
 * accounting and before them, in the same transaction, with the run row locked. Returns the run's
 * kind for such a responder, so that it stands aside after the commit instead of failing the run.
 */
async function recordProviderFailure<T>(
  call: ProviderCall<T>,
  attempt: ProviderAttempt,
  providerError: ProviderError,
  /** P12-10 (AC-4): set in the transaction when this outcome settles a hold already closed. */
  observed: { settledAfterHoldClosed: boolean } = { settledAfterHoldClosed: false },
): Promise<{ notOwned: string } | undefined> {
  const { job, ctx, runId, step, model, provider } = call;
  return job.db.transaction().execute(async (tx) => {
    await assertWriteAuthority(tx, job);
    await lockAccountForCleanup(tx, ctx.userId);
    const current = await tx
      .selectFrom("proc.provider_attempt")
      .select(["state", "provider_request_id"])
      .where("id", "=", attempt.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (current.state === "succeeded") return undefined;
    observed.settledAfterHoldClosed = await observeHoldClosedRecord(tx, attempt.id);
    if (providerError.uncertain) await closeHoldAtMaximum(tx, call, attempt);
    else
      await finishProviderStep(
        tx,
        ctx,
        attempt.hold_id,
        {
          operationKey: attempt.operation_key,
          provider: providerError.accounting?.provider ?? provider.name,
          model: providerError.accounting?.model ?? model,
          currency: provider.settings.currency,
          actualMicros:
            providerError.accounting?.actualMicros ?? (providerError.accounting ? null : 0),
          estimatedMicros:
            providerError.accounting?.actualMicros === null
              ? estimatedAttemptCost(call, attempt, model, providerError.accounting.usage)
              : null,
          priceVersion: attempt.estimate_price_version ?? provider.settings.priceVersion,
          usage: providerError.accounting?.usage ?? {},
          runId,
          attemptId: attempt.id,
        },
        job.now(),
      );
    await tx
      .updateTable("proc.provider_attempt")
      .set({
        state: providerError.uncertain ? "uncertain" : "failed",
        error_code: providerError.code,
        provider_request_id: providerError.accounting?.requestId ?? current.provider_request_id,
        finished_at: job.now(),
      })
      .where("id", "=", attempt.id)
      .execute();
    // P12-01 (AC-27): the accounting above commits; a non-owner writes no knowledge checkpoint.
    if (job.lease !== undefined) {
      const other = await runOwnedByAnother(tx, runId, job.lease.id);
      if (other) return { notOwned: other.kind };
    }
    if (
      step === "knowledge" &&
      providerError.code === "provider_output_truncated" &&
      !providerError.uncertain &&
      providerError.accounting
    ) {
      await saveStep(
        tx,
        runId,
        "knowledge:truncated",
        knowledgeTruncationSchema.parse({
          reason: "provider_output_truncated",
          attemptId: attempt.id,
        }),
        job.now(),
      );
    }
    if (
      step === "knowledge" &&
      usesContentKnowledgeContract(provider.settings, model) &&
      providerError.code === "provider_schema_invalid" &&
      !providerError.uncertain &&
      providerError.accounting
    ) {
      const detail = knowledgeRepairDetailSchema.safeParse(providerError.diagnostic);
      await saveStep(
        tx,
        runId,
        "knowledge:schema-invalid",
        knowledgeSchemaFailureSchema.parse({
          reason: "provider_schema_invalid",
          attemptId: attempt.id,
          ...(detail.success ? { detail: detail.data } : {}),
        }),
        job.now(),
      );
    }
    return undefined;
  });
}
/**
 * V3-04 (P11-02 AC-2): a provider outcome this worker could not commit because its claim was void
 * leaves a trace on the existing allow-listed log, identifiers only: the job, its attempt, the
 * attempt's operation key (`reason`) and the provider's request id (`request_id`) when there is
 * one; never the output, the usage or user data. Recovering that outcome is batch 12's (ADR-0004
 * rule 7); the attempt row stays as the current claim left it.
 */
function traceUncommittedResult<T>(
  call: ProviderCall<T>,
  attempt: ProviderAttempt,
  requestId: string | null | undefined,
) {
  const { job } = call;
  job.log?.("warn", "provider_result_not_committed", {
    module: "proc",
    job_id: job.job.id,
    attempt: job.job.attempt,
    code: "job_lease_lost",
    reason: attempt.operation_key,
    request_id: requestId ?? undefined,
  });
}
/**
 * The attempt and maximum cost hold are committed before dispatch; an unknown result is not
 * repeated; its attempt stays unresolved and its hold closes at that maximum (P9-05). Every write
 * runs only with the job's authority (ADR-0004 rule 4); a worker whose claim became void commits
 * nothing, leaves a trace (traceUncommittedResult) and stops with `JobLeaseLost`.
 *
 * P12-01 (AC-27): a responder with a valid claim that lost the run's ownership while its call was
 * in flight commits the accounting of its own attempt once and then stands aside (`runNotOwned`):
 * no result, checkpoint or callback, no failure of the run, and no further record of the attempt.
 */
export async function providerStep<T>(
  job: JobContext,
  ctx: LearnerContext,
  runId: string,
  step: string,
  model: string,
  provider: AiProvider,
  schema: z.ZodType<T>,
  effect: (operationKey: string) => Promise<ProviderResult<T>>,
  options: {
    onCommit?: (tx: Tx, output: T) => Promise<void>;
    /** Evaluations accept one response; a paid invalid result must not trigger another call. */
    singleResponse?: boolean;
  } = {},
): Promise<T> {
  const prior = await cached(job.db, runId, step, schema);
  if (prior !== null) return prior;
  const maximumMicros = maximumProviderCost(provider.settings, model);
  const estimateSchedule = await readEstimateRates(job.db);
  const call = { job, ctx, runId, step, model, provider, schema, maximumMicros };
  const attemptOrCheckpoint = await beginProviderAttempt(
    call,
    estimateSchedule,
    options.singleResponse,
  );
  if ("cachedOutput" in attemptOrCheckpoint) return attemptOrCheckpoint.cachedOutput;
  if ("unresolved" in attemptOrCheckpoint) throw attemptOrCheckpoint.unresolved;
  const attempt = attemptOrCheckpoint;
  let completedAccounting: Omit<ProviderResult<T>, "output"> | undefined;
  let requestId: string | null | undefined;
  try {
    const result = await effect(attempt.operation_key);
    const { output: _output, ...accounting } = result;
    completedAccounting = accounting;
    requestId = result.requestId;
    const parsed = schema.safeParse(result.output);
    if (!parsed.success) {
      const { output: _output, ...accounting } = result;
      throw new ProviderError("provider_schema_invalid", false, false, accounting);
    }
    return await commitProviderOutput(call, attempt, result, parsed.data, options.onCommit);
  } catch (error) {
    if (error instanceof ResponseNotOwned) throw runNotOwned(job, error.kind, "response");
    if (isJobLeaseLost(error)) {
      traceUncommittedResult(call, attempt, requestId);
      await observeRefusedAfterHoldClosed(call, attempt, requestId);
    }
    if (error instanceof JobCancelled) throw error;
    const providerError =
      error instanceof ProviderError
        ? error
        : completedAccounting
          ? new ProviderError("provider_output_commit_failed", false, false, completedAccounting)
          : new ProviderError("provider_outcome_unknown", false, true);
    requestId ??= providerError.accounting?.requestId;
    let recorded: Awaited<ReturnType<typeof recordProviderFailure>>;
    const observed = { settledAfterHoldClosed: false };
    try {
      recorded = await recordProviderFailure(call, attempt, providerError, observed);
    } catch (recordError) {
      if (isJobLeaseLost(recordError)) {
        traceUncommittedResult(call, attempt, requestId);
        await observeRefusedAfterHoldClosed(call, attempt, requestId);
      }
      throw recordError;
    }
    // P12-10 (AC-4): committed by now; the settle found its hold already closed.
    if (observed.settledAfterHoldClosed)
      logAfterHoldClosed(call, attempt, "provider_settle_after_hold_closed", requestId);
    // Committed by now: only the accounting of the attempt; the caller stands aside (AC-27).
    if (recorded) throw runNotOwned(job, recorded.notOwned, "response");
    // OPS-02: the provider's code and transport cause only, never its output (PRD-PRIV-06).
    job.log?.("warn", "provider_step_failed", {
      module: "proc",
      job_id: job.job.id,
      attempt: job.job.attempt,
      code: providerError.code,
      cause_code: providerError.causeCode,
      state: providerError.uncertain ? "uncertain" : "failed",
    });
    throw providerError;
  }
}
/**
 * Transcribes chunks a few at a time and returns how many it started. Every chunk is its own
 * paid provider step, committed before its bytes are deleted, so a retry repeats only unfinished
 * chunks. A chunk, the first included, starts only while its call can still end before the
 * runner's deadline. After a failure no new chunk starts, the calls in flight settle, and the
 * most significant failure is thrown (failureRank).
 */
export async function transcribeChunks(
  job: JobContext,
  input: {
    ctx: LearnerContext;
    runId: string;
    chunks: readonly AudioChunk[];
    provider: AiProvider;
    model: string;
    store: ObjectStore;
    concurrency: number;
  },
): Promise<number> {
  const { ctx, runId, provider, model, store } = input;
  const launchUntil = Math.min(
    job.now().getTime() + TRANSCRIPTION_LAUNCH_WINDOW_MS,
    (job.deadline?.getTime() ?? Number.POSITIVE_INFINITY) -
      effectiveProviderTimeoutMs(provider.settings, model) -
      PROVIDER_CALL_SAFETY_MS,
  );
  const queue = [...input.chunks];
  let launched = 0;
  let failure: { error: unknown } | null = null;
  const lane = async () => {
    while (!failure) {
      if (job.now().getTime() >= launchUntil) return;
      const chunk = queue.shift();
      if (!chunk) return;
      launched += 1;
      try {
        const bytes = await readOwnedObject(job.db, store, ctx, chunk.objectId);
        await providerStep(
          job,
          ctx,
          runId,
          `stt:${chunk.id}`,
          model,
          provider,
          transcriptSchema,
          (operationKey) =>
            provider.transcribe({
              operationKey,
              model,
              audio: { bytes, format: chunk.format },
              durationMs: chunk.durationMs,
              offsetMs: chunk.offsetMs,
            }),
        );
        await deleteObject(job.db, store, ctx, chunk.objectId, job.now());
      } catch (error) {
        // Another lane may have failed while this one awaited.
        const earlier = failure as { error: unknown } | null;
        if (!earlier || failureRank(error) > failureRank(earlier.error)) failure = { error };
      }
    }
  };
  const lanes = Math.max(1, Math.min(Math.floor(input.concurrency), input.chunks.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  if (failure) throw (failure as { error: unknown }).error;
  return launched;
}
/** Thrown inside checkpointAndContinue's transaction so that all of it rolls back; never leaves. */
class ContinuationStandAside extends Error {
  constructor(readonly code: "continuation_exists" | "pointer_moved") {
    super(code);
    this.name = "ContinuationStandAside";
  }
}
/**
 * The run goes on in a fresh job. P12-01 (C11-77, AC-15; owner answer to E553): in one
 * transaction, after the job's authority and its ownership of the run (liveRun): the next job is
 * created and the pointer moves from this job to that one, and only from this job (a conditional
 * write). When the next job already exists (this job continued before and was claimed again, so
 * the enqueue finds its singleton key and returns null) or the conditional write changes no row,
 * all of it rolls back: no next job, the pointer as it was, never null. The job then stands aside
 * with one log line and returns; its caller ends the handler as before. A job that does not own the
 * run is refused by liveRun (RunNotOwned). A hand-made test context without a lease keeps the
 * earlier, unconditional pointer write, but never writes a null one.
 */
export async function checkpointAndContinue(
  job: JobContext,
  ctx: LearnerContext,
  runId: string,
  definition: JobDefinition<{ runId: string; userId: string }>,
  delaySeconds = 0,
) {
  try {
    await job.db.transaction().execute(async (tx) => {
      // ADR-0004 rule 4: the next job is dispatched only with this job's authority.
      await liveRun(tx, ctx, runId, job);
      const id = await enqueueJob(tx, definition, {
        payload: { runId, userId: ctx.userId },
        singletonKey: `${runId}:${job.job.id}`,
        now: job.now(),
        ...(delaySeconds ? { runAt: new Date(job.now().getTime() + delaySeconds * 1000) } : {}),
        defaults: readPltSettings().jobs,
      });
      if (id === null) throw new ContinuationStandAside("continuation_exists");
      const moved = await tx
        .updateTable("proc.processing_run")
        .set({ state: "processing", job_id: id, updated_at: job.now() })
        .where("id", "=", runId)
        .$if(job.lease !== undefined, (query) => query.where("job_id", "=", job.job.id))
        .executeTakeFirst();
      if (Number(moved.numUpdatedRows) !== 1) throw new ContinuationStandAside("pointer_moved");
    });
  } catch (error) {
    if (!(error instanceof ContinuationStandAside)) throw error;
    logRunNotOwner(job, error.code, "continue", definition.kind);
  }
}
export function withinSelection(source: RunSource): RunSource {
  if (!source.ranges.length) return source;
  const units = source.units.filter((unit) =>
    source.ranges.some((range) =>
      unit.kind === "page"
        ? unit.start >= range.start && unit.start <= range.end
        : unit.kind === "time"
          ? unit.start >= range.start && (unit.end ?? unit.start) <= range.end
          : true,
    ),
  );
  const blocks = source.blocks.filter((block) => units.some((unit) => unit.id === block.unitId));
  return { ...source, units, blocks };
}
export async function storeExtraction(
  job: JobContext,
  ctx: LearnerContext,
  runId: string,
  source: RunSource,
  content: Pick<z.infer<typeof sourceContentSchema>, "units" | "blocks">,
  settings: Record<string, unknown>,
): Promise<RunSource> {
  return job.db.transaction().execute(async (tx) => {
    // ADR-0004 rule 4: the content version and its checkpoint only with this job's authority.
    await liveRun(tx, ctx, runId, job);
    const contentVersionId = await appendContentVersion(
      tx,
      ctx,
      source.sourceId,
      {
        ...content,
        schemaVersion: "1",
        provenance: "machine_extraction",
        originKey: `processing:${runId}:${source.sourceId}`,
        settings: { ...settings, ranges: source.ranges },
      },
      job.now(),
    );
    const updated = {
      ...source,
      role: automaticSourceRole(source.kind, settings.sourceClassification),
      contentVersionId,
      ...content,
    };
    await saveStep(tx, runId, `source:${source.sourceId}`, updated, job.now());
    return updated;
  });
}
