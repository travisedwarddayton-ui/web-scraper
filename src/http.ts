/**
 * HTTP layer: byte-capped streaming reads, charset detection, and retry with
 * backoff that honours Retry-After. Every failure is returned as data, never
 * thrown, so a crawl of 10k pages degrades page-by-page instead of aborting.
 */

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (compatible; OpenClawScraper/1.0; +https://docs.openclaw.ai/plugins)";

export interface FetchOptions {
  userAgent: string;
  timeoutMs: number;
  maxBytes: number;
  maxRetries: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  acceptNonHtml?: boolean;
}

export interface FetchSuccess {
  ok: true;
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  bytes: number;
  truncatedBytes: boolean;
  elapsedMs: number;
  redirected: boolean;
  attempts: number;
}

export interface FetchFailure {
  ok: false;
  url: string;
  finalUrl?: string;
  status?: number;
  error: string;
  errorKind: "http" | "network" | "timeout" | "aborted" | "content-type" | "too-large" | "invalid-url";
  elapsedMs: number;
  attempts: number;
}

export type FetchResult = FetchSuccess | FetchFailure;

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function charsetFromContentType(contentType: string): string | null {
  const match = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType);
  return match ? match[1]!.toLowerCase() : null;
}

function charsetFromMeta(head: Uint8Array): string | null {
  const probe = new TextDecoder("latin1").decode(head.subarray(0, Math.min(head.length, 4096)));
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(probe);
  if (meta) return meta[1]!.toLowerCase();
  const httpEquiv = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(probe);
  return httpEquiv ? httpEquiv[1]!.toLowerCase() : null;
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const label = charsetFromContentType(contentType) ?? charsetFromMeta(bytes) ?? "utf-8";
  for (const candidate of [label, "utf-8"]) {
    try {
      return new TextDecoder(candidate, { fatal: false }).decode(bytes);
    } catch {
      // Unknown label: fall through to utf-8.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/** Read at most maxBytes from the response body without buffering the rest. */
async function readCapped(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, truncated };
}

function isHtmlLike(contentType: string): boolean {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  return type === "" || type === "text/html" || type === "application/xhtml+xml" || type === "text/plain";
}

export function normalizeUrl(input: string): string | null {
  try {
    const url = new URL(input.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    // Collapse the empty-path form so "/" and "" dedupe to one queue entry.
    if (url.pathname === "") url.pathname = "/";
    return url.toString();
  } catch {
    return null;
  }
}

export async function fetchPage(rawUrl: string, options: FetchOptions): Promise<FetchResult> {
  const started = Date.now();
  const url = normalizeUrl(rawUrl);
  if (!url) {
    return {
      ok: false,
      url: rawUrl,
      error: `Not a valid http(s) URL: ${rawUrl}`,
      errorKind: "invalid-url",
      elapsedMs: 0,
      attempts: 0,
    };
  }

  let attempts = 0;
  let lastFailure: FetchFailure | null = null;

  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    attempts = attempt + 1;
    if (options.signal?.aborted) {
      return { ok: false, url, error: "Aborted by caller", errorKind: "aborted", elapsedMs: Date.now() - started, attempts };
    }

    const timeout = AbortSignal.timeout(options.timeoutMs);
    const composite = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;

    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: composite,
        headers: {
          "user-agent": options.userAgent,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          "accept-encoding": "gzip, deflate, br",
          ...options.headers,
        },
      });

      const contentType = response.headers.get("content-type") ?? "";

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const failure: FetchFailure = {
          ok: false,
          url,
          finalUrl: response.url || url,
          status: response.status,
          error: `HTTP ${response.status} ${response.statusText}`.trim(),
          errorKind: "http",
          elapsedMs: Date.now() - started,
          attempts,
        };
        if (RETRYABLE_STATUS.has(response.status) && attempt < options.maxRetries) {
          lastFailure = failure;
          const retryAfter = Number(response.headers.get("retry-after"));
          const backoff = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 30_000)
            : Math.min(500 * 2 ** attempt, 8_000) + Math.floor(Math.random() * 250);
          await sleep(backoff, options.signal);
          continue;
        }
        return failure;
      }

      if (!options.acceptNonHtml && !isHtmlLike(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          url,
          finalUrl: response.url || url,
          status: response.status,
          error: `Skipped non-HTML content-type: ${contentType || "unknown"}`,
          errorKind: "content-type",
          elapsedMs: Date.now() - started,
          attempts,
        };
      }

      const { bytes, truncated } = await readCapped(response, options.maxBytes);
      const finalUrl = response.url || url;
      return {
        ok: true,
        url,
        finalUrl,
        status: response.status,
        contentType,
        body: decodeBody(bytes, contentType),
        bytes: bytes.length,
        truncatedBytes: truncated,
        elapsedMs: Date.now() - started,
        redirected: normalizeUrl(finalUrl) !== url,
        attempts,
      };
    } catch (error) {
      const isAbort = error instanceof Error && error.name === "AbortError";
      const isTimeout = error instanceof Error && (error.name === "TimeoutError" || (isAbort && !options.signal?.aborted));
      const failure: FetchFailure = {
        ok: false,
        url,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        errorKind: options.signal?.aborted ? "aborted" : isTimeout ? "timeout" : "network",
        elapsedMs: Date.now() - started,
        attempts,
      };
      if (failure.errorKind === "aborted") return failure;
      if (attempt < options.maxRetries) {
        lastFailure = failure;
        await sleep(Math.min(500 * 2 ** attempt, 8_000) + Math.floor(Math.random() * 250), options.signal)
          .catch(() => undefined);
        continue;
      }
      return failure;
    }
  }

  return lastFailure ?? {
    ok: false,
    url,
    error: "Exhausted retries",
    errorKind: "network",
    elapsedMs: Date.now() - started,
    attempts,
  };
}
