import { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { MENTION_SRC, URL_SRC } from "./mentions";

/*
 * Telegram-style lightweight message formatting.
 *
 *   **bold**  __italic__  _italic_  ~~strike~~  ||spoiler||  `code`  ```code block```
 *
 * Two pure stages produce an intermediate tree (`parseFormatting`), which a
 * thin renderer turns into React nodes - never HTML strings, so message text
 * can't inject markup.
 *
 * 1. `scan` splits the text into plain text and opaque atoms: code blocks,
 *    inline code, URLs and @mentions. One left-to-right pass with a combined
 *    regex, so whichever starts first wins: a URL inside backticks stays code
 *    (not a link), and markers inside a URL (https://x.com/a__b__c) are never
 *    seen by the formatter.
 * 2. `parseInline` finds paired markers in the remaining text with
 *    CommonMark-ish flanking rules: an opener must be followed by a
 *    non-space, a closer preceded by one. Underscore markers additionally
 *    may not sit inside a word, so snake_case and some__thing stay literal.
 *    Each opener takes the nearest valid closer of its kind; anything left
 *    unmatched renders literally.
 */

export type FormatNode =
  | { type: "text"; text: string }
  | { type: "bold" | "italic" | "strike" | "spoiler"; children: FormatNode[] }
  | { type: "code"; text: string }
  | { type: "pre"; text: string; lang?: string }
  | { type: "link"; text: string; href: string }
  | { type: "mention"; text: string };

type Marker = "**" | "__" | "_" | "~~" | "||";
type StyleType = "bold" | "italic" | "strike" | "spoiler";

const MARKER_TYPE: Record<Marker, StyleType> = {
  "**": "bold",
  __: "italic",
  _: "italic",
  "~~": "strike",
  "||": "spoiler",
};

/** Hard cap so a pathological paste can't stall rendering: longer text is
 * shown as-is. Messages are limited to MAX_MESSAGE_LENGTH (4000) by the
 * composer, but that isn't enforced server-side, so keep a margin. */
export const MAX_FORMAT_LENGTH = 5000;

const SCAN_RE = new RegExp(`(\`\`\`[\\s\\S]*?\`\`\`)|(\`[^\`\\n]+\`)|(${URL_SRC})|(${MENTION_SRC})`, "g");
const MARKER_RE = /\*\*|~~|\|\||__|_/g;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const ALNUM_RE = /[\p{L}\p{N}]/u;
const SPACE_RE = /\s/;
/** Chars we peel off the end of a URL match: closing markers and trailing punctuation. */
const URL_TRAILING_CHARS = new Set("*_~|`.,:;!?'\")]");
const URL_MIN_RE = /^(?:https?:\/\/|www\.)[^\s]+$/;
const LANG_RE = /^[a-zA-Z0-9+#._-]{1,20}$/;

/** Sentinel for "the neighbour is an atom" (link/mention/code): a
 * non-space, non-word character for flanking purposes. */
const ATOM = "\u0000";

type Atom = { kind: "text"; text: string } | { kind: "node"; node: FormatNode };

function pushText(out: Atom[], text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === "text") last.text += text;
  else out.push({ kind: "text", text });
}

function parsePre(raw: string): FormatNode | null {
  let body = raw.slice(3, -3);
  let lang: string | undefined;
  const nl = body.indexOf("\n");
  if (nl > 0 && LANG_RE.test(body.slice(0, nl))) {
    lang = body.slice(0, nl);
    body = body.slice(nl + 1);
  }
  if (body.startsWith("\n")) body = body.slice(1);
  if (body.endsWith("\n")) body = body.slice(0, -1);
  if (!body.trim()) return null;
  return lang ? { type: "pre", text: body, lang } : { type: "pre", text: body };
}

/** Stage 1: split into text and opaque atoms (code, pre, link, mention). */
function scan(text: string): Atom[] {
  const out: Atom[] = [];
  const re = new RegExp(SCAN_RE.source, "g");
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const [whole, pre, code, url, mention] = m;
    let node: FormatNode | null = null;
    let consumed = whole.length;

    if (pre !== undefined) {
      node = parsePre(pre);
    } else if (code !== undefined) {
      const inner = code.slice(1, -1);
      if (inner.trim()) node = { type: "code", text: inner };
    } else if (url !== undefined) {
      // walk back over trailing markers/punctuation - a plain loop, since an
      // end-anchored regex here rescans the whole run for every char (O(n^2))
      let endPos = url.length;
      while (endPos > 0 && URL_TRAILING_CHARS.has(url[endPos - 1])) endPos--;
      const u = url.slice(0, endPos);
      if (URL_MIN_RE.test(u) && !/^www\.$/.test(u)) {
        node = { type: "link", text: u, href: u.startsWith("www.") ? `https://${u}` : u };
        consumed = u.length;
      }
    } else if (mention !== undefined) {
      const prev = start > 0 ? text[start - 1] : "";
      // `ivan@mail.com` is an e-mail, not a mention of @mail
      if (!prev || !(ALNUM_RE.test(prev) || prev === "." || prev === "@")) {
        let name = mention;
        // a trailing `_`/`__` is far more likely a closing italic marker
        // (`__@ivan__`) than part of the handle
        const trimmed = name.replace(/_+$/, "");
        if (trimmed.length >= 4) name = trimmed;
        node = { type: "mention", text: name };
        consumed = name.length;
      }
    }

    if (node) {
      pushText(out, text.slice(pos, start));
      out.push({ kind: "node", node });
      pos = start + consumed;
      re.lastIndex = pos;
    } else {
      // not a real atom: leave it as text and keep scanning right after its
      // first char, so a later valid atom inside it can still be found
      re.lastIndex = start + 1;
    }
  }
  pushText(out, text.slice(pos));
  return out;
}

