/**
 * Dependency-free, fault-tolerant HTML parser plus a practical CSS selector
 * engine. Deliberately not a spec-complete HTML5 tree builder: it handles the
 * markup real sites ship (unclosed <p>/<li>, raw <script>, unquoted attrs,
 * stray "<") without pulling a parser dependency into the plugin runtime.
 */

export type Attrs = Record<string, string>;

export interface ElementNode {
  type: "element";
  tag: string;
  attrs: Attrs;
  children: HtmlNode[];
  parent: ElementNode | null;
}

export interface TextNode {
  type: "text";
  text: string;
  parent: ElementNode | null;
}

export type HtmlNode = ElementNode | TextNode;

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_ELEMENTS = new Set(["script", "style"]);
const ESCAPABLE_RAW_TEXT = new Set(["title", "textarea"]);

/** Block-level tags whose start implicitly closes an open <p>. */
const P_CLOSERS = [
  "address", "article", "aside", "blockquote", "details", "div", "dl",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre",
  "section", "table", "ul",
];

/** openingTag -> stack-top tags it implicitly closes. */
const AUTO_CLOSE: Record<string, string[]> = {
  li: ["li"],
  dt: ["dt", "dd"],
  dd: ["dt", "dd"],
  option: ["option"],
  optgroup: ["option", "optgroup"],
  tr: ["td", "th", "tr"],
  td: ["td", "th"],
  th: ["td", "th"],
  thead: ["td", "th", "tr"],
  tbody: ["td", "th", "tr", "thead"],
  tfoot: ["td", "th", "tr", "tbody"],
};
for (const tag of P_CLOSERS) {
  AUTO_CLOSE[tag] = [...(AUTO_CLOSE[tag] ?? []), "p"];
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  copy: "©", reg: "®", trade: "™", hellip: "…",
  mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", bull: "•", middot: "·",
  laquo: "«", raquo: "»", deg: "°", plusmn: "±",
  frac12: "½", times: "×", divide: "÷", euro: "€",
  pound: "£", yen: "¥", cent: "¢", sect: "§",
  para: "¶", dagger: "†", permil: "‰", prime: "′",
  ne: "≠", le: "≤", ge: "≥", larr: "←", rarr: "→",
  harr: "↔", darr: "↓", uarr: "↑", shy: "", zwnj: "‌",
  zwj: "‍", ensp: " ", emsp: " ", thinsp: " ",
};

export function decodeEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});?/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const isHex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? match : named;
  });
}

function isNameChar(ch: string): boolean {
  return /[^\s/>=]/.test(ch);
}

/** Parse a document (or fragment) into a synthetic #document root element. */
export function parseHtml(html: string): ElementNode {
  const root: ElementNode = { type: "element", tag: "#document", attrs: {}, children: [], parent: null };
  const stack: ElementNode[] = [root];
  let i = 0;
  const len = html.length;

  const top = (): ElementNode => stack[stack.length - 1]!;

  const pushText = (raw: string, decode = true) => {
    if (!raw) return;
    const parent = top();
    parent.children.push({ type: "text", text: decode ? decodeEntities(raw) : raw, parent });
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) pushText(html.slice(i, lt));

    // Comment / CDATA / doctype.
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Closing tag.
    if (html.startsWith("</", lt)) {
      const end = html.indexOf(">", lt + 2);
      if (end === -1) {
        pushText(html.slice(lt));
        break;
      }
      const tag = html.slice(lt + 2, end).trim().toLowerCase();
      const idx = stack.findLastIndex((node) => node.tag === tag);
      if (idx > 0) stack.length = idx;
      i = end + 1;
      continue;
    }

    // Opening tag: bail out to text if this "<" is not really markup.
    if (!/[a-zA-Z]/.test(html[lt + 1] ?? "")) {
      pushText("<");
      i = lt + 1;
      continue;
    }

    let j = lt + 1;
    while (j < len && isNameChar(html[j]!) && !/\s/.test(html[j]!)) j += 1;
    const tag = html.slice(lt + 1, j).toLowerCase();

    // Attributes.
    const attrs: Attrs = {};
    let selfClosing = false;
    while (j < len) {
      while (j < len && /\s/.test(html[j]!)) j += 1;
      if (j >= len) break;
      if (html[j] === ">") { j += 1; break; }
      if (html[j] === "/" && html[j + 1] === ">") { selfClosing = true; j += 2; break; }
      if (html[j] === "/") { j += 1; continue; }

      const nameStart = j;
      while (j < len && isNameChar(html[j]!) && !/\s/.test(html[j]!)) j += 1;
      const name = html.slice(nameStart, j).toLowerCase();
      if (!name) { j += 1; continue; }

      while (j < len && /\s/.test(html[j]!)) j += 1;
      let value = "";
      if (html[j] === "=") {
        j += 1;
        while (j < len && /\s/.test(html[j]!)) j += 1;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          value = end === -1 ? html.slice(j + 1) : html.slice(j + 1, end);
          j = end === -1 ? len : end + 1;
        } else {
          const start = j;
          while (j < len && !/[\s>]/.test(html[j]!)) j += 1;
          value = html.slice(start, j);
        }
      }
      attrs[name] = decodeEntities(value);
    }

    // Implicit close of the previous sibling-ish element.
    const closes = AUTO_CLOSE[tag];
    if (closes) {
      while (stack.length > 1 && closes.includes(top().tag)) stack.pop();
    }

    const element: ElementNode = { type: "element", tag, attrs, children: [], parent: top() };
    top().children.push(element);

    if (selfClosing || VOID_ELEMENTS.has(tag)) {
      i = j;
      continue;
    }

    if (RAW_TEXT_ELEMENTS.has(tag) || ESCAPABLE_RAW_TEXT.has(tag)) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = html.slice(j);
      const match = closeRe.exec(rest);
      const raw = match ? rest.slice(0, match.index) : rest;
      if (raw) {
        element.children.push({
          type: "text",
          text: RAW_TEXT_ELEMENTS.has(tag) ? raw : decodeEntities(raw),
          parent: element,
        });
      }
      i = match ? j + match.index + match[0].length : len;
      continue;
    }

    stack.push(element);
    i = j;
  }

  return root;
}

