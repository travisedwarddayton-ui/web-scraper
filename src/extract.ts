/**
 * Turns a parsed document into the structured payload the agent actually
 * wants: metadata, headings, links, tables, JSON-LD, and readable markdown.
 */

import {
  type ElementNode,
  type HtmlNode,
  childElements,
  classList,
  collapse,
  getAttr,
  isElement,
  querySelector,
  querySelectorAll,
  rawTextContent,
  textContent,
  walkElements,
} from "./html.js";

export interface LinkRecord {
  href: string;
  text: string;
  rel?: string;
  internal: boolean;
}

export interface ImageRecord {
  src: string;
  alt?: string;
}

export interface TableRecord {
  caption?: string;
  headers: string[];
  rows: string[][];
  truncated: boolean;
}

export interface PageMetadata {
  title?: string;
  description?: string;
  canonical?: string;
  lang?: string;
  author?: string;
  publishedAt?: string;
  siteName?: string;
  robots?: string;
  openGraph: Record<string, string>;
  twitter: Record<string, string>;
}

export interface ExtractedPage {
  metadata: PageMetadata;
  headings: Array<{ level: number; text: string; id?: string }>;
  links: LinkRecord[];
  images: ImageRecord[];
  tables: TableRecord[];
  jsonLd: unknown[];
  emails: string[];
  phones: string[];
  content: string;
  contentChars: number;
  truncated: boolean;
  /** True when the served HTML looks like an empty JS app shell. */
  likelyJsRendered: boolean;
}

export interface ExtractOptions {
  baseUrl: string;
  /** "readable" isolates the main article; "full" keeps the whole body. */
  mode?: "readable" | "full" | "none";
  maxChars?: number;
  maxLinks?: number;
  maxTableRows?: number;
  includeImages?: boolean;
  includeTables?: boolean;
}

export function resolveUrl(base: string, href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^(javascript|mailto|tel|data|blob|about):/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function metaMap(root: ElementNode): Map<string, string> {
  const out = new Map<string, string>();
  for (const meta of querySelectorAll(root, "meta")) {
    const key = (getAttr(meta, "property") ?? getAttr(meta, "name") ?? getAttr(meta, "itemprop") ?? "").toLowerCase();
    const value = getAttr(meta, "content");
    if (key && value && !out.has(key)) out.set(key, collapse(value));
  }
  return out;
}

export function extractMetadata(root: ElementNode, baseUrl: string): PageMetadata {
  const meta = metaMap(root);
  const openGraph: Record<string, string> = {};
  const twitter: Record<string, string> = {};
  for (const [key, value] of meta) {
    if (key.startsWith("og:")) openGraph[key.slice(3)] = value;
    else if (key.startsWith("twitter:")) twitter[key.slice(8)] = value;
  }

  const titleEl = querySelector(root, "title");
  const htmlEl = querySelector(root, "html");
  const canonicalEl = querySelector(root, 'link[rel="canonical"]');
  const canonicalHref = canonicalEl ? getAttr(canonicalEl, "href") : undefined;

  return {
    title: collapse(titleEl ? textContent(titleEl) : "") || openGraph["title"] || undefined,
    description: meta.get("description") ?? openGraph["description"] ?? twitter["description"],
    canonical: canonicalHref ? (resolveUrl(baseUrl, canonicalHref) ?? undefined) : undefined,
    lang: (htmlEl ? getAttr(htmlEl, "lang") : undefined) ?? undefined,
    author: meta.get("author") ?? meta.get("article:author"),
    publishedAt: meta.get("article:published_time") ?? meta.get("date") ?? meta.get("dc.date"),
    siteName: openGraph["site_name"],
    robots: meta.get("robots"),
    openGraph,
    twitter,
  };
}

export function extractJsonLd(root: ElementNode): unknown[] {
  const out: unknown[] = [];
  for (const script of querySelectorAll(root, 'script[type="application/ld+json"]')) {
    // textContent() suppresses <script> bodies by design, so read raw text.
    const raw = rawTextContent(script).trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) out.push(...parsed);
      else out.push(parsed);
    } catch {
      // Malformed JSON-LD is common; skip it rather than failing the scrape.
    }
  }
  return out;
}

