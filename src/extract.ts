import { parse } from "node-html-parser";

/** Visible copy of an HTML page: <main> if present, else body; without nav, footer, scripts or code. Headers stay (hero copy lives there). */
export function htmlText(html: string): { title: string; text: string } {
  const root = parse(html, { blockTextElements: { script: false, style: false, noscript: false } });
  const title = root.querySelector("title")?.text.trim() ?? "";
  root.querySelectorAll("nav, footer, aside, code, pre, svg, [aria-hidden=true], .cookie, #cookie-banner").forEach((n) => n.remove());
  const main = root.querySelector("main, [role=main]") ?? root.querySelector("body") ?? root;
  // Block elements end a sentence/line so headings and list items don't glue together.
  main.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,div,section,br,tr,blockquote,dd,dt,figcaption").forEach((n) => n.insertAdjacentHTML("afterend", "\n"));
  const text = decode(main.text)
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return { title, text };
}

const decode = (s: string) =>
  s.replace(/&(nbsp|amp|lt|gt|quot|#39|apos|mdash|ndash|rsquo|lsquo|rdquo|ldquo|hellip);/g, (_, e) => ({ nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…" })[e as string] ?? _).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));

/** Markdown/MDX prose without front matter, code, imports or link targets. Keeps line numbers stable. */
export function markdownText(md: string) {
  const blank = (s: string) => s.replace(/[^\n]/g, "");
  return md
    .replace(/^---\n[\s\S]*?\n---\n/, blank)
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, blank)
    .replace(/^(?:import|export) .*$/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^<>\n]{1,200}>/g, "");
}

/** A string literal that reads as prose, not a class list, path, key or code. */
export function isProse(s: string) {
  const toks = s.trim().split(/\s+/);
  if (toks.length < 4) return false;
  const wordy = toks.filter(
    (t) =>
      /^[\p{L}'’,.!?;:()"“”&%$€0-9—–-]+$/u.test(t) &&
      !/^[a-z]+(?:-[a-z0-9]+)+$/.test(t) && // tailwind-ish class
      !/[:/[\]]/.test(t.slice(0, -1)) &&
      !/^\(?[a-z_$][\w$]*(?:\??\.[a-z_$][\w$]*)+/i.test(t.replace(/[.,;:)]+$/, "")), // obj.prop access
  );
  return wordy.length / toks.length >= 0.9 && /\p{Ll}/u.test(s) && !/=>|&&|\|\||===?|!==?/.test(s);
}

/**
 * Copy from JSX/TSX/Vue/Svelte/Astro source: text between tags and prose-like string literals.
 * Each fragment keeps its source line so findings point at the right place.
 */
export function sourceText(src: string) {
  const out: string[] = src.split("\n").map(() => "");
  const nl: number[] = [];
  for (let i = src.indexOf("\n"); i !== -1; i = src.indexOf("\n", i + 1)) nl.push(i);
  const put = (idx: number, s: string) => {
    let lo = 0, hi = nl.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid] < idx) lo = mid + 1; else hi = mid; }
    out[lo] = (out[lo] ? out[lo] + " " : "") + s.replace(/\s+/g, " ").trim();
  };
  const blankOut = (m: string) => m.replace(/[^\n]/g, " ");
  let code = src.replace(/\/\*[\s\S]*?\*\/|(?<![:"'])\/\/[^\n]*|<!--[\s\S]*?-->/g, blankOut);
  // JSX/template text between tags (not after => or ->). {expr} counts as a word; entities are decoded.
  // Prose runs are blanked afterwards so their apostrophes can't open fake strings. Runs are bounded (no ReDoS).
  code = code.replace(/(?<![=-])>([^<>]{1,2000})</g, (all, text: string, idx: number) => {
    const t = decode(text.replace(/\{[^{}]*\}/g, " X "));
    if (/[{}=;]|=>/.test(t) || !/\p{L}/u.test(t) || t.trim().split(/\s+/).length < 2) return all;
    put(idx + 1, t);
    return ">" + blankOut(text) + "<";
  });
  // String literals, scanned left to right so each closing quote ends its own string.
  for (const m of code.matchAll(/(["'])((?:(?!\1)[^\\\n]|\\.)*)\1|`((?:[^`\\]|\\.)*)`/g)) {
    const s = (m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, "X");
    if (s.length < 12) continue;
    const before = code.slice(Math.max(0, m.index! - 20), m.index!);
    if (/(?:className|class|href|src|import|from|require|key|id|type|name|path|url|d|style)\s*[=:(]\s*\{?$/.test(before)) continue;
    if (isProse(s)) put(m.index!, s);
  }
  // A fragment that doesn't end in punctuation is still its own sentence.
  return out.map((l) => (l && !/[.!?:]$/.test(l) ? l + "." : l)).join("\n");
}

/** Prose values of an i18n/locale JSON file. */
export function jsonText(json: string) {
  try {
    const out: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "string" && isProse(v)) out.push(/[.!?:]$/.test(v.trim()) ? v.trim() : v.trim() + ".");
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(JSON.parse(json));
    return out.join("\n");
  } catch {
    return "";
  }
}

export const CONTENT_EXT = /\.(?:md|mdx|markdown|txt|html?|astro|vue|svelte|tsx|jsx|json)$/i;

/** Text to analyze for a file path + contents, or "" when the file has no user-facing copy. */
export function fileText(path: string, contents: string) {
  const ext = path.toLowerCase().split(".").pop();
  if (ext === "json") return /(?:^|\/)(?:locales?|i18n|lang|messages|translations|content)\//i.test(path) || /(?:^|\/)(?:en|en-[a-z]+)\.json$/i.test(path) ? jsonText(contents) : "";
  if (ext === "md" || ext === "mdx" || ext === "markdown" || ext === "txt") return markdownText(contents);
  if (ext === "html" || ext === "htm") return htmlText(contents).text;
  return sourceText(contents);
}