// ---------------------------------------------------------------------------
// Traversal helpers
// ---------------------------------------------------------------------------

export function isElement(node: HtmlNode): node is ElementNode {
  return node.type === "element";
}

export function* walkElements(root: ElementNode): Generator<ElementNode> {
  for (const child of root.children) {
    if (!isElement(child)) continue;
    yield child;
    yield* walkElements(child);
  }
}

export function childElements(node: ElementNode): ElementNode[] {
  return node.children.filter(isElement);
}

const NON_TEXT_TAGS = new Set(["script", "style", "noscript", "template", "svg", "iframe"]);

/** Concatenated visible text, with whitespace collapsed. */
export function textContent(node: HtmlNode): string {
  if (node.type === "text") return node.text;
  if (NON_TEXT_TAGS.has(node.tag)) return "";
  let out = "";
  for (const child of node.children) out += textContent(child);
  return out;
}

/**
 * Raw concatenated text including tags textContent() suppresses (script,
 * style). Needed to read JSON-LD and inline data blobs.
 */
export function rawTextContent(node: HtmlNode): string {
  if (node.type === "text") return node.text;
  let out = "";
  for (const child of node.children) out += rawTextContent(child);
  return out;
}

export function collapse(text: string): string {
  return text.replace(/[\s ]+/g, " ").trim();
}

export function getAttr(node: ElementNode, name: string): string | undefined {
  return node.attrs[name.toLowerCase()];
}

export function classList(node: ElementNode): string[] {
  const raw = node.attrs["class"];
  return raw ? raw.split(/\s+/).filter(Boolean) : [];
}

// ---------------------------------------------------------------------------
// CSS selector engine
// ---------------------------------------------------------------------------

type AttrOp = "=" | "^=" | "$=" | "*=" | "~=" | "|=";

interface AttrTest {
  name: string;
  op?: AttrOp;
  value?: string;
  insensitive?: boolean;
}

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: AttrTest[];
  pseudos: Array<{ name: string; arg?: string }>;
}

type Combinator = " " | ">" | "+" | "~";

interface Step {
  compound: Compound;
  /** Combinator linking this step to the previous (left) step. */
  combinator: Combinator | null;
}

export class SelectorError extends Error {}

