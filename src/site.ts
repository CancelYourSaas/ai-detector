/**
 * Site scan: what Google sees. Sitemap first, else a same-host crawl. Per page: AI-style risk.
 * Across pages: near-duplicates (templated/programmatic pages = "scaled content abuse" territory) and thin pages.
 */
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { analyzeText, type Analysis } from "./analyze.ts";
import { htmlText } from "./extract.ts";

const UA = process.env.AI_DETECTOR_UA || "Mozilla/5.0 (compatible; ai-detector/0.2; content self-audit)";
const MAX_REDIRECTS = 5;
const MAX_BODY = 5_000_000;
/** Cap on sitemap / sitemap-index fetches per scan (robots.txt not counted). */
export const MAX_SITEMAP_FETCHES = 10;

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses (IPv4 and IPv6). */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const h = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
    const mapped = h.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/); // IPv4-mapped / compatible
    if (mapped) return isPrivateAddress(mapped[1]);
    const hex = h.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/); // same, hex form; NAT64
    if (hex) return isPrivateAddress([parseInt(hex[1], 16) >> 8, parseInt(hex[1], 16) & 255, parseInt(hex[2], 16) >> 8, parseInt(hex[2], 16) & 255].join("."));
    const first = parseInt(h.split(":")[0] || "0", 16);
    return h === "::" || h === "::1" || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || first === 0x2002; // unspecified, loopback, ULA, link-local, multicast, 6to4
  }
  return true; // not an IP at all: refuse
}

type Blocked = (ip: string) => boolean;

function refuse(url: string, why: string): never {
  throw new Error(`Refusing ${url}: ${why}`);
}

/** Checks scheme and host name/literal up front; hostnames are checked again at connect time by the pinned lookup in get(). */
function checkTarget(u: URL, blocked: Blocked) {
  if (u.protocol !== "http:" && u.protocol !== "https:") refuse(u.href, "only http and https are scanned");
  if (u.username || u.password) refuse(u.href, "URLs with credentials are not scanned");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) refuse(u.href, "private or local host");
  if (isIP(host) && blocked(host)) refuse(u.href, "private, loopback or link-local address");
}

/** Plain GET over node:http(s). The DNS lookup is validated at connect time (no DNS-rebinding gap), and every redirect hop is validated before it is followed. */
export async function get(url: string, blocked: Blocked = isPrivateAddress) {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    checkTarget(current, blocked);
    const res = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const req = (current.protocol === "https:" ? httpsRequest : httpRequest)(
        current,
        {
          headers: { "user-agent": UA, accept: "text/html,application/xml;q=0.9,*/*;q=0.8", "accept-encoding": "gzip, deflate, br" },
          signal: AbortSignal.timeout(20_000),
          lookup: (host, o, cb) =>
            dnsLookup(host, { ...o, all: true }, (err, addrs) => {
              if (err) return cb(err, "", 4);
              const list = addrs as unknown as { address: string; family: number }[];
              const bad = list.find((x) => blocked(x.address));
              if (bad || !list.length) return cb(new Error(`Refusing ${host}: resolves to a private, loopback or link-local address`), "", 4);
              if (o.all) return (cb as unknown as (e: null, a: typeof list) => void)(null, list);
              cb(null, list[0].address, list[0].family);
            }),
        },
        (r) => {
          const status = r.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            r.resume();
            return resolve({ status, headers: r.headers, body: "" });
          }
          const enc = String(r.headers["content-encoding"] ?? "").toLowerCase();
          const stream = enc === "gzip" ? r.pipe(createGunzip()) : enc === "deflate" ? r.pipe(createInflate()) : enc === "br" ? r.pipe(createBrotliDecompress()) : r;
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY) return void req.destroy(new Error("response too large"));
            chunks.push(c);
          });
          stream.on("end", () => resolve({ status, headers: r.headers, body: Buffer.concat(chunks).toString("utf8") }));
          stream.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end();
    });
    const loc = res.headers.location;
    if (res.status >= 300 && res.status < 400 && typeof loc === "string") {
      current = new URL(loc, current); // next loop iteration re-checks scheme, host and (at connect) resolved address
      continue;
    }
    const ok = res.status >= 200 && res.status < 300;
    const h = (k: string) => String(res.headers[k] ?? "");
    return { ok, status: res.status, type: h("content-type"), robots: h("x-robots-tag"), body: ok ? res.body : "", url: current.href };
  }
  throw new Error(`Too many redirects from ${url}`);
}

export async function sitemapUrls(origin: string, limit: number, fetcher: typeof get = get): Promise<string[]> {
  const seen = new Set<string>();
  const queue = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
  try {
    const robots = await fetcher(`${origin}/robots.txt`);
    for (const m of robots.body.matchAll(/^sitemap:\s*(\S+)/gim)) queue.unshift(m[1]);
  } catch {}
  const sameOrigin = (u: string) => {
    try {
      return new URL(u).origin === origin;
    } catch {
      return false;
    }
  };
  const urls: string[] = [];
  let fetched = 0;
  while (queue.length && urls.length < limit && fetched < MAX_SITEMAP_FETCHES) {
    const sm = queue.shift()!;
    if (seen.has(sm) || !sameOrigin(sm)) continue;
    seen.add(sm);
    fetched++;
    const r = await fetcher(sm).catch(() => null);
    if (!r?.ok) continue;
    for (const m of r.body.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/g)) {
      const u = m[1].replace(/&amp;/g, "&");
      if (/\.xml(?:\.gz)?$/i.test(u)) queue.push(u);
      else if (urls.length < limit && !SKIP.test(u) && sameOrigin(u)) urls.push(u);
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
  const first = new URL(start);
  checkTarget(first, isPrivateAddress); // fail fast on a private start URL instead of reporting a page error
  let origin = first.origin;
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
