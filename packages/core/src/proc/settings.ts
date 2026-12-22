/**
 * P12-10 (AC-11): the switch of the hold close in reconciliation. Only the exact value `on` turns it
 * on; an absent variable, an empty string and every other value keep it off. This is the one place
 * in core that reads the variable, and it reads no other value. A changed value takes effect only in
 * a new deployment. Operator sheet: docs/runbooks/RECONCILE_UNOWNED_HOLDS.md.
 */
export const RECONCILE_HOLD_CLOSE_VARIABLE = "RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS";

/** Whether reconciliation closes holds of unowned provider attempts (off unless exactly `on`). */
export function reconcileHoldCloseEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[RECONCILE_HOLD_CLOSE_VARIABLE] === "on";
}