function parseCompound(source: string): Compound {
  const compound: Compound = { classes: [], attrs: [], pseudos: [] };
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "*") {
      i += 1;
      continue;
    }
    if (ch === "#" || ch === ".") {
      i += 1;
      const start = i;
      while (i < source.length && /[-\w -￿\\]/.test(source[i]!)) i += 1;
      const name = source.slice(start, i);
      if (!name) throw new SelectorError(`Empty ${ch === "#" ? "id" : "class"} in selector`);
      if (ch === "#") compound.id = name;
      else compound.classes.push(name);
      continue;
    }
    if (ch === "[") {
      const end = source.indexOf("]", i);
      if (end === -1) throw new SelectorError("Unterminated attribute selector");
      const body = source.slice(i + 1, end);
      i = end + 1;
      const match = /^\s*([-\w:]+)\s*(?:([~^$*|]?=)\s*(.*?)\s*(i|I)?\s*)?$/.exec(body);
      if (!match) throw new SelectorError(`Invalid attribute selector: [${body}]`);
      const [, name, op, rawValue, flag] = match;
      let value = rawValue;
      if (value && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        value = value.slice(1, -1);
      }
      compound.attrs.push({
        name: name!.toLowerCase(),
        op: op as AttrOp | undefined,
        value,
        insensitive: Boolean(flag),
      });
      continue;
    }
    if (ch === ":") {
      i += 1;
      if (source[i] === ":") i += 1; // pseudo-elements are matched as no-ops
      const start = i;
      while (i < source.length && /[-\w]/.test(source[i]!)) i += 1;
      const name = source.slice(start, i).toLowerCase();
      let arg: string | undefined;
      if (source[i] === "(") {
        let depth = 1;
        const argStart = i + 1;
        i += 1;
        while (i < source.length && depth > 0) {
          if (source[i] === "(") depth += 1;
          else if (source[i] === ")") depth -= 1;
          i += 1;
        }
        arg = source.slice(argStart, i - 1).trim();
      }
      compound.pseudos.push({ name, arg });
      continue;
    }
    const start = i;
    while (i < source.length && /[-\w -￿]/.test(source[i]!)) i += 1;
    if (i === start) throw new SelectorError(`Unexpected character '${ch}' in selector`);
    compound.tag = source.slice(start, i).toLowerCase();
  }
  return compound;
}

/** Split on commas that are not inside brackets or parentheses. */
function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  let quote: string | null = null;
  for (const ch of selector) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === "(" || ch === "[") depth += 1;
    if (ch === ")" || ch === "]") depth -= 1;
    if (ch === "," && depth === 0) { parts.push(current); current = ""; continue; }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function parseComplex(selector: string): Step[] {
  const steps: Step[] = [];
  let pending: Combinator | null = null;
  let i = 0;
  let buffer = "";
  let depth = 0;

  const flush = () => {
    const text = buffer.trim();
    buffer = "";
    if (!text) return;
    steps.push({ compound: parseCompound(text), combinator: steps.length === 0 ? null : (pending ?? " ") });
    pending = null;
  };

  while (i < selector.length) {
    const ch = selector[i]!;
    if (ch === "(" || ch === "[") depth += 1;
    if (ch === ")" || ch === "]") depth -= 1;
    if (depth === 0 && /\s/.test(ch)) {
      flush();
      if (buffer === "" && steps.length > 0 && pending === null) pending = " ";
      i += 1;
      continue;
    }
    if (depth === 0 && (ch === ">" || ch === "+" || ch === "~")) {
      flush();
      pending = ch as Combinator;
      i += 1;
      continue;
    }
    buffer += ch;
    i += 1;
  }
  flush();
  if (steps.length === 0) throw new SelectorError(`Empty selector: '${selector}'`);
  return steps;
}

function matchAttr(element: ElementNode, test: AttrTest): boolean {
  const raw = element.attrs[test.name];
  if (raw === undefined) return false;
  if (!test.op || test.value === undefined) return true;
  const actual = test.insensitive ? raw.toLowerCase() : raw;
  const expected = test.insensitive ? test.value.toLowerCase() : test.value;
  switch (test.op) {
    case "=": return actual === expected;
    case "^=": return expected !== "" && actual.startsWith(expected);
    case "$=": return expected !== "" && actual.endsWith(expected);
    case "*=": return expected !== "" && actual.includes(expected);
    case "~=": return actual.split(/\s+/).includes(expected);
    case "|=": return actual === expected || actual.startsWith(`${expected}-`);
    default: return false;
  }
}

function nthIndex(element: ElementNode, ofType: boolean, fromEnd: boolean): number {
  const parent = element.parent;
  if (!parent) return 1;
  let siblings = childElements(parent);
  if (ofType) siblings = siblings.filter((node) => node.tag === element.tag);
  if (fromEnd) siblings = siblings.reverse();
  return siblings.indexOf(element) + 1;
}

function matchesNth(index: number, expression: string): boolean {
  const expr = expression.trim().toLowerCase();
  if (expr === "odd") return index % 2 === 1;
  if (expr === "even") return index % 2 === 0;
  const match = /^([+-]?\d*)n\s*([+-]\s*\d+)?$|^([+-]?\d+)$/.exec(expr.replace(/\s+/g, ""));
  if (!match) return false;
  if (match[3] !== undefined) return index === Number(match[3]);
  const aRaw = match[1] ?? "";
  const a = aRaw === "" || aRaw === "+" ? 1 : aRaw === "-" ? -1 : Number(aRaw);
  const b = match[2] ? Number(match[2].replace(/\s+/g, "")) : 0;
  if (a === 0) return index === b;
  const n = (index - b) / a;
  return Number.isInteger(n) && n >= 0;
}