type Token =
  | { kind: "text"; text: string }
  | { kind: "node"; node: FormatNode }
  | { kind: "mark"; mark: Marker; open: boolean; close: boolean };

function lastChar(t: Token): string {
  if (t.kind === "text") return t.text[t.text.length - 1];
  if (t.kind === "mark") return t.mark[t.mark.length - 1];
  return ATOM;
}

function firstChar(t: Token): string {
  if (t.kind === "text") return t.text[0];
  if (t.kind === "mark") return t.mark[0];
  return ATOM;
}

const isSpace = (c: string | undefined) => c === undefined || SPACE_RE.test(c);
const isWord = (c: string | undefined) => c !== undefined && c !== ATOM && WORD_CHAR_RE.test(c);

/** Splits text atoms on marker runs and computes whether each marker can
 * open/close from its neighbouring characters. */
function tokenize(atoms: Atom[]): Token[] {
  const tokens: Token[] = [];
  for (const a of atoms) {
    if (a.kind === "node") {
      tokens.push(a);
      continue;
    }
    let pos = 0;
    const re = new RegExp(MARKER_RE.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(a.text)) !== null) {
      if (m.index > pos) tokens.push({ kind: "text", text: a.text.slice(pos, m.index) });
      tokens.push({ kind: "mark", mark: m[0] as Marker, open: false, close: false });
      pos = m.index + m[0].length;
    }
    if (pos < a.text.length) tokens.push({ kind: "text", text: a.text.slice(pos) });
  }

  tokens.forEach((t, i) => {
    if (t.kind !== "mark") return;
    const before = i > 0 ? lastChar(tokens[i - 1]) : undefined;
    const after = i < tokens.length - 1 ? firstChar(tokens[i + 1]) : undefined;
    t.open = !isSpace(after);
    t.close = !isSpace(before);
    if (t.mark === "_" || t.mark === "__") {
      // no intraword underscores: snake_case, some__thing, file_name_v2
      t.open = t.open && !isWord(before);
      t.close = t.close && !isWord(after);
    }
  });
  return tokens;
}

function pushNode(out: FormatNode[], node: FormatNode) {
  const last = out[out.length - 1];
  if (node.type === "text") {
    if (!node.text) return;
    if (last && last.type === "text") {
      last.text += node.text;
      return;
    }
  }
  out.push(node);
}

/** For every marker kind, `next[k][i]` is the index of the first token at or
 * after `i` that can close that kind (tokens.length if none). Lets each
 * opener find its closer in O(1) instead of scanning to the end - otherwise
 * a long run of unmatched openers (`**a **a **a ...`) is quadratic. */
type CloserIndex = Record<Marker, Int32Array>;

function buildCloserIndex(tokens: Token[]): CloserIndex {
  const n = tokens.length;
  const index = {} as CloserIndex;
  for (const mark of Object.keys(MARKER_TYPE) as Marker[]) {
    const arr = new Int32Array(n + 1);
    arr[n] = n;
    for (let i = n - 1; i >= 0; i--) {
      const t = tokens[i];
      arr[i] = t.kind === "mark" && t.mark === mark && t.close ? i : arr[i + 1];
    }
    index[mark] = arr;
  }
  return index;
}

/** Stage 2: pair markers within tokens[start, end). */
function parseInline(tokens: Token[], start: number, end: number, closers: CloserIndex): FormatNode[] {
  const out: FormatNode[] = [];
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.kind === "text") {
      pushNode(out, { type: "text", text: t.text });
      i++;
      continue;
    }
    if (t.kind === "node") {
      pushNode(out, t.node);
      i++;
      continue;
    }
    let closer = -1;
    if (t.open && i + 2 < end) {
      // nearest valid closer of the same kind, leaving at least one token between
      const j = closers[t.mark][i + 2];
      if (j < end) closer = j;
    }
    if (closer === -1) {
      pushNode(out, { type: "text", text: t.mark });
      i++;
      continue;
    }
    pushNode(out, { type: MARKER_TYPE[t.mark], children: parseInline(tokens, i + 1, closer, closers) });
    i = closer + 1;
  }
  return out;
}

