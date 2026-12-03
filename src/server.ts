import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { analyzeText, THRESHOLDS } from "./analyze.ts";
import { changedFiles, scanFiles, walk, type SkippedFile } from "./files.ts";
import { scanSite } from "./site.ts";

export const SERVER_INSTRUCTIONS = `ai-detector: finds copy that reads as AI-written before it ships, so sites don't look like low-effort AI content to Google or readers.
Use analyze_text on any copy you write or edit (landing pages, blog posts, emails), scan_files on a repo or folder, scan_site on a live URL.
Scores: risk 0-${THRESHOLDS.review - 1} clean, ${THRESHOLDS.review}-${THRESHOLDS.likelyAi - 1} review, ${THRESHOLDS.likelyAi}+ likely-ai.
Each finding carries advice. Rewrite the flagged sentences in plain, specific language (do not just swap synonyms) and re-run until clean.
Never invent facts, numbers, testimonials or names to sound specific; ask the user for real ones.`;

const model = z.boolean().optional().describe("Also run the local classifier (GPTTrace Ettin-150M, ~150 MB one-time download). Default true; texts under 150 words skip it.");

const { version } = createRequire(import.meta.url)("../package.json") as { version: string }; // same path from src/ and dist/

export function createServer() {
  const server = new McpServer({ name: "ai-detector", version }, { instructions: SERVER_INSTRUCTIONS });
  const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
  const safe =
    <A,>(fn: (a: A) => Promise<unknown>) =>
    async (a: A) => {
      try {
        return json(await fn(a));
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
      }
    };

  server.registerTool(
    "analyze_text",
    { title: "Analyze text for AI tells", description: "Score one piece of copy (0-100 AI risk) and list each AI tell with its line and how to fix it.", inputSchema: z.object({ text: z.string().min(1), model }), annotations: { readOnlyHint: true, openWorldHint: false } },
    safe(async ({ text, model }: { text: string; model?: boolean }) => analyzeText(text, { model })),
  );

  server.registerTool(
    "scan_files",
    {
      title: "Scan repo or folder copy",
      description: "Scan user-facing copy in files: Markdown/MDX, HTML, Astro/Vue/Svelte/JSX/TSX text and prose strings, locale JSON. Tests, build output and agent docs are skipped. changed=true scans only files changed versus the upstream branch (what a push would ship).",
      inputSchema: z.object({ path: z.string().describe("Absolute path to a repo, folder or file"), changed: z.boolean().optional(), limit: z.number().int().min(1).max(2000).optional(), model }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async ({ path, changed, limit, model }: { path: string; changed?: boolean; limit?: number; model?: boolean }) => {
      const files = (changed ? changedFiles(path) : walk(path)).slice(0, limit ?? 300);
      const skipped: SkippedFile[] = [];
      const results = await scanFiles(files, { model, base: path, skipped });
      return { filesScanned: results.length, skipped, likelyAi: results.filter((r) => r.verdict === "likely-ai").length, review: results.filter((r) => r.verdict === "review").length, results: results.filter((r) => r.verdict !== "clean").concat(results.filter((r) => r.verdict === "clean").map((r) => ({ ...r, hits: [], summary: [] }))) };
    }),
  );

  server.registerTool(
    "scan_site",
    {
      title: "Scan a live site",
      description: "Fetch a site (sitemap first, else crawl) and score each indexable page, plus near-duplicate/templated pages and thin pages, which Google treats as scaled content abuse.",
      inputSchema: z.object({ url: z.string().url(), limit: z.number().int().min(1).max(500).optional().describe("Max pages, default 50"), model }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe(async ({ url, limit, model }: { url: string; limit?: number; model?: boolean }) => scanSite(url, { limit, model })),
  );
  return server;
}