export function extractLinks(root: ElementNode, baseUrl: string, limit: number): LinkRecord[] {
  const origin = safeOrigin(baseUrl);
  const seen = new Set<string>();
  const out: LinkRecord[] = [];
  for (const anchor of querySelectorAll(root, "a[href]")) {
    const href = resolveUrl(baseUrl, getAttr(anchor, "href") ?? "");
    if (!href || seen.has(href)) continue;
    seen.add(href);
    out.push({
      href,
      text: collapse(textContent(anchor)).slice(0, 200),
      rel: getAttr(anchor, "rel"),
      internal: origin !== null && safeOrigin(href) === origin,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function extractTables(root: ElementNode, maxRows: number): TableRecord[] {
  const out: TableRecord[] = [];
  for (const table of querySelectorAll(root, "table")) {
    const captionEl = querySelector(table, "caption");
    const rowEls = querySelectorAll(table, "tr");
    let headers: string[] = [];
    const rows: string[][] = [];

    for (const row of rowEls) {
      const cells = childElements(row).filter((cell) => cell.tag === "td" || cell.tag === "th");
      if (cells.length === 0) continue;
      const values = cells.map((cell) => collapse(textContent(cell)));
      const allHeader = cells.every((cell) => cell.tag === "th");
      if (allHeader && headers.length === 0) {
        headers = values;
        continue;
      }
      if (rows.length < maxRows) rows.push(values);
    }

    if (headers.length === 0 && rows.length === 0) continue;
    out.push({
      caption: captionEl ? collapse(textContent(captionEl)) || undefined : undefined,
      headers,
      rows,
      truncated: rowEls.length - (headers.length > 0 ? 1 : 0) > rows.length,
    });
  }
  return out;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{2,4}[\s.-]\d{2,4}[\s.-]?\d{2,4}\b/g;

export function extractContacts(text: string, root: ElementNode): { emails: string[]; phones: string[] } {
  const emails = new Set<string>();
  const phones = new Set<string>();

  for (const match of text.matchAll(EMAIL_RE)) emails.add(match[0].toLowerCase());
  for (const anchor of querySelectorAll(root, 'a[href^="mailto:"]')) {
    const value = (getAttr(anchor, "href") ?? "").slice(7).split("?")[0];
    if (value) emails.add(decodeURIComponent(value).toLowerCase());
  }
  for (const anchor of querySelectorAll(root, 'a[href^="tel:"]')) {
    const value = (getAttr(anchor, "href") ?? "").slice(4);
    if (value) phones.add(collapse(decodeURIComponent(value)));
  }
  for (const match of text.matchAll(PHONE_RE)) {
    const digits = match[0].replace(/\D/g, "");
    if (digits.length >= 8 && digits.length <= 15) phones.add(collapse(match[0]));
  }

  return { emails: [...emails].slice(0, 50), phones: [...phones].slice(0, 50) };
}

// ---------------------------------------------------------------------------
// Readable content selection + markdown rendering
// ---------------------------------------------------------------------------

const BOILERPLATE_TAGS = new Set(["nav", "header", "footer", "aside", "form", "noscript", "script", "style", "template", "svg", "iframe"]);
const BOILERPLATE_HINT = /(^|[-_ ])(nav|menu|sidebar|footer|header|breadcrumb|cookie|consent|banner|advert|ads?|promo|share|social|comment|related|newsletter|subscribe|popup|modal|skip)([-_ ]|$)/i;

function looksBoilerplate(element: ElementNode): boolean {
  if (BOILERPLATE_TAGS.has(element.tag)) return true;
  const role = getAttr(element, "role");
  if (role && /^(navigation|banner|contentinfo|complementary|search)$/i.test(role)) return true;
  const hintSource = [element.attrs["id"] ?? "", ...classList(element)].join(" ");
  return hintSource !== "" && BOILERPLATE_HINT.test(hintSource);
}

/** Score containers by paragraph text density and return the best article root. */
export function findMainContent(root: ElementNode): ElementNode {
  const explicit = querySelector(root, "main, article, [role=main]");
  if (explicit && collapse(textContent(explicit)).length > 200) return explicit;

  const body = querySelector(root, "body") ?? root;
  let best: ElementNode = body;
  let bestScore = 0;

  for (const candidate of walkElements(body)) {
    if (!["div", "section", "article", "main", "td"].includes(candidate.tag)) continue;
    if (looksBoilerplate(candidate)) continue;

    let score = 0;
    for (const block of querySelectorAll(candidate, "p, li, blockquote, pre")) {
      const length = collapse(textContent(block)).length;
      if (length > 40) score += length;
    }
    // Penalise link farms: nav blocks are mostly anchor text.
    const linkChars = querySelectorAll(candidate, "a")
      .reduce((sum, anchor) => sum + collapse(textContent(anchor)).length, 0);
    const totalChars = collapse(textContent(candidate)).length || 1;
    if (linkChars / totalChars > 0.5) score *= 0.2;

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return bestScore > 0 ? best : body;
}

const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "div", "dl", "dt", "dd",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre",
  "section", "table", "tr", "ul",
]);

interface RenderState {
  baseUrl: string;
  includeImages: boolean;
  includeTables: boolean;
  listDepth: number;
}

function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_[\]])/g, "\\$1");
}

