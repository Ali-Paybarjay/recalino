import { expect, it } from "vitest";
import { RECONCILE_HOLD_CLOSE_VARIABLE, reconcileHoldCloseEnabled } from "./settings";

// P12-10 (AC-11): the value is given only as the injected environment; process.env is not written.
it("names the one variable of the switch", () => {
  expect(RECONCILE_HOLD_CLOSE_VARIABLE).toBe("RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS");
});

it("is on only for the exact value on", () => {
  expect(reconcileHoldCloseEnabled({ RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: "on" })).toBe(true);
});

it("is off without the variable", () => {
  expect(reconcileHoldCloseEnabled({})).toBe(false);
  expect(reconcileHoldCloseEnabled({ RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: undefined })).toBe(
    false,
  );
});

it.each(["", "ON", "On", "1", "true", "yes", " on", "on ", "off", "enabled"])(
  "is off for %j",
  (value) => {
    expect(reconcileHoldCloseEnabled({ RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: value })).toBe(
      false,
    );
  },
);

it("reads no other variable", () => {
  expect(
    reconcileHoldCloseEnabled({
      RECALINO_RECONCILE_CLOSE_UNOWNED_HOLDS: "off",
      RECONCILE_CLOSE_UNOWNED_HOLDS: "on",
      recalino_reconcile_close_unowned_holds: "on",
    }),
  ).toBe(false);
});
