import { describe, expect, it, vi } from "vitest";

import { isTransientDbError, withDbRetry } from "@/lib/db/retry";

describe("isTransientDbError", () => {
  it("matches dropped connections, including a nested cause", () => {
    const nested = Object.assign(new Error("Error connecting to database"), { sourceError: new TypeError("fetch failed") });
    expect(isTransientDbError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientDbError(nested)).toBe(true);
  });

  it("ignores query errors", () => {
    expect(isTransientDbError(new Error('relation "observations" does not exist'))).toBe(false);
    expect(isTransientDbError("fetch failed")).toBe(false);
  });

  it("ignores Neon quota errors, which a retry cannot fix", () => {
    expect(isTransientDbError(new Error('Server error (HTTP status 402): {"message":"Your account or project has exceeded the quota."}'))).toBe(false);
  });
});

describe("withDbRetry", () => {
  it("retries a transient failure and returns the result", async () => {
    const run = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce("ok");
    await expect(withDbRetry(run, { delayMs: 0 })).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const run = vi.fn().mockRejectedValue(new Error("syntax error"));
    await expect(withDbRetry(run, { delayMs: 0 })).rejects.toThrow("syntax error");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("gives up after the last attempt", async () => {
    const run = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(withDbRetry(run, { attempts: 3, delayMs: 0 })).rejects.toThrow("fetch failed");
    expect(run).toHaveBeenCalledTimes(3);
  });
});