function matchesCompound(element: ElementNode, compound: Compound): boolean {
  if (compound.tag && element.tag !== compound.tag) return false;
  if (compound.id && element.attrs["id"] !== compound.id) return false;
  if (compound.classes.length > 0) {
    const classes = classList(element);
    if (!compound.classes.every((name) => classes.includes(name))) return false;
  }
  for (const test of compound.attrs) {
    if (!matchAttr(element, test)) return false;
  }
  for (const pseudo of compound.pseudos) {
    if (!matchesPseudo(element, pseudo)) return false;
  }
  return true;
}

function matchesPseudo(element: ElementNode, pseudo: { name: string; arg?: string }): boolean {
  switch (pseudo.name) {
    case "first-child": return nthIndex(element, false, false) === 1;
    case "last-child": return nthIndex(element, false, true) === 1;
    case "first-of-type": return nthIndex(element, true, false) === 1;
    case "last-of-type": return nthIndex(element, true, true) === 1;
    case "only-child": return element.parent ? childElements(element.parent).length === 1 : true;
    case "nth-child": return pseudo.arg ? matchesNth(nthIndex(element, false, false), pseudo.arg) : false;
    case "nth-last-child": return pseudo.arg ? matchesNth(nthIndex(element, false, true), pseudo.arg) : false;
    case "nth-of-type": return pseudo.arg ? matchesNth(nthIndex(element, true, false), pseudo.arg) : false;
    case "nth-last-of-type": return pseudo.arg ? matchesNth(nthIndex(element, true, true), pseudo.arg) : false;
    case "not": return pseudo.arg ? !matchesSelector(element, pseudo.arg) : true;
    case "is":
    case "where":
    case "matches": return pseudo.arg ? matchesSelector(element, pseudo.arg) : true;
    case "has": return pseudo.arg ? querySelectorAll(element, pseudo.arg).length > 0 : true;
    case "empty": return element.children.every((child) => child.type === "text" && child.text.trim() === "");
    case "root": return element.parent?.tag === "#document";
    case "contains": {
      if (!pseudo.arg) return true;
      const needle = pseudo.arg.replace(/^["']|["']$/g, "");
      return textContent(element).includes(needle);
    }
    default:
      // Unknown pseudo-classes (:hover, ::before, …) never match content.
      return false;
  }
}

function matchSteps(element: ElementNode, steps: Step[], index: number): boolean {
  const step = steps[index]!;
  if (!matchesCompound(element, step.compound)) return false;
  if (index === 0) return true;

  const prevIndex = index - 1;
  switch (step.combinator) {
    case ">": {
      const parent = element.parent;
      return parent !== null && parent.tag !== "#document" && matchSteps(parent, steps, prevIndex);
    }
    case "+": {
      const sibling = previousElementSibling(element);
      return sibling !== null && matchSteps(sibling, steps, prevIndex);
    }
    case "~": {
      let sibling = previousElementSibling(element);
      while (sibling) {
        if (matchSteps(sibling, steps, prevIndex)) return true;
        sibling = previousElementSibling(sibling);
      }
      return false;
    }
    default: {
      let ancestor = element.parent;
      while (ancestor && ancestor.tag !== "#document") {
        if (matchSteps(ancestor, steps, prevIndex)) return true;
        ancestor = ancestor.parent;
      }
      return false;
    }
  }
}

function previousElementSibling(element: ElementNode): ElementNode | null {
  const parent = element.parent;
  if (!parent) return null;
  const siblings = childElements(parent);
  const index = siblings.indexOf(element);
  return index > 0 ? siblings[index - 1]! : null;
}

export function matchesSelector(element: ElementNode, selector: string): boolean {
  return splitSelectorList(selector).some((part) => {
    const steps = parseComplex(part);
    return matchSteps(element, steps, steps.length - 1);
  });
}

/** Document-order matches for a comma-separated selector list. */
export function querySelectorAll(root: ElementNode, selector: string): ElementNode[] {
  const groups = splitSelectorList(selector).map(parseComplex);
  if (groups.length === 0) throw new SelectorError(`Empty selector: '${selector}'`);
  const out: ElementNode[] = [];
  for (const element of walkElements(root)) {
    if (groups.some((steps) => matchSteps(element, steps, steps.length - 1))) out.push(element);
  }
  return out;
}

export function querySelector(root: ElementNode, selector: string): ElementNode | null {
  return querySelectorAll(root, selector)[0] ?? null;
}