function renderInline(node: HtmlNode, state: RenderState): string {
  if (node.type === "text") return node.text.replace(/\s+/g, " ");
  if (BOILERPLATE_TAGS.has(node.tag)) return "";

  const inner = node.children.map((child) => renderInline(child, state)).join("");
  switch (node.tag) {
    case "br":
      return "\n";
    case "strong":
    case "b":
      return inner.trim() ? `**${inner.trim()}**` : "";
    case "em":
    case "i":
      return inner.trim() ? `*${inner.trim()}*` : "";
    case "code":
      return inner.trim() ? `\`${inner.trim()}\`` : "";
    case "a": {
      const href = resolveUrl(state.baseUrl, getAttr(node, "href") ?? "");
      const label = inner.trim();
      if (!label) return "";
      return href ? `[${escapeMarkdown(label)}](${href})` : label;
    }
    case "img": {
      if (!state.includeImages) return "";
      const src = resolveUrl(state.baseUrl, getAttr(node, "src") ?? getAttr(node, "data-src") ?? "");
      if (!src) return "";
      return `![${escapeMarkdown(getAttr(node, "alt") ?? "")}](${src})`;
    }
    default:
      return inner;
  }
}

function renderTableMarkdown(table: ElementNode, state: RenderState): string {
  const rows: string[][] = [];
  for (const row of querySelectorAll(table, "tr")) {
    const cells = childElements(row).filter((cell) => cell.tag === "td" || cell.tag === "th");
    if (cells.length === 0) continue;
    rows.push(cells.map((cell) => renderInline(cell, state).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim()));
  }
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const pad = (row: string[]) => [...row, ...Array<string>(width - row.length).fill("")];
  const [head, ...body] = rows;
  const lines = [
    `| ${pad(head!).join(" | ")} |`,
    `| ${Array<string>(width).fill("---").join(" | ")} |`,
    ...body.map((row) => `| ${pad(row).join(" | ")} |`),
  ];
  return lines.join("\n");
}

function renderBlock(node: HtmlNode, state: RenderState): string {
  if (node.type === "text") {
    const text = node.text.replace(/\s+/g, " ");
    return text.trim() ? text : "";
  }
  if (BOILERPLATE_TAGS.has(node.tag)) return "";

  switch (node.tag) {
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
      const level = Number(node.tag[1]);
      const text = renderInline(node, state).trim();
      return text ? `${"#".repeat(level)} ${text}` : "";
    }
    case "p": {
      const text = renderInline(node, state).trim();
      return text;
    }
    case "hr":
      return "---";
    case "pre": {
      const text = textContent(node).replace(/\n+$/, "");
      return text.trim() ? `\`\`\`\n${text}\n\`\`\`` : "";
    }
    case "blockquote": {
      const inner = renderChildren(node, state);
      return inner ? inner.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n") : "";
    }
    case "ul":
    case "ol": {
      const ordered = node.tag === "ol";
      const indent = "  ".repeat(state.listDepth);
      const items: string[] = [];
      let index = 1;
      for (const item of childElements(node)) {
        if (item.tag !== "li") continue;
        const inner = renderChildren(item, { ...state, listDepth: state.listDepth + 1 }).trim();
        if (!inner) continue;
        const marker = ordered ? `${index}.` : "-";
        const [first = "", ...rest] = inner.split("\n");
        items.push(
          [`${indent}${marker} ${first}`, ...rest.map((line) => (line ? `${indent}  ${line}` : ""))].join("\n"),
        );
        index += 1;
      }
      return items.join("\n");
    }
    case "table":
      return state.includeTables ? renderTableMarkdown(node, state) : "";
    case "img": {
      const rendered = renderInline(node, state);
      return rendered.trim();
    }
    default:
      // Containers (#document, html, body, div, section, figure, …) delegate to
      // renderChildren, which separates block children from inline runs.
      return renderChildren(node, state);
  }
}

function renderChildren(node: ElementNode, state: RenderState): string {
  const parts: string[] = [];
  let inlineBuffer = "";

  const flushInline = () => {
    const text = inlineBuffer.replace(/[ \t]+/g, " ").trim();
    if (text) parts.push(text);
    inlineBuffer = "";
  };

  for (const child of node.children) {
    const isBlock = isElement(child) && (BLOCK_TAGS.has(child.tag) || child.tag === "table");
    if (isBlock) {
      flushInline();
      const rendered = renderBlock(child, state);
      if (rendered.trim()) parts.push(rendered);
    } else {
      inlineBuffer += renderInline(child, state);
    }
  }
  flushInline();

  return parts.join("\n\n");
}

