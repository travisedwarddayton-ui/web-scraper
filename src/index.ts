import { Type } from "typebox";
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";

import {
  crawlSite,
  discoverUrls,
  scrapePage,
  type CrawlSiteParams,
  type DiscoverUrlsParams,
  type ScrapePageParams,
  type ScraperConfig,
} from "./tools.js";

const configSchema = Type.Object({
  userAgent: Type.Optional(Type.String({ description: "User-Agent sent with every request." })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 300_000, description: "Per-request timeout (default 30000)." })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 50_000_000, description: "Max bytes read per response (default 2000000)." })),
  maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "Retries for 429/5xx/network errors (default 2)." })),
  respectRobots: Type.Optional(Type.Boolean({ description: "Honour robots.txt (default true)." })),
  minDelayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000, description: "Minimum gap between requests to the same host (default 500)." })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 32, description: "Parallel requests across hosts during a crawl (default 4)." })),
  maxPages: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000, description: "Hard ceiling on pages per crawl (default 200)." })),
  outputDir: Type.Optional(Type.String({ description: "Directory for NDJSON crawl output (default <tmp>/openclaw-web-scraper)." })),
});

const fieldSchema = Type.Object({
  name: Type.String({ description: "Key to store the extracted value under." }),
  selector: Type.String({ description: "CSS selector, e.g. '.price', 'h1', 'table tr td:nth-of-type(2)'." }),
  attr: Type.Optional(Type.String({ description: "Read this attribute instead of text (href/src are absolutised)." })),
  all: Type.Optional(Type.Boolean({ description: "Return every match as an array instead of the first match." })),
});

const extractModeSchema = Type.Optional(
  Type.Union([Type.Literal("readable"), Type.Literal("full"), Type.Literal("none")], {
    description: "readable = main article only (default), full = whole body, none = skip text.",
  }),
);

export default defineToolPlugin({
  id: "web-scraper",
  name: "Web Scraper",
  description:
    "Scrape a page or crawl a whole site from a URL: structured metadata, readable markdown, CSS-selector fields, tables, JSON-LD, and links.",
  configSchema,
  tools: (tool) => [
    tool({
      name: "scrape_page",
      label: "Scrape Page",
      description:
        "Fetch one URL and return structured content: title/meta/OpenGraph, headings, readable markdown, links, tables, JSON-LD, emails and phones. Pass `fields` with CSS selectors to pull specific values off any site. Static HTML only - if likelyJsRendered comes back true, re-fetch with the browser tool.",
      parameters: Type.Object({
        url: Type.String({ description: "Absolute http(s) URL to scrape." }),
        extractMode: extractModeSchema,
        maxChars: Type.Optional(Type.Integer({ minimum: 0, maximum: 500_000, description: "Cap on returned markdown (default 20000)." })),
        fields: Type.Optional(Type.Array(fieldSchema, { description: "Named CSS-selector extractions." })),
        includeLinks: Type.Optional(Type.Boolean({ description: "Include the link list (default true)." })),
        maxLinks: Type.Optional(Type.Integer({ minimum: 0, maximum: 2000, description: "Cap on returned links (default 100)." })),
        includeImages: Type.Optional(Type.Boolean({ description: "Include images (default false)." })),
        includeTables: Type.Optional(Type.Boolean({ description: "Parse tables into rows (default true)." })),
        includeJsonLd: Type.Optional(Type.Boolean({ description: "Include JSON-LD structured data (default true)." })),
        headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Extra request headers." })),
        respectRobots: Type.Optional(Type.Boolean({ description: "Override the configured robots.txt policy for this call." })),
      }),
      execute: (params, config: ScraperConfig, context) =>
        scrapePage(params as ScrapePageParams, config, context.signal),
    }),

    tool({
      name: "crawl_site",
      label: "Crawl Site",
      description:
        "Crawl a site breadth-first from a seed URL and return one summary row per page. Honours robots.txt and a per-host delay. Use `outputFile` for large crawls: full page content is streamed to NDJSON on disk while the response stays small. Use `fields` to extract the same CSS selectors from every page.",
      parameters: Type.Object({
        url: Type.String({ description: "Seed http(s) URL to start from." }),
        maxPages: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000, description: "Pages to fetch (default 25)." })),
        maxDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: 20, description: "Link depth from the seed (default 2)." })),
        scope: Type.Optional(
          Type.Union([Type.Literal("origin"), Type.Literal("host"), Type.Literal("domain")], {
            description: "How far to roam: same origin (default), same hostname, or same registrable domain.",
          }),
        ),
        stayUnderPath: Type.Optional(Type.Boolean({ description: "Only follow links under the seed's path (default false)." })),
        allowedHosts: Type.Optional(Type.Array(Type.String(), { description: "Explicit host allowlist; overrides scope." })),
        includePatterns: Type.Optional(Type.Array(Type.String(), { description: "Only crawl URLs matching these regexes." })),
        excludePatterns: Type.Optional(Type.Array(Type.String(), { description: "Never crawl URLs matching these regexes." })),
        fields: Type.Optional(Type.Array(fieldSchema, { description: "Named CSS-selector extractions applied to every page." })),
        extractMode: extractModeSchema,
        includeContent: Type.Optional(Type.Boolean({ description: "Include page markdown in the response (default false - it is large)." })),
        maxCharsPerPage: Type.Optional(Type.Integer({ minimum: 0, maximum: 200_000, description: "Cap on per-page markdown (default 4000)." })),
        outputFile: Type.Optional(Type.String({ description: "Filename (no path) for NDJSON output in the configured output dir." })),
        delayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000, description: "Minimum gap between requests to one host." })),
        concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 32, description: "Parallel in-flight requests." })),
        maxDurationMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 3_600_000, description: "Wall-clock budget for the crawl." })),
        respectRobots: Type.Optional(Type.Boolean({ description: "Override the configured robots.txt policy for this call." })),
        headers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Extra request headers." })),
      }),
      execute: (params, config: ScraperConfig, context) =>
        crawlSite(params as CrawlSiteParams, config, context.signal),
    }),

    tool({
      name: "discover_urls",
      label: "Discover URLs",
      description:
        "Read a site's robots.txt and sitemaps to enumerate its URLs without crawling. Fast way to see a site's real shape (and its crawl rules) before deciding what to scrape.",
      parameters: Type.Object({
        url: Type.String({ description: "Any URL on the target site; its origin is used." }),
        maxUrls: Type.Optional(Type.Integer({ minimum: 1, maximum: 50_000, description: "Cap on returned URLs (default 500)." })),
        filterPattern: Type.Optional(Type.String({ description: "Only return URLs matching this regex." })),
        includeRules: Type.Optional(Type.Boolean({ description: "Include parsed robots.txt rules (default true)." })),
      }),
      execute: (params, config: ScraperConfig, context) =>
        discoverUrls(params as DiscoverUrlsParams, config, context.signal),
    }),
  ],
});
