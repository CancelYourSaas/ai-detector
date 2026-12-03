import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { analyzeText, THRESHOLDS, type Analysis } from "./analyze.ts";
import { CONTENT_EXT, fileText } from "./extract.ts";

/** Paths that never hold site copy: deps, build output, tests, agent/tooling docs, changelogs. */
export const IGNORE =
  /(?:^|\/)(?:node_modules|dist|build|out|\.next|\.nuxt|\.svelte-kit|\.astro|coverage|vendor|\.git|\.claude|\.omc|\.cursor|\.github|test|tests|__tests__|__mocks__|fixtures|e2e|scripts|migrations|supabase)\/|(?:^|\/)(?:CHANGELOG|LICENSE|CLAUDE|AGENTS|SKILL|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)[^/]*$|(?:^|[/_.-])(?:privacy|terms|cookies?|legal|imprint|impressum|gdpr|dpa|tos)(?:[/_.-][^/]*)?$|(?:^|\/)(?:privacy|terms|legal|cookies?|tos)[^/]*\/|\.(?:test|spec|stories|d)\.[jt]sx?$|(?:^|\/)(?:package(?:-lock)?|tsconfig[^/]*|composer|manifest|components)\.json$/i;

export { PUSH, parsePush } from "./push.ts";

export const isContentFile = (p: string) => CONTENT_EXT.test(p) && !IGNORE.test(p);

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * Content files changed in what is about to be pushed: vs upstream; else every commit no remote has yet
 * (works for new branches and any remote name); else the last commit. -z keeps non-ASCII paths intact.
 */
export function changedFiles(cwd: string): string[] {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]);
  const tries = [
    ["diff", "-z", "--name-only", "--diff-filter=ACMR", "@{upstream}...HEAD"],
    ["log", "-z", "--name-only", "--diff-filter=ACMR", "--format=", "HEAD", "--not", "--remotes"],
    ["diff", "-z", "--name-only", "--diff-filter=ACMR", "HEAD~1", "HEAD"],
    ["ls-files", "-z"], // root commit, no remote: everything
  ];
  let names = "";
  for (const t of tries) {
    try {
      if (t[0] === "log" && !git(root, ["remote"])) continue; // no remotes: --not --remotes would list all history
      names = git(root, t);
      break;
    } catch {}
  }
  return [...new Set(names.split("\0").map((n) => n.trim()).filter(Boolean))]
    .filter(isContentFile)
    .map((p) => join(root, p))
    .filter((p) => existsSync(p));
}

/** All content files under a directory (respects IGNORE). */
export function walk(dir: string, max = 2000): string[] {
  const out: string[] = [];
  const rec = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (out.length >= max) return;
      const p = join(d, e.name);
      const rel = relative(dir, p).replace(/\\/g, "/") + (e.isDirectory() ? "/" : "");
      if (IGNORE.test(rel) || e.name.startsWith(".")) continue;
      if (e.isDirectory()) rec(p);
      else if (CONTENT_EXT.test(e.name)) out.push(p);
    }
  };
  statSync(dir).isDirectory() ? rec(dir) : out.push(dir);
  return out;
}

export type FileResult = { file: string } & Pick<Analysis, "words" | "risk" | "verdict" | "styleScore" | "modelScore" | "voice" | "summary"> & { hits: { line: number; label: string; text: string; advice: string }[] };

export type SkippedFile = { file: string; reason: string };

export async function scanFiles(files: string[], opts: { model?: boolean; base?: string; skipped?: SkippedFile[] } = {}): Promise<FileResult[]> {
  const out: FileResult[] = [];
  for (const f of files) {
    if (statSync(f).size > 1_000_000) continue; // ponytail: >1 MB is generated/minified, not hand-written copy
    const text = fileText(f, readFileSync(f, "utf8"));
    if (text.split(/\s+/).filter(Boolean).length < 25) {
      opts.skipped?.push({ file: opts.base ? relative(opts.base, f) : f, reason: "too short to score" }); // ponytail: too little copy to judge
      continue;
    }
    const a = await analyzeText(text, opts);
    out.push({ file: opts.base ? relative(opts.base, f) : f, words: a.words, risk: a.risk, verdict: a.verdict, styleScore: a.styleScore, modelScore: a.modelScore, voice: a.voice, summary: a.summary, hits: a.hits.filter((h) => h.rule !== "triad" && h.rule !== "ai-word-weak").slice(0, 25).map(({ line, label, text, advice }) => ({ line, label, text, advice })) });
  }
  return out.sort((a, b) => b.risk - a.risk);
}

export function formatReport(results: FileResult[], max = 10) {
  const lines: string[] = [];
  for (const r of results.slice(0, max)) {
    lines.push(`${r.file}  risk ${r.risk}/100 (${r.verdict}; style ${r.styleScore}${r.modelScore === null ? "" : `, classifier ${r.modelScore}`}, ${r.words} words)`);
    for (const s of r.summary.slice(0, 5)) lines.push(`  - ${s.label}${s.count > 1 ? ` x${s.count}` : ""}: ${s.advice}`);
    for (const h of r.hits.slice(0, 8)) lines.push(`    L${h.line}: "${h.text}"`);
  }
  return lines.join("\n");
}

export const blocking = (r: FileResult[], threshold = Number(process.env.AI_DETECTOR_THRESHOLD) || THRESHOLDS.likelyAi) => r.filter((x) => x.risk >= threshold);
