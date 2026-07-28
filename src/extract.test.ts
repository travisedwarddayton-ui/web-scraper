import { describe, expect, it } from "vitest";

import {
  detectJsShell,
  extractContacts,
  extractFields,
  extractJsonLd,
  extractLinks,
  extractMetadata,
  extractPage,
  extractTables,
  findMainContent,
  resolveUrl,
  toMarkdown,
} from "./extract.js";
import { collapse, parseHtml, textContent } from "./html.js";

const BASE = "https://example.com/blog/post";

describe("resolveUrl", () => {
  it("absolutises relative links and rejects non-http schemes", () => {
    expect(resolveUrl(BASE, "../about")).toBe("https://example.com/about");
    expect(resolveUrl(BASE, "/x?y=1#frag")).toBe("https://example.com/x?y=1");
    expect(resolveUrl(BASE, "javascript:void(0)")).toBeNull();
    expect(resolveUrl(BASE, "mailto:a@b.com")).toBeNull();
    expect(resolveUrl(BASE, "#anchor")).toBeNull();
  });
});

describe("extractMetadata", () => {
  const root = parseHtml(`
    <html lang="en"><head>
      <title> Widgets &amp; Co </title>
      <meta name="description" content="We sell widgets.">
      <meta property="og:title" content="OG Widgets">
      <meta property="og:site_name" content="Widgets Co">
      <meta name="twitter:card" content="summary">
      <meta name="author" content="Ada">
      <link rel="canonical" href="/blog/post-canonical">
    </head><body></body></html>`);

  it("pulls title, description, canonical, og and twitter tags", () => {
    const meta = extractMetadata(root, BASE);
    expect(meta.title).toBe("Widgets & Co");
    expect(meta.description).toBe("We sell widgets.");
    expect(meta.canonical).toBe("https://example.com/blog/post-canonical");
    expect(meta.lang).toBe("en");
    expect(meta.author).toBe("Ada");
    expect(meta.openGraph).toMatchObject({ title: "OG Widgets", site_name: "Widgets Co" });
    expect(meta.twitter).toMatchObject({ card: "summary" });
  });
});

describe("extractJsonLd", () => {
  it("collects valid blocks, flattens arrays and skips malformed JSON", () => {
    const root = parseHtml(`
      <script type="application/ld+json">{"@type":"Product","name":"Widget"}</script>
      <script type="application/ld+json">[{"@type":"Offer","price":"9.99"}]</script>
      <script type="application/ld+json">{ not json }</script>`);
    const data = extractJsonLd(root) as Array<Record<string, string>>;
    expect(data).toHaveLength(2);
    expect(data[0]).toMatchObject({ "@type": "Product", name: "Widget" });
    expect(data[1]).toMatchObject({ price: "9.99" });
  });
});

describe("extractLinks", () => {
  it("absolutises, dedupes and flags internal links", () => {
    const root = parseHtml(`
      <a href="/a">A</a><a href="/a">A again</a>
      <a href="https://other.com/x">External</a>
      <a href="#skip">Skip</a>`);
    const links = extractLinks(root, BASE, 50);
    expect(links.map((link) => link.href)).toEqual(["https://example.com/a", "https://other.com/x"]);
    expect(links[0]!.internal).toBe(true);
    expect(links[1]!.internal).toBe(false);
  });

  it("respects the limit", () => {
    const root = parseHtml('<a href="/1">1</a><a href="/2">2</a><a href="/3">3</a>');
    expect(extractLinks(root, BASE, 2)).toHaveLength(2);
  });
});

describe("extractTables", () => {
  it("separates headers from rows", () => {
    const root = parseHtml(`
      <table><caption>Prices</caption>
        <thead><tr><th>Item</th><th>Price</th></tr></thead>
        <tbody><tr><td>Widget</td><td>9.99</td></tr><tr><td>Gadget</td><td>19.99</td></tr></tbody>
      </table>`);
    const [table] = extractTables(root, 100);
    expect(table!.caption).toBe("Prices");
    expect(table!.headers).toEqual(["Item", "Price"]);
    expect(table!.rows).toEqual([["Widget", "9.99"], ["Gadget", "19.99"]]);
  });

  it("caps rows and reports truncation", () => {
    const rows = Array.from({ length: 5 }, (_, i) => `<tr><td>${i}</td></tr>`).join("");
    const [table] = extractTables(parseHtml(`<table>${rows}</table>`), 2);
    expect(table!.rows).toHaveLength(2);
    expect(table!.truncated).toBe(true);
  });
});

