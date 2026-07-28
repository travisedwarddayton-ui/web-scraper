#!/usr/bin/env node
/**
 * Direct CLI for the scraper, no agent or model involved.
 *
 *   scrape <url>                      scrape one page
 *   scrape <url> --crawl              crawl from that URL
 *   scrape <url> --discover           list URLs from robots.txt + sitemaps
 */

import { crawlSite, discoverUrls, scrapePage } from "../dist/tools.js";

const USAGE = `Usage:
  scrape <url> [options]

Modes:
  (default)             scrape one page
  --crawl               breadth-first crawl from the URL
  --discover            enumerate URLs from robots.txt + sitemaps

Options:
  --field n=sel[@attr]  extract a named field by CSS selector (repeatable)
                        append * to the selector for all matches: --field tags=.tag*
  --pages N             crawl: max pages (default 25)
  --depth N             crawl: max link depth (default 2)
  --exclude RE          crawl: skip URLs matching this regex (repeatable)
  --under-path          crawl: stay under the seed URL's path
  --out FILE            crawl: write NDJSON to FILE in the output dir
  --output-dir DIR      where --out writes (default <tmp>/openclaw-web-scraper)
  --max N               scrape: max markdown chars (default 20000) / discover: max URLs
  --full                scrape whole body instead of just the main article
  --no-robots           ignore robots.txt (only where you have permission)
  --delay MS            minimum gap between requests to one host
  --json                print the raw result as JSON
  -h, --help            this text
`;

function parseArgs(argv) {
  const options = { fields: [], exclude: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "-h": case "--help": options.help = true; break;
      case "--crawl": options.mode = "crawl"; break;
      case "--discover": options.mode = "discover"; break;
      case "--json": options.json = true; break;
      case "--full": options.full = true; break;
      case "--under-path": options.underPath = true; break;
      case "--no-robots": options.noRobots = true; break;
      case "--field": options.fields.push(next()); break;
      case "--exclude": options.exclude.push(next()); break;
      case "--pages": options.pages = Number(next()); break;
      case "--depth": options.depth = Number(next()); break;
      case "--max": options.max = Number(next()); break;
      case "--delay": options.delay = Number(next()); break;
      case "--out": options.out = next(); break;
      case "--output-dir": options.outputDir = next(); break;
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
        positional.push(arg);
    }
  }
  options.url = positional[0];
  return options;
}

/** "price=.price", "manual=a.pdf@href", "tags=.tag*" */
function parseField(spec) {
  const eq = spec.indexOf("=");
  if (eq === -1) throw new Error(`--field needs name=selector, got: ${spec}`);
  const name = spec.slice(0, eq).trim();
  let selector = spec.slice(eq + 1).trim();
  let attr;
  const at = selector.lastIndexOf("@");
  if (at > 0) {
    attr = selector.slice(at + 1);
    selector = selector.slice(0, at);
  }
  const all = selector.endsWith("*");
  if (all) selector = selector.slice(0, -1).trim();
  if (!name || !selector) throw new Error(`--field needs name=selector, got: ${spec}`);
  return { name, selector, ...(attr ? { attr } : {}), ...(all ? { all: true } : {}) };
}

const options = parseArgs(process.argv.slice(2));
if (options.help || !options.url) {
  console.log(USAGE);
  process.exit(options.url ? 0 : 1);
}

const config = {
  ...(options.outputDir ? { outputDir: options.outputDir } : {}),
  ...(options.delay !== undefined ? { minDelayMs: options.delay } : {}),
  ...(options.noRobots ? { respectRobots: false } : {}),
};
const fields = options.fields.map(parseField);

const print = (value) => console.log(JSON.stringify(value, null, 2));

if (options.mode === "discover") {
  const result = await discoverUrls({ url: options.url, maxUrls: options.max ?? 500 }, config);
  if (options.json) print(result);
  else {
    console.log(`${result.origin}  robots=${result.robots.found ? "found" : "none"}  urls=${result.urlCount}  blocked=${result.blockedByRobots}`);
    if (result.robots.crawlDelayMs) console.log(`crawl-delay: ${result.robots.crawlDelayMs}ms`);
    for (const url of result.urls) console.log(url);
    if (result.errors) for (const error of result.errors) console.error(`! ${error.url}: ${error.error}`);
  }
  process.exit(0);
}

if (options.mode === "crawl") {
  const result = await crawlSite(
    {
      url: options.url,
      maxPages: options.pages ?? 25,
      maxDepth: options.depth ?? 2,
      stayUnderPath: options.underPath ?? false,
      excludePatterns: options.exclude,
      extractMode: options.full ? "full" : "readable",
      fields,
      outputFile: options.out,
      ...(options.delay !== undefined ? { delayMs: options.delay } : {}),
    },
    config,
  );
  if (options.json) print(result);
  else {
    for (const page of result.pages) {
      const label = page.ok ? (page.title ?? "(no title)") : `${page.errorKind}: ${page.error}`;
      console.log(`[${page.status ?? "ERR"}] d${page.depth} ${page.url}\n    ${label}${page.contentChars ? `  (${page.contentChars} chars)` : ""}`);
      if (page.fields) console.log(`    ${JSON.stringify(page.fields)}`);
    }
    console.log(`\nfetched ${result.stats.fetched}, failed ${result.stats.failed}, discovered ${result.stats.discovered}, stop=${result.stats.stopReason}, ${result.stats.durationMs}ms`);
    if (result.outputPath) console.log(`NDJSON: ${result.outputPath} (${result.outputLines} lines)`);
  }
  process.exit(result.stats.fetched > 0 ? 0 : 1);
}

const result = await scrapePage(
  {
    url: options.url,
    extractMode: options.full ? "full" : "readable",
    maxChars: options.max ?? 20_000,
    fields,
  },
  config,
);

if (options.json) {
  print(result);
  process.exit(result.ok ? 0 : 1);
}

if (!result.ok) {
  console.error(`FAILED ${result.url}\n  ${result.errorKind}: ${result.error}`);
  process.exit(1);
}

console.log(`${result.metadata.title ?? "(no title)"}`);
console.log(`${result.finalUrl}  [${result.status}]  ${result.bytes} bytes  ${result.elapsedMs}ms`);
if (result.metadata.description) console.log(`\n${result.metadata.description}`);
if (result.fields) console.log(`\nfields: ${JSON.stringify(result.fields, null, 2)}`);
if (result.likelyJsRendered) console.log(`\n! ${result.hint}`);
if (result.tables.length > 0) console.log(`\ntables: ${result.tables.length}  jsonLd: ${result.jsonLd.length}  links: ${result.links.length}`);
console.log(`\n${"-".repeat(60)}\n`);
console.log(result.content);
