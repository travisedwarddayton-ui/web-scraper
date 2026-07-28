# OpenClaw Web Scraper

An OpenClaw tool plugin that turns a URL into structured data. Give the agent a link and it can pull the page apart, extract named fields with CSS selectors, or crawl the whole site.

Zero runtime dependencies beyond TypeBox: the HTML parser, CSS selector engine, robots.txt parser and crawler are all in this package.

## Install

```bash
npm install
npm run plugin:build      # tsc + writes openclaw.plugin.json
npm run plugin:validate
openclaw plugins install .
openclaw gateway restart  # if the gateway is already running
```

Verify:

```bash
openclaw plugins inspect web-scraper --runtime   # lists the 3 tools
```

## Giving it a URL

Three routes, in increasing order of setup.

**1. Straight from the shell, no model needed.** The tool handlers are runtime free, so the bundled CLI calls them directly:

```bash
./bin/scrape.mjs https://example.com
./bin/scrape.mjs https://example.com --field price=.price --field tags=.tag*
./bin/scrape.mjs https://example.com/docs/ --crawl --pages 50 --depth 3 --out docs-run
./bin/scrape.mjs https://example.com --discover
./bin/scrape.mjs https://example.com --json | jq .metadata
```

`--field name=selector`, `@attr` to read an attribute, trailing `*` for all matches. `--help` lists the rest.

**2. Through the OpenClaw agent.** Needs a model provider authed and the gateway running, then the agent picks the tool from a plain sentence:

```bash
openclaw gateway run &
openclaw chat                                             # then: scrape https://example.com
openclaw agent --message "scrape https://example.com and list the headings"
```

**3. Through a chat channel.** With Telegram, WhatsApp or Slack configured via `openclaw channels add`, message the bot a URL and ask it to scrape.

## Tools

### `scrape_page`

One URL in, structured page out.

Returns: `metadata` (title, description, canonical, lang, author, OpenGraph, Twitter), `headings`, `content` (readable markdown), `links`, `images`, `tables` (parsed into headers plus rows), `jsonLd`, `emails`, `phones`, plus `fields` when you pass selectors.

```jsonc
{
  "url": "https://example.com/product/42",
  "extractMode": "readable",        // readable (default) | full | none
  "maxChars": 20000,
  "fields": [
    { "name": "price",  "selector": ".price" },
    { "name": "sku",    "selector": "[itemprop=sku]" },
    { "name": "specs",  "selector": "table.spec tr td:nth-of-type(2)", "all": true },
    { "name": "manual", "selector": "a.pdf", "attr": "href" }
  ]
}
```

`attr` reads an attribute instead of text. `href`, `src`, `action`, `poster` and `data-src` come back absolutised. `all: true` returns every match as an array.

### `crawl_site`

Breadth-first crawl from a seed URL. One summary row per page, not one wall of text.

```jsonc
{
  "url": "https://example.com/docs/",
  "maxPages": 50,
  "maxDepth": 3,
  "scope": "origin",                // origin (default) | host | domain
  "stayUnderPath": true,            // only follow links below /docs/
  "excludePatterns": ["/zh-CN/", "/ar/", "\\?print="],
  "fields": [{ "name": "h1", "selector": "h1" }],
  "outputFile": "docs-crawl"        // NDJSON, one object per page
}
```

With `outputFile`, every page's full markdown and complete extraction is written to `<outputDir>/docs-crawl.ndjson` while the tool response stays small. That is the path to use for anything above a few dozen pages. A re-run with the same filename replaces the file rather than appending, so repeated crawls stay idempotent.

Multilingual sites are the common surprise: docs sites often link `/zh-CN/`, `/ar/` and similar translations of the same page. Use `excludePatterns` or `includePatterns` to keep the crawl on the content you want.

### `discover_urls`

Reads robots.txt and sitemaps (following sitemap indexes) to enumerate a site without crawling it. Fastest way to see a site's real shape and its crawl rules before committing to a crawl.

```jsonc
{ "url": "https://example.com", "maxUrls": 500, "filterPattern": "/blog/" }
```

## Configuration

Set under `plugins.web-scraper` in `~/.openclaw/openclaw.json`, or via `openclaw configure`.

| Key | Default | Meaning |
| --- | --- | --- |
| `userAgent` | `OpenClawScraper/1.0` UA | Sent on every request, and matched against robots.txt groups |
| `timeoutMs` | 30000 | Per request timeout |
| `maxBytes` | 2000000 | Bytes read per response before the stream is cut |
| `maxRetries` | 2 | Retries on 429, 5xx and network errors |
| `respectRobots` | true | Honour robots.txt |
| `minDelayMs` | 500 | Minimum gap between requests to the same host |
| `concurrency` | 4 | Parallel in flight requests during a crawl |
| `maxPages` | 200 | Hard ceiling per crawl, clamps the tool argument |
| `outputDir` | `<tmp>/openclaw-web-scraper` | Where NDJSON output is written |

## Behaviour worth knowing

**robots.txt is honoured by default.** Groups are selected by user agent with a fallback to `*`, longest matching rule wins, `Allow` beats `Disallow` on a tie, and `*` wildcards plus `$` anchors are supported. A `Crawl-delay` raises the per host delay automatically. A disallowed seed stops a crawl before any page is fetched. Individual calls can pass `respectRobots: false` when you have permission to bypass it.

**Static HTML only.** Nothing here executes JavaScript. When a page serves an empty app shell the result carries `likelyJsRendered: true` and a hint to re-fetch through the OpenClaw browser tool, so a blank page is never reported as a successful scrape.

**Failures come back as data.** Timeouts, 404s, wrong content types and byte cap hits return `ok: false` with an `errorKind`, so a 500 page crawl degrades page by page instead of aborting.

**Output stays bounded.** Markdown is capped per page and truncation is reported explicitly. Links, tables and images have their own caps.

**Writes are confined.** `outputFile` accepts a plain filename only. Path separators are sanitised and absolute paths or traversal are rejected, so a tool argument can never write outside the configured `outputDir`.

## Development

```bash
npm test                  # 65 tests: parser, selectors, robots, crawl, tools
npx tsc --noEmit
npm run plugin:build
```

Layout:

- `src/html.ts` fault tolerant HTML parser plus CSS selector engine
- `src/extract.ts` metadata, JSON-LD, tables, contacts, readability, markdown
- `src/http.ts` byte capped fetch, charset detection, retry with backoff
- `src/robots.ts` robots.txt parsing and caching, sitemap expansion
- `src/crawl.ts` breadth first crawler with per host scheduling
- `src/tools.ts` tool handlers, runtime free so they are directly testable
- `src/index.ts` plugin definition and TypeBox schemas
