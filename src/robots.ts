/**
 * robots.txt parsing/caching and sitemap discovery.
 *
 * Fail-open on transport errors (a 404 or timeout on /robots.txt means "no
 * rules"), fail-closed on an explicit Disallow. Matching follows the common
 * convention: longest matching rule wins, Allow beats Disallow on a tie.
 */

import { fetchPage, type FetchOptions } from "./http.js";

interface RobotsRule {
  allow: boolean;
  pattern: string;
  length: number;
}

export interface RobotsPolicy {
  origin: string;
  fetched: boolean;
  status?: number;
  rules: RobotsRule[];
  crawlDelayMs: number | null;
  sitemaps: string[];
  error?: string;
}

const cache = new Map<string, { policy: RobotsPolicy; expiresAt: number }>();
const CACHE_TTL_MS = 15 * 60 * 1000;

/** The UA token robots.txt groups are matched against. */
export function userAgentToken(userAgent: string): string {
  const match = /^([^/\s(]+)/.exec(userAgent.trim());
  return (match ? match[1]! : userAgent).toLowerCase();
}

export function parseRobots(text: string, uaToken: string): Omit<RobotsPolicy, "origin" | "fetched" | "status"> {
  const lines = text.split(/\r?\n/);
  const groups: Array<{ agents: string[]; rules: RobotsRule[]; crawlDelay: number | null }> = [];
  const sitemaps: string[] = [];

  let current: { agents: string[]; rules: RobotsRule[]; crawlDelay: number | null } | null = null;
  let lastLineWasAgent = false;

  for (const rawLine of lines) {
    const line = rawLine.split("#")[0]!.trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === "user-agent") {
      if (!current || !lastLineWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastLineWasAgent = true;
      continue;
    }

    lastLineWasAgent = false;
    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (!current) continue;

    if (field === "allow" || field === "disallow") {
      // "Disallow:" with an empty value means allow-everything for the group.
      if (field === "disallow" && value === "") continue;
      if (value === "") continue;
      current.rules.push({ allow: field === "allow", pattern: value, length: value.length });
    } else if (field === "crawl-delay") {
      const delay = Number(value);
      if (Number.isFinite(delay) && delay >= 0) current.crawlDelay = delay;
    }
  }

  const specific = groups.filter((group) => group.agents.some((agent) => agent !== "*" && uaToken.includes(agent)));
  const wildcard = groups.filter((group) => group.agents.includes("*"));
  const selected = specific.length > 0 ? specific : wildcard;

  return {
    rules: selected.flatMap((group) => group.rules),
    crawlDelayMs: (() => {
      const delays = selected.map((group) => group.crawlDelay).filter((delay): delay is number => delay !== null);
      return delays.length > 0 ? Math.max(...delays) * 1000 : null;
    })(),
    sitemaps,
  };
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const segments = body.split("*");

  let index = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment === "") continue;
    if (i === 0) {
      if (!path.startsWith(segment)) return false;
      index = segment.length;
      continue;
    }
    const found = path.indexOf(segment, index);
    if (found === -1) return false;
    index = found + segment.length;
  }

  if (anchored) {
    const last = segments[segments.length - 1]!;
    return last === "" ? true : path.endsWith(last) && index === path.length;
  }
  return true;
}

export function isAllowed(policy: RobotsPolicy, url: string): { allowed: boolean; rule?: string } {
  if (policy.rules.length === 0) return { allowed: true };
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { allowed: true };
  }
  const path = `${target.pathname}${target.search}`;

  let best: RobotsRule | null = null;
  for (const rule of policy.rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    if (!best || rule.length > best.length || (rule.length === best.length && rule.allow && !best.allow)) {
      best = rule;
    }
  }
  if (!best) return { allowed: true };
  return { allowed: best.allow, rule: `${best.allow ? "Allow" : "Disallow"}: ${best.pattern}` };
}

export async function getRobotsPolicy(url: string, options: FetchOptions): Promise<RobotsPolicy> {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return { origin: "", fetched: false, rules: [], crawlDelayMs: null, sitemaps: [], error: "invalid url" };
  }

  const cached = cache.get(origin);
  if (cached && cached.expiresAt > Date.now()) return cached.policy;

  const result = await fetchPage(`${origin}/robots.txt`, {
    ...options,
    acceptNonHtml: true,
    maxBytes: Math.min(options.maxBytes, 512 * 1024),
    maxRetries: 0,
  });

  let policy: RobotsPolicy;
  if (result.ok) {
    policy = {
      origin,
      fetched: true,
      status: result.status,
      ...parseRobots(result.body, userAgentToken(options.userAgent)),
    };
  } else {
    // No robots.txt (or unreachable) => no restrictions, but record why.
    policy = {
      origin,
      fetched: false,
      status: result.status,
      rules: [],
      crawlDelayMs: null,
      sitemaps: [],
      error: result.error,
    };
  }

  cache.set(origin, { policy, expiresAt: Date.now() + CACHE_TTL_MS });
  return policy;
}

export function clearRobotsCache(): void {
  cache.clear();
}

const LOC_RE = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;

/** Expand a sitemap (or sitemap index) into page URLs, depth-limited. */
export async function expandSitemap(
  sitemapUrl: string,
  options: FetchOptions,
  limits: { maxUrls: number; maxDepth?: number },
  seen = new Set<string>(),
  depth = 0,
): Promise<{ urls: string[]; errors: Array<{ url: string; error: string }> }> {
  const maxDepth = limits.maxDepth ?? 3;
  const urls: string[] = [];
  const errors: Array<{ url: string; error: string }> = [];
  if (depth > maxDepth || seen.has(sitemapUrl)) return { urls, errors };
  seen.add(sitemapUrl);

  const result = await fetchPage(sitemapUrl, { ...options, acceptNonHtml: true });
  if (!result.ok) {
    errors.push({ url: sitemapUrl, error: result.error });
    return { urls, errors };
  }

  const isIndex = /<sitemapindex[\s>]/i.test(result.body);
  const found: string[] = [];
  for (const match of result.body.matchAll(LOC_RE)) {
    const loc = match[1]!.trim();
    if (loc) found.push(loc);
  }

  if (isIndex) {
    for (const child of found) {
      if (urls.length >= limits.maxUrls) break;
      const nested = await expandSitemap(child, options, { ...limits, maxUrls: limits.maxUrls - urls.length }, seen, depth + 1);
      urls.push(...nested.urls);
      errors.push(...nested.errors);
    }
  } else {
    for (const loc of found) {
      if (urls.length >= limits.maxUrls) break;
      urls.push(loc);
    }
  }

  return { urls, errors };
}
