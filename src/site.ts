/**
 * Site scan: what Google sees. Sitemap first, else a same-host crawl. Per page: AI-style risk.
 * Across pages: near-duplicates (templated/programmatic pages = "scaled content abuse" territory) and thin pages.
 */
import { analyzeText, type Analysis } from "./analyze.ts";
import { htmlText } from "./extract.ts";

const UA = process.env.AI_DETECTOR_UA || "Mozilla/5.0 (compatible; ai-detector/0.1; content self-audit)";

async function get(url: string) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/xml;q=0.9,*/*;q=0.8" }, redirect: "follow", signal: AbortSignal.timeout(20_000) });
  return { ok: res.ok, status: res.status, type: res.headers.get("content-type") ?? "", robots: res.headers.get("x-robots-tag") ?? "", body: res.ok ? await res.text() : "", url: res.url };
}

async function sitemapUrls(origin: string, limit: number): Promise<string[]> {
  const seen = new Set<string>();
  const queue = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
  try {
    const robots = await get(`${origin}/robots.txt`);
    for (const m of robots.body.matchAll(/^sitemap:\s*(\S+)/gim)) queue.unshift(m[1]);
  } catch {}
  const urls: string[] = [];
  while (queue.length && urls.length < limit) {
    const sm = queue.shift()!;
    if (seen.has(sm)) continue;
    seen.add(sm);
    const r = await get(sm).catch(() => null);
    if (!r?.ok) continue;
    for (const m of r.body.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/g)) {
      const u = m[1].replace(/&amp;/g, "&");
      if (/\.xml(?:\.gz)?$/i.test(u)) queue.push(u);
      else if (urls.length < limit && !SKIP.test(u)) urls.push(u);
    }
  }
  return urls;
}

const SKIP = /\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|mp4|mp3|css|js|json|xml|txt|woff2?)(?:$|\?)/i;

/** Word 5-gram shingles, hashed; Jaccard over these finds templated pages. */
function shingles(text: string) {
  const w = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const s = new Set<string>();
  for (let i = 0; i + 5 <= w.length; i++) s.add(w.slice(i, i + 5).join(" "));
  return s;
}
const jaccard = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
};

export type PageResult = { url: string; title: string } & Pick<Analysis, "words" | "risk" | "verdict" | "styleScore" | "modelScore" | "voice" | "summary"> & { topHits: { label: string; text: string }[] };

export async function scanSite(start: string, opts: { limit?: number; model?: boolean } = {}) {
  const limit = Math.min(opts.limit ?? 50, 500);
  let origin = new URL(start).origin;
  let urls = await sitemapUrls(origin, limit);
  const fromSitemap = urls.length > 0;
  if (!fromSitemap) urls = [start];

  const pages: (PageResult & { sh: Set<string> })[] = [];
  const errors: { url: string; status: number | string }[] = [];
  const seen = new Set<string>();
  const queued = new Set(urls);
  const norm = (u: URL) => { u.hash = ""; for (const k of [...u.searchParams.keys()]) if (/^utm_|^ref$|^fbclid$|^gclid$/.test(k)) u.searchParams.delete(k); return u.href.replace(/\/$/, ""); };
  for (let i = 0; i < urls.length && pages.length < limit; i++) {
    const u = urls[i].split("#")[0];
    if (seen.has(u) || SKIP.test(u)) continue;
    seen.add(u);
    const r = await get(u).catch((e) => ({ ok: false, status: String(e?.cause?.code ?? e?.message ?? e), type: "", robots: "", body: "", url: u }));
    if (i === 0 && r.ok && !fromSitemap) origin = new URL(r.url).origin; // example.com -> www.example.com
    if (!r.ok || !r.type.includes("html")) {
      if (!r.ok) errors.push({ url: u, status: r.status });
      continue;
    }
    const metaRobots = r.body.match(/<meta[^>]*name=["']?(?:robots|googlebot)["']?[^>]*>/i)?.[0] ?? "";
    if (/noindex/i.test(metaRobots) || /noindex/i.test(r.robots)) continue; // Google won't index it either
    const { title, text } = htmlText(r.body);
    const a = await analyzeText(text, { model: opts.model });
    pages.push({ url: u, title, words: a.words, risk: a.risk, verdict: a.verdict, styleScore: a.styleScore, modelScore: a.modelScore, voice: a.voice, summary: a.summary.slice(0, 6), topHits: a.hits.slice(0, 8).map((h) => ({ label: h.label, text: h.text })), sh: shingles(text) });
    if (!fromSitemap)
      for (const m of r.body.matchAll(/href=["']([^"'#]+)["']/g)) {
        try {
          const next = new URL(m[1], r.url);
          const key = norm(next);
          if (next.origin === origin && !queued.has(key) && !SKIP.test(key) && urls.length < limit * 3) {
            queued.add(key);
            urls.push(key);
          }
        } catch {}
      }
  }

  // ponytail: O(n²) pair scan, fine to ~500 pages; MinHash if scans get bigger
  const duplicates: { a: string; b: string; similarity: number }[] = [];
  for (let i = 0; i < pages.length; i++)
    for (let j = i + 1; j < pages.length; j++) {
      const s = jaccard(pages[i].sh, pages[j].sh);
      if (s >= 0.5) duplicates.push({ a: pages[i].url, b: pages[j].url, similarity: +s.toFixed(2) });
    }
  const out = pages.map(({ sh, ...p }) => p).sort((a, b) => b.risk - a.risk);
  const thin = out.filter((p) => p.words < 150).map((p) => ({ url: p.url, words: p.words }));
  const n = out.length || 1;
  return {
    origin,
    source: fromSitemap ? "sitemap" : "crawl",
    pagesScanned: out.length,
    siteRisk: Math.round(out.reduce((a, p) => a + p.risk, 0) / n),
    likelyAi: out.filter((p) => p.verdict === "likely-ai").length,
    review: out.filter((p) => p.verdict === "review").length,
    nearDuplicatePairs: duplicates.sort((a, b) => b.similarity - a.similarity).slice(0, 50),
    thinPages: thin.slice(0, 50),
    pages: out,
    errors: errors.slice(0, 20),
    note: "Google acts site-wide: many templated, near-duplicate or thin pages (scaled content abuse) hurt more than any single AI-sounding page. Fix duplicates and thin pages first, then the highest-risk pages.",
  };
}
