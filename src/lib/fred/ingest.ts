import "server-only";

import type { DbClient } from "@/lib/db/client";
import { applyFredRefresh } from "@/lib/db/queries";
import type { FredRefreshResult } from "@/lib/db/queries";
import { createFredClient } from "@/lib/fred/client";
import type { FredClient } from "@/lib/fred/client";
import { selectRefreshSeries, type FredRefreshScope } from "@/lib/fred/refresh-scope";
import type { FredRefreshSummary, RefreshAttemptSummary, RefreshStatus } from "@/server/labor-types";

// v1.6 requires at least 10 years of visible history for every metric. Pull one
// extra year so year-ago comparisons and composite windows remain available at
// the beginning of the displayed period.
const HISTORY_YEARS = 11;

// FRED allows 120 requests a minute per API key. The refresh pulls about 275
// series back to back, which went over that limit and lost a few state series
// each night: the old retries gave up after 3.5 seconds, well inside the
// one-minute window. Pace requests to about 100 a minute, and when FRED still
// says 429, wait long enough (5, 10, then 20 seconds) for the window to pass.
// Worst case, pacing alone takes 274 x 0.6 s, about 165 s, inside the cron's
// 300 s limit.
const FRED_MIN_REQUEST_INTERVAL_MS = 600;
const FRED_RETRY_BASE_DELAY_MS = 5_000;

export function createRefreshFredClient(): FredClient {
  return createFredClient({
    minRequestIntervalMs: FRED_MIN_REQUEST_INTERVAL_MS,
    retryBaseDelayMs: FRED_RETRY_BASE_DELAY_MS
  });
}

function observationStartDate(): string {
  const start = new Date();
  start.setUTCFullYear(start.getUTCFullYear() - HISTORY_YEARS);
  return start.toISOString().slice(0, 10);
}

function summarizeStatus(attempts: RefreshAttemptSummary[]): RefreshStatus {
  if (attempts.length === 0) {
    return "failed";
  }

  if (attempts.every((attempt) => attempt.status === "success")) {
    return "success";
  }

  if (attempts.some((attempt) => attempt.status === "success")) {
    return "partial";
  }

  return "failed";
}

export async function refreshFredIndicators(
  input: { db?: DbClient; fred?: FredClient; scope?: FredRefreshScope } = {}
): Promise<FredRefreshSummary> {
  void input.db;
  const startedAt = new Date().toISOString();
  const fred = input.fred ?? createRefreshFredClient();
  const observationStart = observationStartDate();

  // Fetch series one at a time. The client paces requests and retries
  // transient 429/5xx with backoff.
  const results: Array<FredRefreshResult & { observationsFetched: number }> = [];

  const uniqueRefreshSeries = selectRefreshSeries(input.scope ?? "all");

  for (const indicator of uniqueRefreshSeries) {
    const attemptStartedAt = new Date().toISOString();

    try {
      const fetched = await fred.getObservations(indicator.id, { observationStart });
      const observations = fetched.map((observation) => ({
        seriesId: indicator.id,
        geography: indicator.geography,
        date: observation.date,
        value: observation.value
      }));

      results.push({
        seriesId: indicator.id,
        observations,
        status: "success",
        message: null,
        startedAt: attemptStartedAt,
        completedAt: new Date().toISOString(),
        observationsFetched: observations.length
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown FRED refresh error.";
      console.error("FRED refresh failed", { seriesId: indicator.id, message });

      results.push({
        seriesId: indicator.id,
        observations: null,
        status: "failed",
        message,
        startedAt: attemptStartedAt,
        completedAt: new Date().toISOString(),
        observationsFetched: 0
      });
    }
  }

  // Persist all series, observations, and log entries in a single write.
  await applyFredRefresh(
    results.map((result) => ({
      seriesId: result.seriesId,
      observations: result.observations,
      status: result.status,
      message: result.message,
      startedAt: result.startedAt,
      completedAt: result.completedAt
    })),
    new Date().toISOString()
  );

  const attempts: RefreshAttemptSummary[] = results.map((result) => ({
    seriesId: result.seriesId,
    status: result.status,
    observationsFetched: result.observationsFetched,
    observationsUpserted: result.observations ? result.observations.length : 0,
    message: result.message
  }));

  return {
    source: "FRED",
    status: summarizeStatus(attempts),
    startedAt,
    completedAt: new Date().toISOString(),
    attempts
  };
}
