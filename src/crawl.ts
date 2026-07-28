/**
 * Breadth-first, politeness-aware crawler.
 *
 * Design constraints that matter at scale:
 *  - bounded memory: only the frontier + a URL-hash set are retained; page
 *    bodies are streamed to disk when an output file is requested,
 *  - bounded output: the tool return value is summaries, never N page bodies,
 *  - idempotent: same seed + same limits => same visited set and same file,
 *  - per-origin serialization so concurrency never bursts a single host.
 */

import { appendFile, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";

import { extractFields, extractPage, type ExtractedPage, type FieldSpec } from "./extract.js";
import { fetchPage, normalizeUrl, type FetchOptions } from "./http.js";
import { parseHtml } from "./html.js";
import { getRobotsPolicy, isAllowed, type RobotsPolicy } from "./robots.js";

const SKIP_EXTENSIONS = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "svg", "ico", "bmp", "tiff", "avif",
  "mp4", "webm", "avi", "mov", "mkv", "mp3", "wav", "ogg", "flac", "m4a",
  "zip", "gz", "tar", "bz2", "7z", "rar", "dmg", "exe", "msi", "apk", "deb",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods",
  "css", "js", "mjs", "map", "woff", "woff2", "ttf", "eot", "rss", "atom",
]);

const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|gbraid$|wbraid$|msclkid$|mc_cid$|mc_eid$|igshid$|ref_src$)/i;

export interface CrawlScope {
  /** "origin" = scheme+host+port, "host" = same hostname, "domain" = registrable-ish suffix match. */
  scope: "origin" | "host" | "domain";
  /** Restrict to URLs under the seed's path prefix. */
  stayUnderPath: boolean;
  allowedHosts: string[];
  includePatterns: RegExp[];
  excludePatterns: RegExp[];
}

export interface CrawlLimits {
  maxPages: number;
  maxDepth: number;
  concurrency: number;
  delayMs: number;
  respectRobots: boolean;
}

export interface PageResult {
  url: string;
  finalUrl?: string;
  depth: number;
  status?: number;
  ok: boolean;
  title?: string;
  description?: string;
  contentChars?: number;
  content?: string;
  fields?: Record<string, string | string[] | null>;
  links?: number;
  likelyJsRendered?: boolean;
  error?: string;
  errorKind?: string;
  elapsedMs: number;
  fetchedAt: string;
}

export interface CrawlOutcome {
  seed: string;
  pages: PageResult[];
  stats: {
    requested: number;
    fetched: number;
    failed: number;
    skippedByRobots: number;
    skippedByScope: number;
    skippedByPattern: number;
    discovered: number;
    durationMs: number;
    stopReason: "complete" | "max-pages" | "aborted" | "max-duration";
  };
  robots: { checked: boolean; crawlDelayMs: number | null; sitemaps: string[]; error?: string };
  outputPath?: string;
  outputLines?: number;
}

export interface CrawlRequest {
  seedUrl: string;
  fetchOptions: FetchOptions;
  limits: CrawlLimits;
  scope: CrawlScope;
  extract: {
    mode: "readable" | "full" | "none";
    maxChars: number;
    includeContentInResult: boolean;
    includeImages: boolean;
    includeTables: boolean;
    fields: FieldSpec[];
  };
  outputPath?: string;
  maxDurationMs?: number;
}

