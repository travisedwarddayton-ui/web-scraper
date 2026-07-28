/**
 * Tool handlers, kept free of the plugin runtime so they can be unit-tested
 * (and reused from a CLI) by calling them directly.
 */

import { isAbsolute, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

import { crawl, type CrawlOutcome, type CrawlScope } from "./crawl.js";
import { extractFields, extractPage, type FieldSpec } from "./extract.js";
import { DEFAULT_USER_AGENT, fetchPage, normalizeUrl, type FetchOptions } from "./http.js";
import { parseHtml } from "./html.js";
import { expandSitemap, getRobotsPolicy, isAllowed } from "./robots.js";

export interface ScraperConfig {
  userAgent?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRetries?: number;
  respectRobots?: boolean;
  minDelayMs?: number;
  concurrency?: number;
  maxPages?: number;
  outputDir?: string;
}

export type ExtractMode = "readable" | "full" | "none";

export interface ScrapePageParams {
  url: string;
  extractMode?: ExtractMode;
  maxChars?: number;
  fields?: FieldSpec[];
  includeLinks?: boolean;
  maxLinks?: number;
  includeImages?: boolean;
  includeTables?: boolean;
  includeJsonLd?: boolean;
  headers?: Record<string, string>;
  respectRobots?: boolean;
}

export interface CrawlSiteParams {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  scope?: "origin" | "host" | "domain";
  stayUnderPath?: boolean;
  allowedHosts?: string[];
  includePatterns?: string[];
  excludePatterns?: string[];
  fields?: FieldSpec[];
  extractMode?: ExtractMode;
  includeContent?: boolean;
  maxCharsPerPage?: number;
  outputFile?: string;
  delayMs?: number;
  concurrency?: number;
  maxDurationMs?: number;
  respectRobots?: boolean;
  headers?: Record<string, string>;
}

export interface DiscoverUrlsParams {
  url: string;
  maxUrls?: number;
  filterPattern?: string;
  includeRules?: boolean;
}

export function fetchOptionsFrom(
  config: ScraperConfig,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): FetchOptions {
  return {
    userAgent: config.userAgent ?? DEFAULT_USER_AGENT,
    timeoutMs: config.timeoutMs ?? 30_000,
    maxBytes: config.maxBytes ?? 2_000_000,
    maxRetries: config.maxRetries ?? 2,
    headers,
    signal,
  };
}

export function defaultOutputDir(config: ScraperConfig): string {
  return config.outputDir ?? join(tmpdir(), "openclaw-web-scraper");
}

/** Filenames only, confined to outputDir: a tool argument must not write anywhere. */
export function resolveOutputFile(config: ScraperConfig, requested: string): string {
  const base = resolve(defaultOutputDir(config));
  if (isAbsolute(requested) || requested.includes("..")) {
    throw new Error(`outputFile must be a plain filename, not a path: ${requested}`);
  }
  const safe = requested.replace(/[^\w.@-]/g, "_");
  if (!safe || safe.startsWith(".")) throw new Error(`Invalid outputFile: ${requested}`);
  const full = resolve(base, safe.endsWith(".ndjson") || safe.endsWith(".jsonl") ? safe : `${safe}.ndjson`);
  if (!full.startsWith(base + sep)) throw new Error(`Refusing to write outside ${base}`);
  return full;
}

export function compilePatterns(patterns: string[] | undefined, label: string): RegExp[] {
  if (!patterns || patterns.length === 0) return [];
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern, "i");
    } catch (error) {
      throw new Error(`Invalid ${label} regex '${pattern}': ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

export async function scrapePage(params: ScrapePageParams, config: ScraperConfig, signal?: AbortSignal) {
  signal?.throwIfAborted();

  const url = normalizeUrl(params.url);
  if (!url) throw new Error(`Not a valid http(s) URL: ${params.url}`);

  const fetchOptions = fetchOptionsFrom(config, signal, params.headers);
  const respectRobots = params.respectRobots ?? config.respectRobots ?? true;

  if (respectRobots) {
    const policy = await getRobotsPolicy(url, fetchOptions);
    const verdict = isAllowed(policy, url);
    if (!verdict.allowed) {
      return {
        ok: false as const,
        url,
        error: `Blocked by robots.txt (${verdict.rule ?? "Disallow"}) for user-agent '${fetchOptions.userAgent}'.`,
        errorKind: "robots",
        robots: { checked: true, crawlDelayMs: policy.crawlDelayMs, sitemaps: policy.sitemaps },
      };
    }
  }

  const result = await fetchPage(url, fetchOptions);
  if (!result.ok) {
    return {
      ok: false as const,
      url: result.url,
      finalUrl: result.finalUrl,
      status: result.status,
      error: result.error,
      errorKind: result.errorKind,
      attempts: result.attempts,
      elapsedMs: result.elapsedMs,
    };
  }

  const document = parseHtml(result.body);
  const includeLinks = params.includeLinks ?? true;
  const extracted = extractPage(document, {
    baseUrl: result.finalUrl,
    mode: params.extractMode ?? "readable",
    maxChars: params.maxChars ?? 20_000,
    maxLinks: includeLinks ? (params.maxLinks ?? 100) : 0,
    includeImages: params.includeImages ?? false,
    includeTables: params.includeTables ?? true,
  });

  const fieldSpecs = params.fields ?? [];
  const fieldResult = fieldSpecs.length > 0 ? extractFields(document, fieldSpecs, result.finalUrl) : null;

  return {
    ok: true as const,
    url: result.url,
    finalUrl: result.finalUrl,
    redirected: result.redirected,
    status: result.status,
    contentType: result.contentType,
    bytes: result.bytes,
    truncatedBytes: result.truncatedBytes,
    elapsedMs: result.elapsedMs,
    fetchedAt: new Date().toISOString(),
    metadata: extracted.metadata,
    headings: extracted.headings,
    content: extracted.content,
    contentChars: extracted.contentChars,
    contentTruncated: extracted.truncated,
    links: includeLinks ? extracted.links : [],
    images: extracted.images,
    tables: extracted.tables,
    jsonLd: (params.includeJsonLd ?? true) ? extracted.jsonLd : [],
    emails: extracted.emails,
    phones: extracted.phones,
    fields: fieldResult?.fields,
    fieldErrors: fieldResult && fieldResult.errors.length > 0 ? fieldResult.errors : undefined,
    likelyJsRendered: extracted.likelyJsRendered,
    hint: extracted.likelyJsRendered
      ? "This page served an empty JS app shell. Use the browser tool to render it, or find the underlying JSON API."
      : undefined,
  };
}

export async function crawlSite(params: CrawlSiteParams, config: ScraperConfig, signal?: AbortSignal) {
  signal?.throwIfAborted();

  const seed = normalizeUrl(params.url);
  if (!seed) throw new Error(`Not a valid http(s) URL: ${params.url}`);

  const ceiling = config.maxPages ?? 200;
  const requestedPages = params.maxPages ?? 25;
  const scope: CrawlScope = {
    scope: params.scope ?? "origin",
    stayUnderPath: params.stayUnderPath ?? false,
    allowedHosts: params.allowedHosts ?? [],
    includePatterns: compilePatterns(params.includePatterns, "includePatterns"),
    excludePatterns: compilePatterns(params.excludePatterns, "excludePatterns"),
  };

  const outcome: CrawlOutcome = await crawl({
    seedUrl: seed,
    fetchOptions: fetchOptionsFrom(config, signal, params.headers),
    limits: {
      maxPages: Math.min(requestedPages, ceiling),
      maxDepth: params.maxDepth ?? 2,
      concurrency: params.concurrency ?? config.concurrency ?? 4,
      delayMs: params.delayMs ?? config.minDelayMs ?? 500,
      respectRobots: params.respectRobots ?? config.respectRobots ?? true,
    },
    scope,
    extract: {
      mode: params.extractMode ?? "readable",
      maxChars: params.maxCharsPerPage ?? 4_000,
      includeContentInResult: params.includeContent ?? false,
      includeImages: false,
      includeTables: true,
      fields: params.fields ?? [],
    },
    outputPath: params.outputFile ? resolveOutputFile(config, params.outputFile) : undefined,
    maxDurationMs: params.maxDurationMs,
  });

  return {
    ok: outcome.stats.fetched > 0,
    seed: outcome.seed,
    pages: outcome.pages,
    stats: outcome.stats,
    robots: outcome.robots,
    outputPath: outcome.outputPath,
    outputLines: outcome.outputLines,
    note: outcome.outputPath
      ? `Full page content for every row is in ${outcome.outputPath} (one JSON object per line).`
      : requestedPages > ceiling
        ? `maxPages was clamped to the configured ceiling of ${ceiling}.`
        : undefined,
  };
}

export async function discoverUrls(params: DiscoverUrlsParams, config: ScraperConfig, signal?: AbortSignal) {
  signal?.throwIfAborted();

  const url = normalizeUrl(params.url);
  if (!url) throw new Error(`Not a valid http(s) URL: ${params.url}`);
  const origin = new URL(url).origin;

  const fetchOptions = fetchOptionsFrom(config, signal);
  const policy = await getRobotsPolicy(url, fetchOptions);
  const maxUrls = params.maxUrls ?? 500;

  const candidates = policy.sitemaps.length > 0 ? policy.sitemaps : [`${origin}/sitemap.xml`];
  const urls: string[] = [];
  const errors: Array<{ url: string; error: string }> = [];
  const seen = new Set<string>();

  for (const sitemap of candidates) {
    if (urls.length >= maxUrls) break;
    const expanded = await expandSitemap(sitemap, fetchOptions, { maxUrls: maxUrls - urls.length }, seen);
    urls.push(...expanded.urls);
    errors.push(...expanded.errors);
  }

  let filtered = urls;
  if (params.filterPattern) {
    const pattern = compilePatterns([params.filterPattern], "filterPattern")[0]!;
    filtered = urls.filter((candidate) => pattern.test(candidate));
  }

  const allowed = filtered.filter((candidate) => isAllowed(policy, candidate).allowed);

  return {
    ok: true,
    origin,
    robots: {
      found: policy.fetched,
      status: policy.status,
      error: policy.error,
      crawlDelayMs: policy.crawlDelayMs,
      sitemaps: policy.sitemaps,
      rules: (params.includeRules ?? true)
        ? policy.rules.map((rule) => `${rule.allow ? "Allow" : "Disallow"}: ${rule.pattern}`)
        : undefined,
    },
    sitemapsTried: candidates,
    urlCount: allowed.length,
    urls: allowed,
    blockedByRobots: filtered.length - allowed.length,
    errors: errors.length > 0 ? errors : undefined,
  };
}
