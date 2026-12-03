import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createFredClient } from "@/lib/fred/client";

const observationsBody = { observations: [{ date: "2026-10-01", value: "4.1" }] };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("createFredClient", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T08:00:00Z"));
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("spaces request starts by the minimum interval", async () => {
    const startedAt: number[] = [];
    fetchMock.mockImplementation(async () => {
      startedAt.push(Date.now());
      return jsonResponse(observationsBody);
    });
    const client = createFredClient({ apiKey: "test", minRequestIntervalMs: 600 });

    const run = (async () => {
      for (const id of ["TXNA", "TNNA", "UTNA"]) {
        await client.getObservations(id);
      }
    })();
    await vi.runAllTimersAsync();
    await run;

    const start = startedAt[0];
    expect(startedAt.map((time) => time - start)).toEqual([0, 600, 1200]);
  });

  it("does not wait between requests by default", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(observationsBody));
    const client = createFredClient({ apiKey: "test" });

    await client.getObservations("UNRATE");
    await client.getObservations("U6RATE");

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("waits out a 429 with the configured backoff, then succeeds", async () => {
    const startedAt: number[] = [];
    fetchMock.mockImplementation(async () => {
      startedAt.push(Date.now());
      return startedAt.length < 3 ? jsonResponse({}, 429) : jsonResponse(observationsBody);
    });
    const client = createFredClient({ apiKey: "test", retryBaseDelayMs: 5_000 });

    const result = client.getObservations("SCNA");
    await vi.runAllTimersAsync();

    await expect(result).resolves.toHaveLength(1);
    const start = startedAt[0];
    expect(startedAt.map((time) => time - start)).toEqual([0, 5_000, 15_000]);
  });

  it("gives up after the last attempt and names the status", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}, 429));
    const client = createFredClient({ apiKey: "test", retryBaseDelayMs: 10 });

    const result = client.getObservations("SDNA");
    const assertion = expect(result).rejects.toThrow("FRED request failed with status 429.");
    await vi.runAllTimersAsync();
    await assertion;

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not retry a 400", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}, 400));
    const client = createFredClient({ apiKey: "test" });

    await expect(client.getObservations("NOTASERIES")).rejects.toThrow("status 400");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
