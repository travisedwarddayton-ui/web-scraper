import { describe, expect, it } from "vitest";

/** Non-breaking space, written as an escape so it stays visible in the test. */
const NBSP = "\u00A0";

import {
  collapse,
  decodeEntities,
  parseHtml,
  querySelector,
  querySelectorAll,
  textContent,
} from "./html.js";

describe("parseHtml", () => {
  it("closes implicitly-closed block tags", () => {
    const root = parseHtml("<div><p>one<p>two<ul><li>a<li>b</ul></div>");
    const paragraphs = querySelectorAll(root, "p");
    expect(paragraphs.map((node) => collapse(textContent(node)))).toEqual(["one", "two"]);
    expect(querySelectorAll(root, "li").map((node) => collapse(textContent(node)))).toEqual(["a", "b"]);
    // The second <li> must be a sibling, not a child, of the first.
    expect(querySelectorAll(root, "li li")).toHaveLength(0);
  });

  it("reads quoted, single-quoted, unquoted and bare attributes", () => {
    const root = parseHtml(`<a href="/x" data-id='7' rel=nofollow hidden>link</a>`);
    const anchor = querySelector(root, "a")!;
    expect(anchor.attrs).toMatchObject({ href: "/x", "data-id": "7", rel: "nofollow", hidden: "" });
  });

  it("treats script and style content as raw text", () => {
    const root = parseHtml('<div><script>const a = 1 < 2 && "</b>";</script><p>after</p></div>');
    expect(querySelectorAll(root, "b")).toHaveLength(0);
    expect(collapse(textContent(querySelector(root, "p")!))).toBe("after");
    // textContent must not leak script source into page text.
    expect(textContent(querySelector(root, "div")!)).not.toContain("const a");
  });

  it("skips comments and doctypes, and tolerates a stray '<'", () => {
    const root = parseHtml("<!doctype html><!-- <p>ghost</p> --><p>5 < 6 is true</p>");
    expect(querySelectorAll(root, "p")).toHaveLength(1);
    expect(collapse(textContent(root))).toBe("5 < 6 is true");
  });

  it("decodes named and numeric entities", () => {
    expect(decodeEntities("caf&eacute; &amp; bar &#8212; &#x2014; &nosuchentity;")).toBe(
      "caf&eacute; & bar — — &nosuchentity;",
    );
    // &nbsp; decodes to U+00A0; collapse() is what normalises it to a space.
    expect(decodeEntities("a &lt;b&gt; c&nbsp;d")).toBe(`a <b> c${NBSP}d`);
    expect(collapse(decodeEntities("a&nbsp;&nbsp;b"))).toBe("a b");
  });

  it("recovers when a closing tag has no matching open tag", () => {
    const root = parseHtml("<div>a</span>b</div>");
    expect(collapse(textContent(root))).toBe("ab");
  });
});

describe("querySelectorAll", () => {
  const html = `
    <html><body>
      <nav id="top" class="nav main"><a href="/a" rel="nofollow">A</a><a href="/b">B</a></nav>
      <section class="content wide" data-kind="article">
        <h1 id="title">Title</h1>
        <p class="lede">Lede</p>
        <p>Body one</p>
        <p>Body two</p>
        <ul><li class="item">1</li><li class="item special">2</li><li class="item">3</li></ul>
        <table><tr><th>H</th></tr><tr><td>c1</td><td>c2</td></tr></table>
      </section>
    </body></html>`;
  const root = parseHtml(html);
  const texts = (selector: string) => querySelectorAll(root, selector).map((node) => collapse(textContent(node)));

  it("matches tags, ids, classes and compound selectors", () => {
    expect(texts("h1")).toEqual(["Title"]);
    expect(texts("#title")).toEqual(["Title"]);
    expect(texts(".item.special")).toEqual(["2"]);
    expect(texts("section.content.wide > h1")).toEqual(["Title"]);
  });

  it("honours descendant, child, adjacent and general sibling combinators", () => {
    expect(texts("section p")).toEqual(["Lede", "Body one", "Body two"]);
    expect(texts("ul > li")).toEqual(["1", "2", "3"]);
    expect(texts("p.lede + p")).toEqual(["Body one"]);
    expect(texts("p.lede ~ p")).toEqual(["Body one", "Body two"]);
    expect(texts("nav a")).toEqual(["A", "B"]);
  });

  it("supports attribute operators", () => {
    expect(querySelectorAll(root, "[data-kind=article]")).toHaveLength(1);
    expect(querySelectorAll(root, '[href^="/a"]')).toHaveLength(1);
    expect(querySelectorAll(root, '[href$="b"]')).toHaveLength(1);
    expect(querySelectorAll(root, '[class*="ide"]')).toHaveLength(1);
    expect(querySelectorAll(root, '[class~="nav"]')).toHaveLength(1);
    expect(querySelectorAll(root, "[rel]")).toHaveLength(1);
  });

  it("supports structural and logical pseudo-classes", () => {
    expect(texts("li:first-child")).toEqual(["1"]);
    expect(texts("li:last-child")).toEqual(["3"]);
    expect(texts("li:nth-of-type(2)")).toEqual(["2"]);
    expect(texts("li:nth-child(odd)")).toEqual(["1", "3"]);
    expect(texts("li:not(.special)")).toEqual(["1", "3"]);
    expect(texts("tr td:nth-of-type(2)")).toEqual(["c2"]);
    expect(querySelectorAll(root, "section:has(h1)")).toHaveLength(1);
    expect(querySelectorAll(root, "section:has(video)")).toHaveLength(0);
  });

  it("supports comma-separated selector lists in document order", () => {
    expect(texts("h1, p.lede")).toEqual(["Title", "Lede"]);
  });

  it("throws a typed error on invalid selectors", () => {
    expect(() => querySelectorAll(root, "")).toThrow();
    expect(() => querySelectorAll(root, "[unterminated")).toThrow();
  });
});
