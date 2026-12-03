// Neon's HTTP driver occasionally drops a request ("fetch failed", "other side
// closed"). Those are safe to retry because every page read is idempotent.
// Quota (HTTP 402) and query errors are not transient, so they fail at once.
const TRANSIENT_PATTERN = /fetch failed|other side closed|UND_ERR_SOCKET|ECONNRESET|ETIMEDOUT/i;

export function isTransientDbError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = (error as { sourceError?: unknown; cause?: unknown }).sourceError ?? error.cause;
  return TRANSIENT_PATTERN.test(error.message) || (cause !== undefined && cause !== error && isTransientDbError(cause));
}

type RetryOptions = {
  /** Total tries, including the first. */
  attempts?: number;
  /** Wait before the first retry. Each later retry doubles it. */
  delayMs?: number;
};

export async function withDbRetry<T>(run: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3;
  const delayMs = options.delayMs ?? 250;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || !isTransientDbError(error)) throw error;
      // Exponential backoff with jitter so instances that dropped together
      // do not reconnect together.
      const backoffMs = delayMs * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, backoffMs + Math.random() * delayMs));
    }
  }
}
