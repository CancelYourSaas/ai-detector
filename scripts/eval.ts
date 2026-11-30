/**
 * Measures each engine on labelled text. Usage:
 *   node scripts/eval.ts <data-dir> [--no-model]
 * <data-dir> holds any of:
 *   eval.json        [{label:"human"|"ai", model, text}]  (e.g. RAID rows)
 *   human/*.html     pre-2022 human pages, split into ~300-word passages
 *   gen/*.txt        AI copy; file name "<model>_<style>_<n>.txt"
 * Prints AUROC, the human false-positive rate and AI catch rate at the shipped thresholds.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { analyzeText, THRESHOLDS } from "../src/analyze.ts";
import { htmlText } from "../src/extract.ts";

type Sample = { label: "human" | "ai"; group: string; text: string };
const dir = process.argv[2];
const useModel = !process.argv.includes("--no-model");
const samples: Sample[] = [];

if (existsSync(join(dir, "eval.json")))
  for (const r of JSON.parse(readFileSync(join(dir, "eval.json"), "utf8"))) samples.push({ label: r.label, group: `raid:${r.model}`, text: r.text });
if (existsSync(join(dir, "human")))
  for (const f of readdirSync(join(dir, "human")).filter((f) => f.endsWith(".html"))) {
    const text = htmlText(readFileSync(join(dir, "human", f), "utf8")).text;
    if (f.startsWith("lp")) {
      // landing pages: whole page is one sample, like a site scan sees it
      if (text.split(/\s+/).length >= 80) samples.push({ label: "human", group: "landing-2021", text });
      continue;
    }
    const words = text.split(/\s+/);
    for (let i = 0; i + 200 <= words.length && i < 3000; i += 300) samples.push({ label: "human", group: "web-pre2022", text: words.slice(i, i + 300).join(" ") });
  }
if (existsSync(join(dir, "gen")))
  for (const f of readdirSync(join(dir, "gen")).filter((f) => /^[\w.-]+_[\w-]+_\d+\.txt$/.test(f))) {
    const raw = readFileSync(join(dir, "gen", f), "utf8").trim();
    // Human samples are HTML text with markup gone; strip markdown here too so the comparison is fair.
    // (Markdown-only rules like bold-lead and hr-sections are therefore not credited in this eval.)
    const text = process.argv.includes("--keep-md") ? raw : raw.replace(/\*\*|__|^#+\s*|^\s*(?:---|\*\*\*)\s*$|^\s*[-*]\s+/gm, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    if (text.split(/\s+/).length > 60) samples.push({ label: "ai", group: `claude2026:${f.split("_").slice(0, 2).join("_")}`, text });
  }

const rows: (Sample & { style: number; model: number | null; risk: number })[] = [];
for (const s of samples) {
  const a = await analyzeText(s.text, { model: useModel });
  rows.push({ ...s, style: a.styleScore, model: a.modelScore, risk: a.risk });
}

function auroc(pos: number[], neg: number[]) {
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return pos.length && neg.length ? wins / (pos.length * neg.length) : NaN;
}
const pct = (xs: number[], t: number) => (xs.length ? `${Math.round((100 * xs.filter((x) => x >= t).length) / xs.length)}%` : "-");
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))];

const human = rows.filter((r) => r.label === "human");
console.log(`samples: ${rows.length} (${human.length} human)\n`);
for (const key of ["style", "model", "risk"] as const) {
  const hs = human.map((r) => r[key]).filter((x): x is number => x !== null);
  console.log(`== ${key}: human n=${hs.length}, p50=${q(hs, 0.5)}, p95=${q(hs, 0.95)}, flagged review=${pct(hs, THRESHOLDS.review)} likely-ai=${pct(hs, THRESHOLDS.likelyAi)}`);
  for (const g of [...new Set(human.map((r) => r.group))].sort()) {
    const xs = human.filter((r) => r.group === g).map((r) => r[key]).filter((x): x is number => x !== null);
    if (xs.length) console.log(`   human ${g.padEnd(24)} n=${String(xs.length).padStart(3)} flagged review=${pct(xs, THRESHOLDS.review)} likely-ai=${pct(xs, THRESHOLDS.likelyAi)}`);
  }
  const groups = [...new Set(rows.filter((r) => r.label === "ai").map((r) => r.group))].sort();
  for (const g of groups) {
    const ai = rows.filter((r) => r.group === g).map((r) => r[key]).filter((x): x is number => x !== null);
    if (ai.length) console.log(`   ${g.padEnd(30)} n=${String(ai.length).padStart(3)} AUROC=${auroc(ai, hs).toFixed(3)} caught(review)=${pct(ai, THRESHOLDS.review)} caught(likely)=${pct(ai, THRESHOLDS.likelyAi)} p50=${q(ai, 0.5)}`);
  }
}
if (process.argv.includes("--worst")) {
  console.log("\nHighest-scoring human samples (false positives to inspect):");
  for (const r of human.sort((a, b) => b.risk - a.risk).slice(0, 5)) console.log(`  ${r.risk} ${r.group}: ${r.text.slice(0, 160).replace(/\n/g, " ")}…`);
  console.log("\nLowest-scoring AI samples (misses):");
  for (const r of rows.filter((r) => r.label === "ai").sort((a, b) => a.risk - b.risk).slice(0, 5)) console.log(`  ${r.risk} ${r.group}: ${r.text.slice(0, 160).replace(/\n/g, " ")}…`);
}