/** Parses message text into a formatting tree (pure, no React). */
export function parseFormatting(text: string): FormatNode[] {
  // Firestore data is untrusted: a non-string content must not crash the UI
  if (typeof text !== "string" || !text) return [];
  if (text.length > MAX_FORMAT_LENGTH) return [{ type: "text", text }];
  const tokens = tokenize(scan(text));
  return parseInline(tokens, 0, tokens.length, buildCloserIndex(tokens));
}

function spoilerMask(len: number) {
  return "░".repeat(Math.min(12, Math.max(3, len)));
}

function flatten(nodes: FormatNode[], hideSpoilers: boolean): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case "bold":
        case "italic":
        case "strike":
          return flatten(n.children, hideSpoilers);
        case "spoiler": {
          const inner = flatten(n.children, hideSpoilers);
          return hideSpoilers ? spoilerMask(inner.length) : inner;
        }
        default:
          return n.text;
      }
    })
    .join("");
}

/** Plain text with formatting markers removed - for reply quotes, chat-list
 * previews and notifications. Spoilers are masked unless `hideSpoilers` is
 * false, so a preview never leaks them. */
export function stripFormatting(text: string, { hideSpoilers = true }: { hideSpoilers?: boolean } = {}): string {
  return flatten(parseFormatting(text), hideSpoilers);
}

const SPOILER_LABEL = "Спойлер - натисни, щоб показати";

function toggleSpoiler(el: HTMLElement) {
  const revealed = el.classList.toggle("revealed");
  el.setAttribute("aria-expanded", String(revealed));
  // While hidden the label stands in for the text; once revealed it must go,
  // or a screen reader keeps announcing "Спойлер" instead of the content.
  // React never re-applies it: the prop itself never changes.
  if (revealed) el.removeAttribute("aria-label");
  else el.setAttribute("aria-label", SPOILER_LABEL);
}

function onSpoilerClick(e: MouseEvent<HTMLElement>) {
  const el = e.currentTarget;
  if (!el.classList.contains("revealed")) {
    // first tap only reveals: don't follow a link hidden under the spoiler
    e.preventDefault();
    e.stopPropagation();
    toggleSpoiler(el);
  } else if (!(e.target instanceof Element && e.target.closest("a"))) {
    toggleSpoiler(el);
  }
}

function onSpoilerKey(e: KeyboardEvent<HTMLElement>) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    toggleSpoiler(e.currentTarget);
  }
}

export type MentionRenderer = (token: string, key: number) => ReactNode;

function renderNodes(nodes: FormatNode[], renderMention?: MentionRenderer): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "text":
        return n.text;
      case "bold":
        return <strong key={i} className="fmt-bold">{renderNodes(n.children, renderMention)}</strong>;
      case "italic":
        return <em key={i} className="fmt-italic">{renderNodes(n.children, renderMention)}</em>;
      case "strike":
        return <s key={i} className="fmt-strike">{renderNodes(n.children, renderMention)}</s>;
      case "spoiler":
        // Reveal state lives on the DOM node's class (toggled directly), so
        // this stays a pure function without a component/hook; React never
        // rewrites className here because the prop itself never changes.
        return (
          <span
            key={i}
            className="fmt-spoiler"
            role="button"
            tabIndex={0}
            aria-expanded="false"
            aria-label={SPOILER_LABEL}
            title="Спойлер"
            onClick={onSpoilerClick}
            onKeyDown={onSpoilerKey}
          >
            {renderNodes(n.children, renderMention)}
          </span>
        );
      case "code":
        return <code key={i} className="fmt-code">{n.text}</code>;
      case "pre":
        return (
          <pre key={i} className="fmt-pre" data-lang={n.lang}>
            {n.lang && <span className="fmt-pre-lang">{n.lang}</span>}
            <code>{n.text}</code>
          </pre>
        );
      case "link":
        return (
          <a key={i} className="message-link" href={n.href} target="_blank" rel="noopener noreferrer">
            {n.text}
          </a>
        );
      case "mention":
        if (renderMention) return renderMention(n.text, i);
        return <span key={i} className="mention">{n.text}</span>;
    }
  });
}

/** Renders message text with formatting, mentions and links as React nodes.
 * Returns the plain string when there's nothing to format. */
export function renderFormatted(text: string, renderMention?: MentionRenderer): ReactNode {
  if (typeof text !== "string") return null;
  const nodes = parseFormatting(text);
  if (nodes.length === 0) return text;
  if (nodes.length === 1 && nodes[0].type === "text") return nodes[0].text;
  return renderNodes(nodes, renderMention);
}
