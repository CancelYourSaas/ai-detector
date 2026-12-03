#!/usr/bin/env node
/**
 * ai-detector CLI
 *   ai-detector                      stdio MCP server
 *   ai-detector scan <path|url> [--json] [--no-model] [--limit N]
 *   ai-detector check [repo]         changed copy vs upstream; exit 1 when a file is likely AI (use as git pre-push hook)
 *   ai-detector hook                 Claude Code PreToolUse hook: gates `git push` (reads hook JSON on stdin)
 *   ai-detector text                 analyze text from stdin
 */
import { readFileSync } from "node:fs";
// Only the push regex loads eagerly: the hook runs before every Bash call and must exit fast when it isn't a push.
import { parsePush, PUSH } from "./push.ts";
import type { SkippedFile } from "./files.ts";

const argv = process.argv.slice(2);
const [cmd, target] = argv;
const flag = (f: string) => argv.includes(f);
const opt = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const model = !flag("--no-model");
const log = (...a: unknown[]) => console.error(...a);
const readStdin = () => readFileSync(0, "utf8");


async function hook() {
  let input: { cwd?: string; tool_name?: string; tool_input?: { command?: string } };
  try {
    input = JSON.parse(readStdin());
  } catch {
    return; // not our input, never block on a parse error
  }
  const command = input.tool_input?.command ?? "";
  if (input.tool_name !== "Bash") return;
  const push = parsePush(command, input.cwd || process.cwd());
  if (!push || push.skip || push.noCopy || process.env.AI_DETECTOR_SKIP === "1") return;
  const { blocking, changedFiles, formatReport, scanFiles } = await import("./files.ts");
  const { THRESHOLDS } = await import("./analyze.ts");
  const { isModelCached } = await import("./model.ts");
  const cwd = push.dir;
  let files: string[];
  try {
    files = changedFiles(cwd);
  } catch {
    return; // not a git repo
  }
  if (!files.length) return;
  // Never download 150 MB inside a push; the model joins once `ai-detector scan` or the MCP server has cached it.
  const results = await scanFiles(files, { model: model && isModelCached(), base: cwd });
  const bad = blocking(results);
  const warn = results.filter((r) => r.verdict === "review" && !bad.includes(r));
  if (bad.length) {
    const at = command.search(PUSH);
    const gi = at + command.slice(at).search(/(?:\S*\/)?git\b/);
    const skipCmd = `${command.slice(0, gi)}AI_DETECTOR_SKIP=1 ${command.slice(gi)}`.trim();
    process.stderr.write(
      `ai-detector blocked this push: ${bad.length} changed file(s) read as AI-written (risk >= ${Number(process.env.AI_DETECTOR_THRESHOLD) || THRESHOLDS.likelyAi}).\n` +
        `Google demotes sites full of generic AI copy. Rewrite the flagged copy (use the ai-detector skill: plain, specific, first-hand; never invent facts), re-check with \`ai-detector check\`, then push again.\n` +
        `If the user explicitly accepts the risk, push with: ${skipCmd}\n\n${formatReport(bad)}\n`,
    );
    process.exit(2);
  }
  if (warn.length) {
    const msg = `ai-detector: ${warn.length} changed file(s) worth a second look (not blocking):\n${formatReport(warn, 5)}`;
    console.log(JSON.stringify({ systemMessage: msg, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: msg } }));
  }
}

async function main() {
  if (cmd === "hook") return hook();
  const [{ serveStdio }, { createServer }, { analyzeText }, { blocking, changedFiles, formatReport, scanFiles, walk }, { scanSite }] = await Promise.all([
    import("@modelcontextprotocol/server/stdio"),
    import("./server.ts"),
    import("./analyze.ts"),
    import("./files.ts"),
    import("./site.ts"),
  ]);
  if (!cmd) return void serveStdio(() => createServer());
  if (cmd === "text") {
    const a = await analyzeText(readStdin(), { model });
    return void console.log(flag("--json") ? JSON.stringify(a, null, 2) : `risk ${a.risk} (${a.verdict}), style ${a.styleScore}, classifier ${a.modelScore ?? "n/a"}, voice ${a.voice ?? "n/a"}\n` + a.summary.map((s) => `- ${s.label} x${s.count}: ${s.advice}`).join("\n") + "\n" + a.hits.filter((h) => h.rule !== "triad").map((h) => `  L${h.line} ${h.label}: "${h.text}"`).join("\n"));
  }
  if (cmd === "check") {
    let files: string[];
    try {
      files = changedFiles(target ?? process.cwd());
    } catch {
      log("Not a git repository. Run check inside a repo, or use `ai-detector scan <path>`.");
      process.exitCode = 1;
      return;
    }
    const skipped: SkippedFile[] = [];
    const results = await scanFiles(files, { model, base: target ?? process.cwd(), skipped });
    if (skipped.length) log(`ai-detector: skipped ${skipped.length} file(s) too short to score: ${skipped.map((s) => s.file).join(", ")}`);
    const bad = blocking(results);
    if (results.length) log(formatReport(results.filter((r) => r.verdict !== "clean")) || `ai-detector: ${results.length} changed file(s), all clean.`);
    if (bad.length) process.exitCode = 1;
    return;
  }
  if (cmd === "scan" && target) {
    const limit = Number(opt("--limit")) || undefined;
    if (/^https?:\/\//.test(target)) {
      const r = await scanSite(target, { limit, model });
      if (flag("--json")) return void console.log(JSON.stringify(r, null, 2));
      console.log(`${r.origin}: ${r.pagesScanned} pages (${r.source}), site risk ${r.siteRisk}, likely-ai ${r.likelyAi}, review ${r.review}, near-duplicate pairs ${r.nearDuplicatePairs.length}, thin ${r.thinPages.length}`);
      for (const p of r.pages.slice(0, 15)) console.log(`  ${String(p.risk).padStart(3)} ${p.verdict.padEnd(9)} ${p.url}  ${p.summary.slice(0, 3).map((s) => s.label).join("; ")}`);
      for (const d of r.nearDuplicatePairs.slice(0, 10)) console.log(`  dup ${d.similarity} ${d.a} ~ ${d.b}`);
      return;
    }
    const skipped: SkippedFile[] = [];
    const results = await scanFiles(walk(target).slice(0, limit ?? 2000), { model, base: target, skipped });
    if (flag("--json")) return void console.log(JSON.stringify(results, null, 2));
    if (skipped.length) log(`ai-detector: skipped ${skipped.length} file(s) too short to score: ${skipped.map((s) => s.file).join(", ")}`);
    console.log(formatReport(results.filter((r) => r.verdict !== "clean"), 30) || `${results.length} files, all clean.`);
    console.log(`\n${results.length} files: ${results.filter((r) => r.verdict === "likely-ai").length} likely-ai, ${results.filter((r) => r.verdict === "review").length} review`);
    return;
  }
  log("Usage: ai-detector [scan <path|url> [--json] [--no-model] [--limit N] | check [repo] | hook | text]");
  process.exitCode = 1;
}

main().catch((e) => {
  log(e instanceof Error ? e.message : e);
  // A crash in hook mode must never block the push.
  process.exit(cmd === "hook" ? 0 : 1);
});