/** Strip fragments and tracking params so the same page is not fetched twice. */
export function canonicalizeForDedupe(rawUrl: string): string | null {
  const normalized = normalizeUrl(rawUrl);
  if (!normalized) return null;
  const url = new URL(normalized);
  const keys = [...url.searchParams.keys()];
  for (const key of keys) {
    if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
  url.username = "";
  url.password = "";
  return url.toString();
}

function extensionOf(url: URL): string {
  const last = url.pathname.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot === -1 ? "" : last.slice(dot + 1).toLowerCase();
}

function registrableSuffix(hostname: string): string {
  const parts = hostname.split(".");
  return parts.length <= 2 ? hostname : parts.slice(-2).join(".");
}

export function inScope(candidate: string, seed: string, scope: CrawlScope): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(candidate);
    base = new URL(seed);
  } catch {
    return false;
  }

  if (scope.allowedHosts.length > 0) {
    const allowed = scope.allowedHosts.some(
      (host) => target.hostname === host.toLowerCase() || target.hostname.endsWith(`.${host.toLowerCase()}`),
    );
    if (!allowed) return false;
  } else {
    switch (scope.scope) {
      case "origin":
        if (target.origin !== base.origin) return false;
        break;
      case "host":
        if (target.hostname !== base.hostname) return false;
        break;
      case "domain":
        if (registrableSuffix(target.hostname) !== registrableSuffix(base.hostname)) return false;
        break;
    }
  }

  if (scope.stayUnderPath) {
    const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1)}`;
    if (!target.pathname.startsWith(basePath)) return false;
  }

  return true;
}

/** Serializes requests per origin and enforces a minimum gap between them. */
class HostScheduler {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly delayMs: number) {}

  run<T>(origin: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(origin) ?? Promise.resolve();
    const scheduled = previous.then(async () => {
      if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    });
    this.chains.set(
      origin,
      scheduled.then(
        () => undefined,
        () => undefined,
      ),
    );
    return scheduled.then(task);
  }
}

export async function crawl(request: CrawlRequest): Promise<CrawlOutcome> {
  const started = Date.now();
  const seed = canonicalizeForDedupe(request.seedUrl);
  if (!seed) throw new Error(`Not a valid http(s) URL: ${request.seedUrl}`);

  const { limits, scope, extract, fetchOptions } = request;
  const signal = fetchOptions.signal;

  const stats: CrawlOutcome["stats"] = {
    requested: 0,
    fetched: 0,
    failed: 0,
    skippedByRobots: 0,
    skippedByScope: 0,
    skippedByPattern: 0,
    discovered: 0,
    durationMs: 0,
    stopReason: "complete",
  };

  let robotsPolicy: RobotsPolicy | null = null;
  if (limits.respectRobots) {
    robotsPolicy = await getRobotsPolicy(seed, fetchOptions);
  }

  const effectiveDelay = Math.max(limits.delayMs, robotsPolicy?.crawlDelayMs ?? 0);
  const scheduler = new HostScheduler(effectiveDelay);

  const seen = new Set<string>([seed]);
  let frontier: Array<{ url: string; depth: number }> = [{ url: seed, depth: 0 }];
  const pages: PageResult[] = [];

  let outputLines = 0;
  const outputPath = request.outputPath;
  if (outputPath) {
    await mkdir(dirname(outputPath), { recursive: true });
    // Truncate so a re-run of the same crawl replaces, never appends.
    await rm(outputPath, { force: true });
  }

  const writeRecord = async (record: unknown): Promise<void> => {
    if (!outputPath) return;
    await appendFile(outputPath, `${JSON.stringify(record)}\n`, "utf8");
    outputLines += 1;
  };

  const visit = async (item: { url: string; depth: number }): Promise<Array<{ url: string; depth: number }>> => {
    const origin = new URL(item.url).origin;
    stats.requested += 1;
    const result = await scheduler.run(origin, () => fetchPage(item.url, fetchOptions));
    const fetchedAt = new Date().toISOString();

    if (!result.ok) {
      stats.failed += 1;
      const record: PageResult = {
        url: item.url,
        finalUrl: result.finalUrl,
        depth: item.depth,
        status: result.status,
        ok: false,
        error: result.error,
        errorKind: result.errorKind,
        elapsedMs: result.elapsedMs,
        fetchedAt,
      };
      pages.push(record);
      await writeRecord(record);
      return [];
    }

    stats.fetched += 1;
    const document = parseHtml(result.body);
    const extracted: ExtractedPage = extractPage(document, {
      baseUrl: result.finalUrl,
      mode: extract.mode,
      maxChars: extract.maxChars,
      includeImages: extract.includeImages,
      includeTables: extract.includeTables,
    });
    const fieldResult = extract.fields.length > 0
      ? extractFields(document, extract.fields, result.finalUrl)
      : { fields: undefined, errors: [] };

    const record: PageResult = {
      url: item.url,
      finalUrl: result.finalUrl,
      depth: item.depth,
      status: result.status,
      ok: true,
      title: extracted.metadata.title,
      description: extracted.metadata.description,
      contentChars: extracted.contentChars,
      content: extract.includeContentInResult ? extracted.content : undefined,
      fields: fieldResult.fields,
      links: extracted.links.length,
      likelyJsRendered: extracted.likelyJsRendered,
      elapsedMs: result.elapsedMs,
      fetchedAt,
    };
    pages.push(record);
    // The on-disk record always carries the full payload, even when the tool
    // response omits it, so large crawls stay useful without flooding context.
    await writeRecord({ ...record, content: extracted.content, extracted });

    if (item.depth >= limits.maxDepth) return [];

    const next: Array<{ url: string; depth: number }> = [];
    for (const link of extracted.links) {
      const canonical = canonicalizeForDedupe(link.href);
      if (!canonical || seen.has(canonical)) continue;
      stats.discovered += 1;

      let parsed: URL;
      try {
        parsed = new URL(canonical);
      } catch {
        continue;
      }
      if (SKIP_EXTENSIONS.has(extensionOf(parsed))) continue;

      if (!inScope(canonical, seed, scope)) {
        stats.skippedByScope += 1;
        continue;
      }
      if (scope.excludePatterns.some((pattern) => pattern.test(canonical))) {
        stats.skippedByPattern += 1;
        continue;
      }
      if (scope.includePatterns.length > 0 && !scope.includePatterns.some((pattern) => pattern.test(canonical))) {
        stats.skippedByPattern += 1;
        continue;
      }
      if (robotsPolicy && !isAllowed(robotsPolicy, canonical).allowed) {
        stats.skippedByRobots += 1;
        continue;
      }

      seen.add(canonical);
      next.push({ url: canonical, depth: item.depth + 1 });
    }
    return next;
  };

  // Seed gate: a disallowed seed is a hard stop, not a silent empty crawl.
  if (robotsPolicy) {
    const verdict = isAllowed(robotsPolicy, seed);
    if (!verdict.allowed) {
      stats.skippedByRobots += 1;
      stats.durationMs = Date.now() - started;
      return {
        seed,
        pages: [],
        stats: { ...stats, stopReason: "complete" },
        robots: {
          checked: true,
          crawlDelayMs: robotsPolicy.crawlDelayMs,
          sitemaps: robotsPolicy.sitemaps,
          error: `robots.txt disallows the seed URL (${verdict.rule ?? "Disallow"})`,
        },
        outputPath,
        outputLines,
      };
    }
  }

  while (frontier.length > 0 && pages.length < limits.maxPages) {
    if (signal?.aborted) {
      stats.stopReason = "aborted";
      break;
    }
    if (request.maxDurationMs && Date.now() - started > request.maxDurationMs) {
      stats.stopReason = "max-duration";
      break;
    }

    const room = limits.maxPages - pages.length;
    const batch = frontier.splice(0, Math.min(limits.concurrency, room));
    const results = await Promise.all(
      batch.map((item) =>
        visit(item).catch((error: unknown) => {
          stats.failed += 1;
          pages.push({
            url: item.url,
            depth: item.depth,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            errorKind: "network",
            elapsedMs: 0,
            fetchedAt: new Date().toISOString(),
          });
          return [] as Array<{ url: string; depth: number }>;
        }),
      ),
    );
    frontier = [...frontier, ...results.flat()];
  }

  if (pages.length >= limits.maxPages && frontier.length > 0) stats.stopReason = "max-pages";
  stats.durationMs = Date.now() - started;

  return {
    seed,
    pages,
    stats,
    robots: {
      checked: Boolean(robotsPolicy),
      crawlDelayMs: robotsPolicy?.crawlDelayMs ?? null,
      sitemaps: robotsPolicy?.sitemaps ?? [],
      error: robotsPolicy?.error,
    },
    outputPath,
    outputLines,
  };
}
