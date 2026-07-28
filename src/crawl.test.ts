import { describe, expect, it } from "vitest";

import { canonicalizeForDedupe, inScope, type CrawlScope } from "./crawl.js";

const baseScope: CrawlScope = {
  scope: "origin",
  stayUnderPath: false,
  allowedHosts: [],
  includePatterns: [],
  excludePatterns: [],
};

describe("canonicalizeForDedupe", () => {
  it("drops fragments, tracking params and trailing slashes", () => {
    expect(canonicalizeForDedupe("https://example.com/a/#section")).toBe("https://example.com/a");
    expect(canonicalizeForDedupe("https://example.com/a?utm_source=x&id=7&fbclid=z")).toBe("https://example.com/a?id=7");
    expect(canonicalizeForDedupe("https://example.com/")).toBe("https://example.com/");
  });

  it("sorts query params so equivalent URLs collapse to one entry", () => {
    expect(canonicalizeForDedupe("https://example.com/a?b=2&a=1")).toBe(canonicalizeForDedupe("https://example.com/a?a=1&b=2"));
  });

  it("rejects non-http(s) and malformed URLs", () => {
    expect(canonicalizeForDedupe("ftp://example.com/a")).toBeNull();
    expect(canonicalizeForDedupe("not a url")).toBeNull();
  });
});

describe("inScope", () => {
  const seed = "https://www.example.com/docs/intro";

  it("keeps the crawl on the seed origin by default", () => {
    expect(inScope("https://www.example.com/other", seed, baseScope)).toBe(true);
    expect(inScope("https://other.com/x", seed, baseScope)).toBe(false);
    expect(inScope("http://www.example.com/x", seed, baseScope)).toBe(false);
  });

  it("widens to the registrable domain when asked", () => {
    const scope = { ...baseScope, scope: "domain" as const };
    expect(inScope("https://blog.example.com/x", seed, scope)).toBe(true);
    expect(inScope("https://example.org/x", seed, scope)).toBe(false);
  });

  it("restricts to the seed path prefix with stayUnderPath", () => {
    const scope = { ...baseScope, stayUnderPath: true };
    expect(inScope("https://www.example.com/docs/guide", seed, scope)).toBe(true);
    expect(inScope("https://www.example.com/pricing", seed, scope)).toBe(false);
  });

  it("honours an explicit host allowlist over the scope mode", () => {
    const scope = { ...baseScope, allowedHosts: ["cdn.other.com"] };
    expect(inScope("https://cdn.other.com/x", seed, scope)).toBe(true);
    expect(inScope("https://www.example.com/x", seed, scope)).toBe(false);
  });
});
