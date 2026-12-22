import { sql } from "kysely";
import { z } from "zod";
import type { Database, Tx } from "../db";
import { canonicalJson, errors, type LearnerContext, recordAudit } from "../plt";
import { reservationIsOpen } from "./ledger";

const micros = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const costPolicySchema = z.strictObject({
  version: z.string().min(1).max(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
  killSwitch: z.boolean(),
  limits: z.strictObject({
    session: micros.positive(),
    userMonth: micros.positive(),
    systemDay: micros.positive(),
    systemMonth: micros.positive(),
  }),
});
export type CostPolicy = z.infer<typeof costPolicySchema>;

export async function configureCostPolicy(
  db: Database | Tx,
  input: CostPolicy,
  operator: { actorId: string; reason: string },
  now = new Date(),
) {
  const policy = costPolicySchema.parse(input);
  z.string().trim().min(1).max(500).parse(operator.reason);
  const write = async (tx: Tx) => {
    await sql`select pg_advisory_xact_lock(hashtext('quota.cost_policy'))`.execute(tx);
    await tx
      .insertInto("quota.cost_policy")
      .values({
        singleton: true,
        version: policy.version,
        currency: policy.currency,
        limits: JSON.stringify(policy.limits),
        kill_switch: policy.killSwitch,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column("singleton").doUpdateSet({
          version: policy.version,
          currency: policy.currency,
          limits: JSON.stringify(policy.limits),
          kill_switch: policy.killSwitch,
          updated_at: now,
        }),
      )
      .execute();
    await recordAudit(tx, {
      actorKind: "operator",
      actorId: operator.actorId,
      action: "quota.cost_policy",
      subjectType: "cost_policy",
      subjectId: policy.version,
      reason: operator.reason,
    });
  };
  if (db.isTransaction) return write(db as Tx);
  return db.transaction().execute(write);
}

export interface ProviderStep {
  sessionId: string;
  reservationId: string;
  operationKey: string;
  /** A bound from configured provider pricing; never a number supplied by a learner. */
  maximumMicros: number;
  currency: string;
}

/**
 * Spend counted against each cost limit: recorded provider costs (actual, else estimated) of this
 * month or this session, plus every open hold. PERF-04: one aggregate query instead of reading the
 * month's rows into memory. A cost with neither amount stops the check, as before.
 */
export async function spendTotals(
  tx: Tx,
  ctx: LearnerContext,
  sessionId: string,
  currency: string,
  now: Date,
): Promise<{ session: number; userMonth: number; systemDay: number; systemMonth: number }> {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const { rows } = await sql<{
    unknown: string | number;
    session: string | number;
    user_month: string | number;
    system_day: string | number;
    system_month: string | number;
  }>`
    select
      count(*) filter (where spend.amount is null) as unknown,
      coalesce(sum(spend.amount) filter (where spend.session_id = ${sessionId}), 0) as session,
      coalesce(
        sum(spend.amount) filter (where spend.created_at >= ${month} and spend.user_id = ${ctx.userId}),
        0
      ) as user_month,
      coalesce(sum(spend.amount) filter (where spend.created_at >= ${day}), 0) as system_day,
      coalesce(sum(spend.amount) filter (where spend.created_at >= ${month}), 0) as system_month
    from (
      select user_id, session_id, created_at, coalesce(amount_micros, estimated_micros) as amount
      from quota.provider_cost
      where currency = ${currency} and (created_at >= ${month} or session_id = ${sessionId})
      union all
      select user_id, session_id, created_at, maximum_micros as amount
      from quota.cost_hold
      where currency = ${currency} and closed_at is null
    ) as spend
  `.execute(tx);
  // An aggregate without grouping always answers one row.
  const row = rows[0] ?? { unknown: 0, session: 0, user_month: 0, system_day: 0, system_month: 0 };
  if (Number(row.unknown) > 0) throw errors.quotaInsufficient({ reason: "provider_cost_unknown" });
  return {
    session: Number(row.session),
    userMonth: Number(row.user_month),
    systemDay: Number(row.system_day),
    systemMonth: Number(row.system_month),
  };
}

/** Check and hold cost atomically before every external call (FR-QUOTA-009, 010). */
export async function beginProviderStep(
  tx: Tx,
  ctx: LearnerContext,
  input: ProviderStep,
  now = new Date(),
) {
  micros.parse(input.maximumMicros);
  z.string().min(8).max(200).parse(input.operationKey);
  z.uuid().parse(input.sessionId);
  await sql`select pg_advisory_xact_lock(hashtext('quota.cost_policy'))`.execute(tx);
  if (!(await reservationIsOpen(tx, ctx, input.reservationId)))
    throw errors.quotaInsufficient({ reason: "reservation_missing" });
  const stored = await tx
    .selectFrom("quota.cost_policy")
    .selectAll()
    .where("singleton", "=", true)
    .executeTakeFirst();
  if (!stored) throw errors.quotaInsufficient({ reason: "cost_policy_missing" });
  const policy = costPolicySchema.parse({
    version: stored.version,
    currency: stored.currency,
    killSwitch: stored.kill_switch,
    limits: stored.limits,
  });
  if (policy.killSwitch) throw errors.quotaInsufficient({ reason: "processing_paused" });
  if (policy.currency !== input.currency)
    throw errors.validationFailed({ currency: ["policy_mismatch"] });
  const prior = await tx
    .selectFrom("quota.cost_hold")
    .selectAll()
    .where("operation_key", "=", input.operationKey)
    .executeTakeFirst();
  if (prior) {
    if (
      prior.user_id !== ctx.userId ||
      prior.session_id !== input.sessionId ||
      prior.reservation_id !== input.reservationId ||
      Number(prior.maximum_micros) !== input.maximumMicros ||
      prior.currency !== input.currency
    )
      throw errors.idempotencyMismatch();
    return { id: prior.id, replayed: true, completed: prior.closed_at !== null };
  }
  const totals = await spendTotals(tx, ctx, input.sessionId, policy.currency, now);
  for (const scope of ["session", "userMonth", "systemDay", "systemMonth"] as const)
    if (totals[scope] + input.maximumMicros > policy.limits[scope])
      throw errors.quotaInsufficient({ reason: "cost_limit", scope });
  const row = await tx
    .insertInto("quota.cost_hold")
    .values({
      user_id: ctx.userId,
      session_id: input.sessionId,
      reservation_id: input.reservationId,
      operation_key: input.operationKey,
      maximum_micros: input.maximumMicros,
      currency: input.currency,
      created_at: now,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { id: row.id, replayed: false, completed: false };
}

export const providerUsageSchema = z.strictObject({
  inputTokens: micros.optional(),
  outputTokens: micros.optional(),
  audioSeconds: micros.optional(),
  characters: micros.optional(),
  pages: micros.optional(),
});
export interface ProviderCost {
  operationKey: string;
  provider: string;
  model: string;
  currency: string;
  actualMicros: number | null;
  /**
   * `"hold_maximum"` records the hold's own maximum: the conservative cost of an attempt whose
   * outcome is unknown, so its hold closes without understating what the provider may charge.
   * That record takes the hold's own currency; `currency` is then not compared (P10-02).
   * `actualMicros` must then be null; any measured amount is refused (P11-04).
   */
  estimatedMicros: number | null | "hold_maximum";
  priceVersion: string | null;
  usage: z.infer<typeof providerUsageSchema>;
  runId?: string;
  attemptId?: string;
}

/** A provider attempt is recorded once; no content or prompts are accepted (FR-QUOTA-008). */
export async function finishProviderStep(
  tx: Tx,
  ctx: LearnerContext,
  holdId: string,
  input: ProviderCost,
  now = new Date(),
) {
  // P12-10 (AC-4, AC-7): what is recorded, returned or refused stays as it was; the row's date is
  // the settle's own time, as before.
  await settleHold(tx, ctx, holdId, input, now, "now");
}

/**
 * The one settle of a hold, shared by finishProviderStep and closeUnownedHoldAtMaximum (P12-10
 * AC-2: no parallel path). `accountedAt` chooses the cost row's date: the settle's time (`now`), or
 * the hold's own creation (`hold_created_at`, AC-7) for a close of a hold its job no longer owns.
 * The hold's closed_at is always the real time of the close (`now`). True only when this call
 * inserted the row and closed the hold.
 */
async function settleHold(
  tx: Tx,
  ctx: LearnerContext,
  holdId: string,
  input: ProviderCost,
  now: Date,
  accountedAt: "now" | "hold_created_at",
): Promise<boolean> {
  const usage = providerUsageSchema.parse(input.usage);
  for (const value of [input.actualMicros, input.estimatedMicros])
    if (value !== null && value !== "hold_maximum") micros.parse(value);
  // P11-04 (C10-4): a close at the hold's maximum has no measured cost; refuse one before any
  // write, so it can never record a measured amount in the hold's currency unchecked.
  if (input.estimatedMicros === "hold_maximum" && input.actualMicros !== null)
    throw errors.validationFailed({ actualMicros: ["must_be_null_at_hold_maximum"] });
  z.string().min(1).max(100).parse(input.provider);
  z.string().min(1).max(200).parse(input.model);
  await sql`select pg_advisory_xact_lock(hashtext('quota.cost_policy'))`.execute(tx);
  const hold = await tx
    .selectFrom("quota.cost_hold")
    .selectAll()
    .where("id", "=", holdId)
    .where("user_id", "=", ctx.userId)
    .forUpdate()
    .executeTakeFirst();
  if (!hold) throw errors.notFound();
  const atMaximum = input.estimatedMicros === "hold_maximum";
  // P10-02 (C9-11): a close at the hold's maximum records the hold's own amount, so it takes the
  // hold's currency, not the caller's current setting; every other settle must still match it.
  if (hold.operation_key !== input.operationKey || (!atMaximum && hold.currency !== input.currency))
    throw errors.idempotencyMismatch();
  const estimatedMicros = atMaximum ? Number(hold.maximum_micros) : input.estimatedMicros;
  if (hold.closed_at) {
    // P9-05: an unknown outcome closes its hold once; a hold already closed stays as recorded.
    if (atMaximum) return false;
    const prior = await tx
      .selectFrom("quota.provider_cost")
      .selectAll()
      .where("operation_key", "=", input.operationKey)
      .executeTakeFirst();
    // P9-05: a reclaimed worker settling the same attempt after a later job closed its hold at
    // the maximum keeps that conservative record, so its paid response is not lost.
    if (
      prior &&
      input.attemptId !== undefined &&
      prior.attempt_id === input.attemptId &&
      prior.amount_micros === null &&
      prior.estimated_micros !== null &&
      Number(prior.estimated_micros) === Number(hold.maximum_micros) &&
      canonicalJson(prior.usage) === canonicalJson({})
    )
      return false;
    if (
      !prior ||
      prior.provider !== input.provider ||
      prior.model !== input.model ||
      (prior.amount_micros === null ? null : Number(prior.amount_micros)) !== input.actualMicros ||
      (prior.estimated_micros === null ? null : Number(prior.estimated_micros)) !==
        estimatedMicros ||
      prior.price_version !== input.priceVersion ||
      canonicalJson(prior.usage) !== canonicalJson(usage)
    )
      throw errors.idempotencyMismatch();
    return false;
  }
  await tx
    .insertInto("quota.provider_cost")
    .values({
      user_id: ctx.userId,
      session_id: hold.session_id,
      operation_key: input.operationKey,
      provider: input.provider,
      model: input.model,
      // Equal to `input.currency` for every settle but a close at the hold's maximum.
      currency: hold.currency,
      amount_micros: input.actualMicros,
      estimated_micros: estimatedMicros,
      price_version: input.priceVersion,
      usage: JSON.stringify(usage),
      run_id: input.runId ?? null,
      attempt_id: input.attemptId ?? null,
      // P12-10 (AC-7): the accounting date; a reconciliation close dates its row as its hold.
      created_at: accountedAt === "hold_created_at" ? hold.created_at : now,
    })
    .execute();
  if (accountedAt === "now") {
    // The statement every existing settle writes, unchanged (AC-4, AC-21).
    await tx
      .updateTable("quota.cost_hold")
      .set({ closed_at: now })
      .where("id", "=", hold.id)
      .execute();
    return true;
  }
  const closed = await tx
    .updateTable("quota.cost_hold")
    .set({ closed_at: now })
    .where("id", "=", hold.id)
    .where("closed_at", "is", null)
    .executeTakeFirst();
  // P12-10 (AC-5, AC-29): locked and read open above, so one row; zero rows is never a success,
  // and the error rolls back the cost row inserted with it.
  if (Number(closed.numUpdatedRows) !== 1) throw new Error("cost hold close updated no row");
  return true;
}

/** What a reconciliation close records of the attempt whose hold it closes (P12-10 AC-2). */
export interface UnownedHoldClose {
  operationKey: string;
  provider: string;
  model: string;
  priceVersion: string | null;
  runId: string;
  attemptId: string;
}

/**
 * P12-10 (AC-2, AC-7; ADR-0004 rule 7): closes the open hold of a provider attempt whose job no
 * longer owns it, at the hold's own maximum and currency, through the same settle as every other
 * close at the maximum (settleHold). The cost row is dated as the hold (`created_at`), so it lands
 * in the hold's own day and month; the hold's closed_at is the real time of the close (`now`).
 * The caller has checked its job's authority and the attempt in this same transaction. True only
 * when this call wrote the one row and closed the hold; a hold already closed changes nothing.
 */
export async function closeUnownedHoldAtMaximum(
  tx: Tx,
  ctx: LearnerContext,
  holdId: string,
  input: UnownedHoldClose,
  now: Date,
): Promise<boolean> {
  return settleHold(
    tx,
    ctx,
    holdId,
    {
      operationKey: input.operationKey,
      provider: input.provider,
      model: input.model,
      // Not compared and not recorded at the maximum: the row takes the hold's own currency.
      currency: "XXX",
      actualMicros: null,
      estimatedMicros: "hold_maximum",
      priceVersion: input.priceVersion,
      usage: {},
      runId: input.runId,
      attemptId: input.attemptId,
    },
    now,
    "hold_created_at",
  );
}

/**
 * P12-10 (AC-3): the quota part of the record of a hold closed at the maximum: the attempt's hold
 * (`holdId`, with the attempt's operation key) is closed and a provider cost row carries the
 * attempt's id. The attempt part (started or uncertain) is PROC's; the two together are the one
 * definition (proc/steps/runtime.ts holdClosedRecord). Neither part says who closed the hold.
 */
export async function closedHoldCostRecorded(
  db: Database | Tx,
  input: { holdId: string; operationKey: string; attemptId: string },
): Promise<boolean> {
  const row = await db
    .selectFrom("quota.cost_hold as hold")
    .innerJoin("quota.provider_cost as cost", "cost.operation_key", "hold.operation_key")
    .select("cost.id")
    .where("hold.id", "=", input.holdId)
    .where("hold.operation_key", "=", input.operationKey)
    .where("hold.closed_at", "is not", null)
    .where("cost.attempt_id", "=", input.attemptId)
    .executeTakeFirst();
  return row !== undefined;
}

/** P12-10 (AC-22): which of these holds are still open; read only, for the shared selection. */
export async function openHoldIds(
  db: Database | Tx,
  holdIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(holdIds)];
  if (!ids.length) return new Set();
  const rows = await db
    .selectFrom("quota.cost_hold")
    .select("id")
    .where("id", "in", ids)
    .where("closed_at", "is", null)
    .execute();
  return new Set(rows.map((row) => row.id));
}
