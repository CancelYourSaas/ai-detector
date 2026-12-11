import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { MAX_SITEMAP_FETCHES, get, isPrivateAddress, scanSite, sitemapUrls } from "../src/site.ts";

// The test server lives on loopback, so tests allow 127.0.0.1 only; every other private range stays blocked.
const allowLoopback = (ip: string) => ip !== "127.0.0.1" && isPrivateAddress(ip);
const fetcher = (u: string) => get(u, allowLoopback);

async function withServer<T>(handler: (req: IncomingMessage, res: ServerResponse, origin: string) => void, fn: (origin: string, hits: string[]) => Promise<T>) {
  const hits: string[] = [];
  const srv = createServer((req, res) => {
    hits.push(req.url ?? "");
    handler(req, res, origin);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    return await fn(origin, hits);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
}

test("isPrivateAddress: private, loopback, link-local, mapped IPv6 are refused; public passes", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "2002:7f00:1::1", "not-an-ip"])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.63.0.1", "2606:2800:220:1:248:1893:25c8:1946", "::ffff:5db8:d822"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("get refuses private, loopback and link-local hosts, other schemes and credentials", async () => {
  for (const u of ["http://127.0.0.1/", "http://localhost:8080/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/", "http://[::1]/", "http://[::ffff:7f00:1]/", "ftp://example.com/", "http://user:pw@example.com/"])
    await assert.rejects(get(u), /Refusing/, u);
});

test("scanSite refuses a private start URL up front", async () => {
  await assert.rejects(scanSite("http://127.0.0.1:1/"), /Refusing/);
  await assert.rejects(scanSite("http://169.254.169.254/"), /Refusing/);
});

test("get checks every redirect hop, not just the first URL", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/ok") return void res.writeHead(200, { "content-type": "text/html" }).end("<p>hello</p>");
      if (req.url === "/to-ok") return void res.writeHead(302, { location: "/ok" }).end();
      if (req.url === "/to-metadata") return void res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
      if (req.url === "/to-ten") return void res.writeHead(301, { location: "http://10.0.0.5/admin" }).end();
      if (req.url === "/to-ftp") return void res.writeHead(302, { location: "ftp://example.com/x" }).end();
      if (req.url === "/loop") return void res.writeHead(302, { location: "/loop" }).end();
      res.writeHead(404).end();
    },
    async (origin, hits) => {
      const ok = await fetcher(`${origin}/to-ok`);
      assert.equal(ok.ok, true);
      assert.equal(ok.url, `${origin}/ok`);
      assert.match(ok.body, /hello/);
      for (const p of ["/to-metadata", "/to-ten", "/to-ftp"]) await assert.rejects(fetcher(`${origin}${p}`), /Refusing/, p);
      await assert.rejects(fetcher(`${origin}/loop`), /Too many redirects/);
      assert.ok(!hits.some((h) => h.includes("meta-data") || h.includes("admin")));
    },
  );
});

test("get blocks a hostname that resolves to a private address at connect time", async () => {
  // localhost passes no name check here (".localhost" subdomain would be refused earlier), so use a name the OS resolves to loopback
  await assert.rejects(get("http://localhost./"), /Refusing|private/i);
});

test("sitemapUrls caps the number of sitemap fetches", async () => {
  await withServer(
    (req, res, origin) => {
      if (req.url === "/robots.txt") return void res.writeHead(404).end();
      // every sitemap is an index pointing at two fresh sitemaps: unbounded without a cap
      const n = Number(/\/sm(\d+)\.xml/.exec(req.url ?? "")?.[1] ?? 0);
      res.writeHead(200, { "content-type": "application/xml" }).end(`<sitemapindex><sitemap><loc>${origin}/sm${n * 2 + 1}.xml</loc></sitemap><sitemap><loc>${origin}/sm${n * 2 + 2}.xml</loc></sitemap></sitemapindex>`);
    },
    async (origin, hits) => {
      const urls = await sitemapUrls(origin, 50, fetcher);
      assert.deepEqual(urls, []);
      const sitemapHits = hits.filter((h) => h.endsWith(".xml")).length;
      assert.ok(sitemapHits <= MAX_SITEMAP_FETCHES, `${sitemapHits} sitemap fetches`);
      assert.ok(sitemapHits >= 2);
    },
  );
});

test("sitemapUrls stays same-origin: foreign sitemaps and page URLs are never fetched or returned", async () => {
  await withServer(
    (req, res, origin) => {
      if (req.url === "/robots.txt") return void res.writeHead(200).end("Sitemap: http://169.254.169.254/sitemap.xml\nSitemap: http://evil.example/sitemap.xml\n");
      if (req.url === "/sitemap.xml")
        return void res.writeHead(200, { "content-type": "application/xml" }).end(`<urlset><url><loc>${origin}/a</loc></url><url><loc>http://evil.example/b</loc></url><url><loc>http://10.0.0.5/c</loc></url></urlset>`);
      res.writeHead(404).end();
    },
    async (origin) => {
      assert.deepEqual(await sitemapUrls(origin, 50, fetcher), [`${origin}/a`]);
    },
  );
});
