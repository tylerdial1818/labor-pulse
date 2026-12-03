import "server-only";

import { parseFredObservationResponse, parseFredSeriesResponse } from "@/lib/fred/schemas";
import type { ParsedFredObservation } from "@/lib/fred/schemas";

const FRED_API_BASE_URL = "https://api.stlouisfed.org/fred";

type FredClientOptions = {
  apiKey?: string;
  baseUrl?: string;
  /** Seconds Next.js may cache a response. Default 0 (always fetch), which the cron ingest relies on. */
  revalidateSeconds?: number;
  /**
   * Least time between the starts of two requests from this client. Default 0.
   * The nightly refresh sets it to stay under FRED's limit of 120 requests a minute.
   */
  minRequestIntervalMs?: number;
  /** Wait before the first retry of a 429 or 5xx. Each later retry doubles it. Default 500. */
  retryBaseDelayMs?: number;
};

export type FredClient = {
  getSeries(seriesId: string): Promise<ReturnType<typeof parseFredSeriesResponse>>;
  getObservations(seriesId: string, options?: { observationStart?: string }): Promise<ParsedFredObservation[]>;
};

const MAX_ATTEMPTS = 4;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getApiKey(apiKey?: string) {
  const resolved = apiKey ?? process.env.FRED_API_KEY;

  if (!resolved) {
    throw new Error("FRED_API_KEY is required for FRED requests.");
  }

  return resolved;
}

// Spaces out request starts. Requests from one client run one after another in
// the refresh, so a single "next allowed start" time is enough.
function createRequestPacer(minIntervalMs: number) {
  let nextStartAt = 0;

  return async function waitForTurn() {
    const now = Date.now();
    const startAt = Math.max(now, nextStartAt);
    nextStartAt = startAt + minIntervalMs;

    if (startAt > now) {
      await sleep(startAt - now);
    }
  };
}

async function fetchFredJson(
  path: string,
  params: Record<string, string>,
  options: FredClientOptions,
  waitForTurn: () => Promise<void>
) {
  const url = new URL(`${options.baseUrl ?? FRED_API_BASE_URL}${path}`);
  const apiKey = getApiKey(options.apiKey);

  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("file_type", "json");

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  // FRED throttles bursts with 429s; retry transient throttling/5xx with
  // backoff, honoring the Retry-After header when provided.
  for (let attempt = 1; ; attempt += 1) {
    await waitForTurn();
    const response = await fetch(url, {
      headers: {
        accept: "application/json"
      },
      next: {
        revalidate: options.revalidateSeconds ?? 0
      }
    });

    if (response.ok) {
      return response.json() as Promise<unknown>;
    }

    const retryable = response.status === 429 || response.status >= 500;

    if (!retryable || attempt >= MAX_ATTEMPTS) {
      throw new Error(`FRED request failed with status ${response.status}.`);
    }

    const retryAfter = Number(response.headers.get("retry-after"));
    const baseDelayMs = options.retryBaseDelayMs ?? 500;
    const backoffMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : baseDelayMs * 2 ** (attempt - 1);
    await sleep(backoffMs);
  }
}

export function createFredClient(options: FredClientOptions = {}): FredClient {
  const waitForTurn = createRequestPacer(options.minRequestIntervalMs ?? 0);

  return {
    async getSeries(seriesId) {
      const payload = await fetchFredJson("/series", { series_id: seriesId }, options, waitForTurn);
      return parseFredSeriesResponse(payload);
    },
    async getObservations(seriesId, requestOptions = {}) {
      const params: Record<string, string> = {
        series_id: seriesId
      };

      if (requestOptions.observationStart) {
        params.observation_start = requestOptions.observationStart;
      }

      const payload = await fetchFredJson("/series/observations", params, options, waitForTurn);
      return parseFredObservationResponse(payload);
    }
  };
}