describe("toMarkdown", () => {
  it("renders headings, paragraphs, nested lists, links and tables", () => {
    const root = parseHtml(`
      <article>
        <h1>Title</h1>
        <p>Hello <strong>world</strong> and <a href="/x">link</a>.</p>
        <ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul>
        <ol><li>first</li><li>second</li></ol>
        <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
        <pre>code block</pre>
        <blockquote>quoted</blockquote>
      </article>`);
    const markdown = toMarkdown(root, { baseUrl: BASE, includeImages: false, includeTables: true });

    expect(markdown).toContain("# Title");
    expect(markdown).toContain("Hello **world** and [link](https://example.com/x).");
    expect(markdown).toContain("- one");
    expect(markdown).toContain("  - nested");
    expect(markdown).toContain("1. first");
    expect(markdown).toContain("2. second");
    expect(markdown).toContain("| A | B |");
    expect(markdown).toContain("| 1 | 2 |");
    expect(markdown).toContain("```\ncode block\n```");
    expect(markdown).toContain("> quoted");
  });

  it("omits script, style and nav chrome", () => {
    const root = parseHtml(`
      <body><nav><a href="/a">Nav</a></nav><script>var x=1</script><style>.a{}</style>
      <p>Real content here.</p></body>`);
    const markdown = toMarkdown(root, { baseUrl: BASE, includeImages: false, includeTables: true });
    expect(markdown).toBe("Real content here.");
  });
});

describe("findMainContent", () => {
  it("prefers the article over a link-heavy nav", () => {
    const body = `
      <body>
        <div id="sidebar">${Array.from({ length: 30 }, (_, i) => `<a href="/l${i}">Link number ${i} in the sidebar</a>`).join("")}</div>
        <div class="post"><p>${"This is the real article body with plenty of prose. ".repeat(10)}</p></div>
      </body>`;
    const main = findMainContent(parseHtml(body));
    expect(collapse(textContent(main))).toContain("real article body");
    expect(collapse(textContent(main))).not.toContain("Link number 3");
  });

  it("uses an explicit <main> when it carries content", () => {
    const root = parseHtml(`<body><div>junk</div><main><p>${"Main content. ".repeat(30)}</p></main></body>`);
    expect(findMainContent(root).tag).toBe("main");
  });
});

describe("detectJsShell", () => {
  it("flags an empty app shell", () => {
    const root = parseHtml('<body><div id="root"></div><script src="/a.js"></script></body>');
    expect(detectJsShell(root, "")).toBe(true);
  });

  it("does not flag a normal content page", () => {
    const text = "Real content ".repeat(100);
    const root = parseHtml(`<body><div id="root"><p>${text}</p></div><script src="/a.js"></script></body>`);
    expect(detectJsShell(root, text)).toBe(false);
  });
});

describe("extractFields", () => {
  const root = parseHtml(`
    <div class="product">
      <h1 class="name">Widget</h1>
      <span class="price">€9.99</span>
      <a class="doc" href="/docs/widget">Docs</a>
      <ul class="tags"><li>red</li><li>small</li></ul>
    </div>`);

  it("reads text, attributes and repeated matches", () => {
    const { fields, errors } = extractFields(
      root,
      [
        { name: "name", selector: ".name" },
        { name: "price", selector: ".price" },
        { name: "doc", selector: "a.doc", attr: "href" },
        { name: "tags", selector: ".tags li", all: true },
        { name: "missing", selector: ".nope" },
      ],
      BASE,
    );
    expect(errors).toEqual([]);
    expect(fields).toEqual({
      name: "Widget",
      price: "€9.99",
      doc: "https://example.com/docs/widget",
      tags: ["red", "small"],
      missing: null,
    });
  });

  it("reports a bad selector without failing the whole extraction", () => {
    const { fields, errors } = extractFields(
      root,
      [{ name: "ok", selector: ".name" }, { name: "bad", selector: "[oops" }],
      BASE,
    );
    expect(fields["ok"]).toBe("Widget");
    expect(fields["bad"]).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.field).toBe("bad");
  });
});

describe("extractContacts", () => {
  it("finds emails and phones from text and href attributes", () => {
    const root = parseHtml('<a href="mailto:Sales@Example.com">mail</a><a href="tel:+34 931 234 567">call</a><p>ops@example.com</p>');
    const { emails, phones } = extractContacts("Reach ops@example.com or +34 931 234 567", root);
    expect(emails).toContain("sales@example.com");
    expect(emails).toContain("ops@example.com");
    expect(phones.some((phone) => phone.includes("931"))).toBe(true);
  });
});

describe("extractPage", () => {
  it("returns a bounded payload and reports truncation", () => {
    const long = "word ".repeat(5000);
    const root = parseHtml(`<html><head><title>T</title></head><body><article><p>${long}</p></article></body></html>`);
    const page = extractPage(root, { baseUrl: BASE, maxChars: 100 });
    expect(page.truncated).toBe(true);
    expect(page.content).toContain("[truncated:");
    expect(page.content.length).toBeLessThan(200);
    expect(page.contentChars).toBeGreaterThan(1000);
    expect(page.metadata.title).toBe("T");
  });

  it("collects headings in document order", () => {
    const root = parseHtml("<body><article><h1>One</h1><h2>Two</h2><h3>Three</h3></article></body>");
    const page = extractPage(root, { baseUrl: BASE });
    expect(page.headings.map((heading) => `${heading.level}:${heading.text}`)).toEqual(["1:One", "2:Two", "3:Three"]);
  });
});