export function toMarkdown(root: ElementNode, options: { baseUrl: string; includeImages: boolean; includeTables: boolean }): string {
  const state: RenderState = { ...options, listDepth: 0 };
  return renderBlock(root, state)
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function extractPage(root: ElementNode, options: ExtractOptions): ExtractedPage {
  const {
    baseUrl,
    mode = "readable",
    maxChars = 20_000,
    maxLinks = 200,
    maxTableRows = 100,
    includeImages = false,
    includeTables = true,
  } = options;

  const metadata = extractMetadata(root, baseUrl);
  const body = querySelector(root, "body") ?? root;
  const contentRoot = mode === "readable" ? findMainContent(root) : body;

  const headings = querySelectorAll(contentRoot, "h1, h2, h3, h4, h5, h6")
    .map((heading) => ({
      level: Number(heading.tag[1]),
      text: collapse(textContent(heading)),
      id: getAttr(heading, "id"),
    }))
    .filter((heading) => heading.text !== "")
    .slice(0, 200);

  let content = "";
  if (mode !== "none") {
    content = toMarkdown(contentRoot, { baseUrl, includeImages, includeTables });
  }
  const contentChars = content.length;
  const truncated = contentChars > maxChars;
  if (truncated) content = `${content.slice(0, maxChars)}\n\n[truncated: ${contentChars - maxChars} more characters]`;

  const plainText = collapse(textContent(body));
  const { emails, phones } = extractContacts(plainText, root);

  return {
    metadata,
    headings,
    links: extractLinks(root, baseUrl, maxLinks),
    images: includeImages ? extractImages(contentRoot, baseUrl, 100) : [],
    tables: includeTables ? extractTables(contentRoot, maxTableRows) : [],
    jsonLd: extractJsonLd(root),
    emails,
    phones,
    content,
    contentChars,
    truncated,
    likelyJsRendered: detectJsShell(root, plainText),
  };
}

export function extractImages(root: ElementNode, baseUrl: string, limit: number): ImageRecord[] {
  const seen = new Set<string>();
  const out: ImageRecord[] = [];
  for (const img of querySelectorAll(root, "img")) {
    const src = resolveUrl(baseUrl, getAttr(img, "src") ?? getAttr(img, "data-src") ?? "");
    if (!src || seen.has(src)) continue;
    seen.add(src);
    out.push({ src, alt: getAttr(img, "alt") || undefined });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Heuristic for "the HTML is an empty app shell" so the agent can fall back to
 * the OpenClaw browser tool instead of reporting a blank page as success.
 */
export function detectJsShell(root: ElementNode, plainText: string): boolean {
  if (plainText.length > 600) return false;
  const shellRoots = querySelectorAll(root, "#root, #app, #__next, #__nuxt, [data-reactroot], [ng-version]");
  const hasShell = shellRoots.some((node) => collapse(textContent(node)).length < 200);
  const scriptCount = querySelectorAll(root, "script[src]").length;
  const noscript = querySelectorAll(root, "noscript").length > 0;
  return (hasShell && scriptCount > 0) || (plainText.length < 200 && scriptCount >= 3 && noscript);
}

/** Apply caller-supplied CSS selectors to pull named fields off any site. */
export interface FieldSpec {
  name: string;
  selector: string;
  attr?: string;
  all?: boolean;
}

export function extractFields(
  root: ElementNode,
  fields: FieldSpec[],
  baseUrl: string,
): { fields: Record<string, string | string[] | null>; errors: Array<{ field: string; error: string }> } {
  const out: Record<string, string | string[] | null> = {};
  const errors: Array<{ field: string; error: string }> = [];

  for (const field of fields) {
    try {
      const matches = querySelectorAll(root, field.selector);
      const read = (element: ElementNode): string => {
        if (field.attr) {
          const raw = getAttr(element, field.attr) ?? "";
          if (/^(href|src|action|poster|data-src)$/i.test(field.attr)) {
            return resolveUrl(baseUrl, raw) ?? raw;
          }
          return raw;
        }
        return collapse(textContent(element));
      };
      if (field.all) {
        out[field.name] = matches.map(read).filter((value) => value !== "");
      } else {
        out[field.name] = matches.length > 0 ? read(matches[0]!) : null;
      }
    } catch (error) {
      out[field.name] = null;
      errors.push({ field: field.name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return { fields: out, errors };
}
