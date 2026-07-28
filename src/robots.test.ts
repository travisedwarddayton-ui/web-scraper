import { describe, expect, it } from "vitest";

import { isAllowed, parseRobots, userAgentToken, type RobotsPolicy } from "./robots.js";

function policyFor(text: string, ua = "openclawscraper"): RobotsPolicy {
  return { origin: "https://example.com", fetched: true, status: 200, ...parseRobots(text, ua) };
}

describe("userAgentToken", () => {
  it("takes the product token from a full UA string", () => {
    expect(userAgentToken("Mozilla/5.0 (compatible; OpenClawScraper/1.0; +https://x)")).toBe("mozilla");
    expect(userAgentToken("OpenClawScraper/1.0 (+https://x)")).toBe("openclawscraper");
  });
});

describe("parseRobots", () => {
  it("prefers a group matching our user-agent over the wildcard group", () => {
    const policy = policyFor(`
      User-agent: *
      Disallow: /

      User-agent: openclawscraper
      Disallow: /private
      Crawl-delay: 2
    `);
    expect(isAllowed(policy, "https://example.com/public").allowed).toBe(true);
    expect(isAllowed(policy, "https://example.com/private/x").allowed).toBe(false);
    expect(policy.crawlDelayMs).toBe(2000);
  });

  it("falls back to the wildcard group", () => {
    const policy = policyFor(`
      User-agent: googlebot
      Disallow: /nope

      User-agent: *
      Disallow: /admin
    `);
    expect(isAllowed(policy, "https://example.com/nope").allowed).toBe(true);
    expect(isAllowed(policy, "https://example.com/admin").allowed).toBe(false);
  });

  it("merges consecutive user-agent lines into one group", () => {
    const policy = policyFor(`
      User-agent: openclawscraper
      User-agent: somebot
      Disallow: /x
    `);
    expect(isAllowed(policy, "https://example.com/x").allowed).toBe(false);
  });

  it("treats an empty Disallow as allow-all", () => {
    const policy = policyFor("User-agent: *\nDisallow:");
    expect(policy.rules).toHaveLength(0);
    expect(isAllowed(policy, "https://example.com/anything").allowed).toBe(true);
  });

  it("collects sitemaps and ignores comments", () => {
    const policy = policyFor(`
      # a comment
      Sitemap: https://example.com/sitemap.xml
      User-agent: *   # inline comment
      Disallow: /tmp
      Sitemap: https://example.com/news.xml
    `);
    expect(policy.sitemaps).toEqual(["https://example.com/sitemap.xml", "https://example.com/news.xml"]);
  });
});

describe("isAllowed", () => {
  it("lets the longest match win, with Allow beating Disallow on a tie", () => {
    const policy = policyFor(`
      User-agent: *
      Disallow: /docs
      Allow: /docs/public
    `);
    expect(isAllowed(policy, "https://example.com/docs/secret").allowed).toBe(false);
    expect(isAllowed(policy, "https://example.com/docs/public/a").allowed).toBe(true);

    const tie = policyFor("User-agent: *\nDisallow: /x\nAllow: /x");
    expect(isAllowed(tie, "https://example.com/x").allowed).toBe(true);
  });

  it("handles * wildcards and the $ end anchor", () => {
    const policy = policyFor(`
      User-agent: *
      Disallow: /*.pdf$
      Disallow: /a/*/b
    `);
    expect(isAllowed(policy, "https://example.com/files/report.pdf").allowed).toBe(false);
    expect(isAllowed(policy, "https://example.com/files/report.pdf?x=1").allowed).toBe(true);
    expect(isAllowed(policy, "https://example.com/a/anything/b/c").allowed).toBe(false);
    expect(isAllowed(policy, "https://example.com/a/b").allowed).toBe(true);
  });

  it("matches against path plus query string", () => {
    const policy = policyFor("User-agent: *\nDisallow: /search?q=");
    expect(isAllowed(policy, "https://example.com/search?q=shoes").allowed).toBe(false);
    expect(isAllowed(policy, "https://example.com/search").allowed).toBe(true);
  });

  it("allows everything when no rules were parsed", () => {
    const policy: RobotsPolicy = { origin: "https://example.com", fetched: false, rules: [], crawlDelayMs: null, sitemaps: [] };
    expect(isAllowed(policy, "https://example.com/whatever").allowed).toBe(true);
  });
});
