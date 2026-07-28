import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRobotsCache } from "./robots.js";
import { crawlSite, discoverUrls, resolveOutputFile, scrapePage, type ScraperConfig } from "./tools.js";

interface Route {
  status?: number;
  body: string;
  contentType?: string;
}

let requestLog: string[] = [];

function serve(routes: Record<string, Route>): void {
  requestLog = [];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    requestLog.push(url);
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) {
      return new Response("<html><body>missing</body></html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response(route.body, {
      status: route.status ?? 200,
      headers: { "content-type": route.contentType ?? "text/html; charset=utf-8" },
    });
  });
}

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title><meta name="description" content="desc of ${title}"></head><body><main>${body}</main></body></html>`;

const config: ScraperConfig = { minDelayMs: 0, maxRetries: 0, timeoutMs: 5000 };

beforeEach(() => {
  clearRobotsCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("scrapePage", () => {
  it("returns structured content for a normal page", async () => {
    serve({
      "/robots.txt": { body: "User-agent: *\nDisallow: /admin", contentType: "text/plain" },
      "/product": {
        body: page(
          "Widget",
          `<h1 class="name">Widget</h1>
           <p class="price">€9.99</p>
           <p>A widget that does widget things, at length, for the readable extractor.</p>
           <a href="/docs">Docs</a>
           <script type="application/ld+json">{"@type":"Product","name":"Widget"}</script>`,
        ),
      },
    });

    const result = await scrapePage(
      { url: "https://example.com/product", fields: [{ name: "price", selector: ".price" }] },
      config,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe(200);
    expect(result.metadata.title).toBe("Widget");
    expect(result.metadata.description).toBe("desc of Widget");
    expect(result.content).toContain("# Widget");
    expect(result.content).toContain("widget things");
    expect(result.links.map((link) => link.href)).toContain("https://example.com/docs");
    expect(result.fields).toEqual({ price: "€9.99" });
    expect(result.jsonLd).toHaveLength(1);
    expect(result.likelyJsRendered).toBe(false);
  });

  it("refuses a URL disallowed by robots.txt", async () => {
    serve({
      "/robots.txt": { body: "User-agent: *\nDisallow: /admin", contentType: "text/plain" },
      "/admin/panel": { body: page("Admin", "<p>secret</p>") },
    });

    const result = await scrapePage({ url: "https://example.com/admin/panel" }, config);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ errorKind: "robots" });
    // The page itself must never be requested.
    expect(requestLog.some((url) => url.includes("/admin/panel"))).toBe(false);
  });

  it("fetches a robots-disallowed URL when the caller opts out", async () => {
    serve({
      "/robots.txt": { body: "User-agent: *\nDisallow: /admin", contentType: "text/plain" },
      "/admin/panel": { body: page("Admin", "<p>secret</p>") },
    });

    const result = await scrapePage({ url: "https://example.com/admin/panel", respectRobots: false }, config);
    expect(result.ok).toBe(true);
  });

  it("reports HTTP failures as data instead of throwing", async () => {
    serve({ "/robots.txt": { body: "", contentType: "text/plain" } });
    const result = await scrapePage({ url: "https://example.com/gone" }, config);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ status: 404, errorKind: "http" });
  });

  it("flags a JavaScript app shell so the caller can switch to the browser", async () => {
    serve({
      "/robots.txt": { body: "", contentType: "text/plain" },
      "/app": { body: '<html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>' },
    });
    const result = await scrapePage({ url: "https://example.com/app" }, config);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.likelyJsRendered).toBe(true);
    expect(result.hint).toContain("browser tool");
  });

  it("rejects a non-http URL", async () => {
    await expect(scrapePage({ url: "ftp://example.com" }, config)).rejects.toThrow(/valid http/);
  });
});

describe("crawlSite", () => {
  const site = {
    "/robots.txt": { body: "User-agent: *\nDisallow: /private", contentType: "text/plain" },
    "/": {
      body: page(
        "Home",
        `<p>Welcome to the home page of this small test site.</p>
         <a href="/a">A</a><a href="/b">B</a><a href="/a?utm_source=nl">A again</a>
         <a href="/private/x">Private</a><a href="https://other.com/z">External</a>
         <a href="/file.pdf">PDF</a>`,
      ),
    },
    "/a": { body: page("Page A", "<p>Page A body text for the extractor.</p><a href='/c'>C</a>") },
    "/b": { body: page("Page B", "<p>Page B body text for the extractor.</p>") },
    "/c": { body: page("Page C", "<p>Page C body text for the extractor.</p>") },
    "/private/x": { body: page("Private", "<p>hidden</p>") },
  } satisfies Record<string, Route>;

  it("crawls in scope, dedupes, and skips robots-disallowed and non-HTML links", async () => {
    serve(site);
    const result = await crawlSite({ url: "https://example.com/", maxPages: 10, maxDepth: 2, delayMs: 0 }, config);

    const fetched = result.pages.filter((entry) => entry.ok).map((entry) => new URL(entry.url).pathname).sort();
    expect(fetched).toEqual(["/", "/a", "/b", "/c"]);
    expect(result.stats.skippedByRobots).toBeGreaterThanOrEqual(1);
    expect(result.stats.skippedByScope).toBeGreaterThanOrEqual(1);
    expect(requestLog.filter((url) => url.endsWith("/a")).length).toBe(1);
    expect(requestLog.some((url) => url.includes("other.com"))).toBe(false);
    expect(requestLog.some((url) => url.includes(".pdf"))).toBe(false);
    expect(result.pages.every((entry) => entry.content === undefined)).toBe(true);
  });

  it("stops at maxPages and reports the reason", async () => {
    serve(site);
    const result = await crawlSite({ url: "https://example.com/", maxPages: 2, maxDepth: 3, delayMs: 0 }, config);
    expect(result.pages).toHaveLength(2);
    expect(result.stats.stopReason).toBe("max-pages");
  });

  it("honours maxDepth", async () => {
    serve(site);
    const result = await crawlSite({ url: "https://example.com/", maxPages: 10, maxDepth: 0, delayMs: 0 }, config);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.depth).toBe(0);
  });

  it("applies excludePatterns", async () => {
    serve(site);
    const result = await crawlSite(
      { url: "https://example.com/", maxPages: 10, maxDepth: 2, delayMs: 0, excludePatterns: ["/b$"] },
      config,
    );
    expect(result.pages.map((entry) => new URL(entry.url).pathname)).not.toContain("/b");
    expect(result.stats.skippedByPattern).toBeGreaterThanOrEqual(1);
  });

  it("streams full page content to NDJSON while keeping the response small", async () => {
    serve(site);
    const dir = await mkdtemp(join(tmpdir(), "scraper-test-"));
    try {
      const result = await crawlSite(
        { url: "https://example.com/", maxPages: 4, maxDepth: 2, delayMs: 0, outputFile: "run1" },
        { ...config, outputDir: dir },
      );
      expect(result.outputPath).toBe(join(dir, "run1.ndjson"));
      expect(result.outputLines).toBe(result.pages.length);

      const lines = (await readFile(result.outputPath!, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(result.pages.length);
      const first = JSON.parse(lines[0]!) as { url: string; content: string; extracted: { metadata: { title: string } } };
      expect(first.content).toContain("home page");
      expect(first.extracted.metadata.title).toBe("Home");

      // A re-run must replace the file, not append to it (idempotent output).
      const second = await crawlSite(
        { url: "https://example.com/", maxPages: 4, maxDepth: 2, delayMs: 0, outputFile: "run1" },
        { ...config, outputDir: dir },
      );
      const rerun = (await readFile(second.outputPath!, "utf8")).trim().split("\n");
      expect(rerun).toHaveLength(lines.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("extracts the same fields from every page", async () => {
    serve(site);
    const result = await crawlSite(
      { url: "https://example.com/", maxPages: 3, maxDepth: 1, delayMs: 0, fields: [{ name: "heading", selector: "title" }] },
      config,
    );
    expect(result.pages.every((entry) => typeof entry.fields?.["heading"] === "string")).toBe(true);
  });

  it("stops immediately when robots.txt disallows the seed", async () => {
    serve({
      "/robots.txt": { body: "User-agent: *\nDisallow: /", contentType: "text/plain" },
      "/": { body: page("Home", "<p>hi</p>") },
    });
    const result = await crawlSite({ url: "https://example.com/", delayMs: 0 }, config);
    expect(result.pages).toHaveLength(0);
    expect(result.robots.error).toContain("disallows the seed");
    expect(requestLog.filter((url) => !url.endsWith("robots.txt"))).toHaveLength(0);
  });

  it("clamps maxPages to the configured ceiling", async () => {
    serve(site);
    const result = await crawlSite({ url: "https://example.com/", maxPages: 50, delayMs: 0 }, { ...config, maxPages: 2 });
    expect(result.pages.length).toBeLessThanOrEqual(2);
    expect(result.note).toContain("ceiling of 2");
  });
});

describe("discoverUrls", () => {
  it("expands a sitemap index and filters robots-disallowed URLs", async () => {
    serve({
      "/robots.txt": {
        body: "User-agent: *\nDisallow: /private\nSitemap: https://example.com/sitemap_index.xml",
        contentType: "text/plain",
      },
      "/sitemap_index.xml": {
        body: `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://example.com/sitemap-pages.xml</loc></sitemap></sitemapindex>`,
        contentType: "application/xml",
      },
      "/sitemap-pages.xml": {
        body: `<?xml version="1.0"?><urlset>
          <url><loc>https://example.com/a</loc></url>
          <url><loc>https://example.com/private/secret</loc></url>
          <url><loc>https://example.com/blog/post</loc></url>
        </urlset>`,
        contentType: "application/xml",
      },
    });

    const result = await discoverUrls({ url: "https://example.com/" }, config);
    expect(result.urls).toEqual(["https://example.com/a", "https://example.com/blog/post"]);
    expect(result.blockedByRobots).toBe(1);
    expect(result.robots.sitemaps).toEqual(["https://example.com/sitemap_index.xml"]);
    expect(result.robots.rules).toContain("Disallow: /private");
  });

  it("falls back to /sitemap.xml and applies a filter pattern", async () => {
    serve({
      "/robots.txt": { body: "", contentType: "text/plain" },
      "/sitemap.xml": {
        body: `<urlset><url><loc>https://example.com/blog/a</loc></url><url><loc>https://example.com/shop/b</loc></url></urlset>`,
        contentType: "application/xml",
      },
    });

    const result = await discoverUrls({ url: "https://example.com/x", filterPattern: "/blog/" }, config);
    expect(result.sitemapsTried).toEqual(["https://example.com/sitemap.xml"]);
    expect(result.urls).toEqual(["https://example.com/blog/a"]);
  });

  it("reports a missing sitemap without failing", async () => {
    serve({ "/robots.txt": { body: "", contentType: "text/plain" } });
    const result = await discoverUrls({ url: "https://example.com/" }, config);
    expect(result.urls).toEqual([]);
    expect(result.errors).toBeDefined();
  });
});

describe("resolveOutputFile", () => {
  it("confines output to the configured directory", () => {
    const cfg: ScraperConfig = { outputDir: "/var/data/scraper" };
    expect(resolveOutputFile(cfg, "run")).toBe("/var/data/scraper/run.ndjson");
    expect(resolveOutputFile(cfg, "run.jsonl")).toBe("/var/data/scraper/run.jsonl");
    expect(() => resolveOutputFile(cfg, "../../etc/passwd")).toThrow(/plain filename/);
    expect(() => resolveOutputFile(cfg, "/etc/passwd")).toThrow(/plain filename/);
    expect(resolveOutputFile(cfg, "a/b")).toBe("/var/data/scraper/a_b.ndjson");
  });
});
