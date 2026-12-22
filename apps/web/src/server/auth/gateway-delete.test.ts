import { beforeEach, describe, expect, it, vi } from "vitest";
import { supabaseAuth } from "./gateway";

// P12-12 AC-14: the Auth deletion adapter (gateway.ts, unchanged) sends the Supabase admin
// deleteUser with the user id only, so the default of its second argument (a hard delete) holds,
// and it passes a failure on instead of hiding it.

const { deleteUser, createAuthAdmin } = vi.hoisted(() => {
  const deleteUser = vi.fn();
  return { deleteUser, createAuthAdmin: vi.fn(() => ({ deleteUser })) };
});
vi.mock("./supabase", () => ({
  AUTH_TIMED_OUT: Symbol("auth-timed-out"),
  authStep: vi.fn(),
  createAuthClient: vi.fn(),
  createAuthAdmin,
}));

beforeEach(() => {
  deleteUser.mockReset();
  createAuthAdmin.mockClear();
});

describe("Supabase Auth user deletion gateway (P12-12 AC-14)", () => {
  it("gateway: deleteUser default has no second argument", async () => {
    const id = crypto.randomUUID();
    deleteUser.mockResolvedValue({ data: { user: null }, error: null });

    await expect(supabaseAuth.deleteUser(id)).resolves.toBeUndefined();
    expect(createAuthAdmin).toHaveBeenCalledTimes(1);
    expect(deleteUser).toHaveBeenCalledTimes(1);
    // Exactly one argument: no soft-delete flag is passed, so Supabase's default applies.
    expect(deleteUser.mock.calls[0]).toEqual([id]);
    expect(deleteUser.mock.calls[0]).toHaveLength(1);
  });

  it("gateway: deleteUser passes the error on", async () => {
    const id = crypto.randomUUID();
    deleteUser.mockResolvedValue({
      data: { user: null },
      error: new Error("Synthetic sensitive provider detail"),
    });
    await expect(supabaseAuth.deleteUser(id)).rejects.toThrow(/^Auth user could not be deleted$/);

    // A transport failure is not swallowed either.
    deleteUser.mockRejectedValue(new Error("Synthetic transport failure"));
    await expect(supabaseAuth.deleteUser(id)).rejects.toThrow("Synthetic transport failure");
    expect(deleteUser).toHaveBeenCalledTimes(2);
    for (const call of deleteUser.mock.calls) expect(call).toEqual([id]);
  });
});
