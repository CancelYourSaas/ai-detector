# ai-detector

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-cancelyoursaas-ai-detector-a3f6c8bc/badge.svg)](https://www.tensorblock.co/mcp/servers/github-cancelyoursaas-ai-detector-a3f6c8bc)

[![ai-detector MCP server](https://glama.ai/mcp/servers/CancelYourSaas/ai-detector/badges/score.svg)](https://glama.ai/mcp/servers/CancelYourSaas/ai-detector)

Finds copy that reads as AI-written before it ships: in a repo, in a push, or on a live site. Every flag says which line and what to change. Runs locally, free.

## Install

Claude Code:

```bash
claude mcp add ai-detector -- npx -y @cancelyoursaas/ai-detector
```

Any MCP client (JSON config):

```json
{ "mcpServers": { "ai-detector": { "command": "npx", "args": ["-y", "@cancelyoursaas/ai-detector"] } } }
```

Tools: `analyze_text`, `scan_files`, `scan_site`. `scan_site` only fetches public hosts: it stays on the starting origin, caps sitemap fetches at 10, and refuses private, loopback and link-local addresses, including redirects to them. From source: `npm install && npm run build`, then use `node dist/cli.js` in place of `npx -y @cancelyoursaas/ai-detector`.

Two engines, both local and free:
- **Tell rules** (`src/rules.ts`): phrase and structure patterns from Wikipedia's *Signs of AI writing*, [blader/humanizer](https://github.com/blader/humanizer), [hardikpandya/stop-slop](https://github.com/hardikpandya/stop-slop), plus signals measured on 2026 Claude copy (clipped "X, not Y" contrasts, lists of three, missing human voice).
- **Classifier**: [GPTTrace Ettin-150M](https://huggingface.co/nakas/gpttrace-ettin150-text-v5e) (int8 ONNX, 151 MB, CC BY-SA 4.0, RAID #3). Downloaded once to `~/.cache/ai-detector`, runs on CPU, passages of 150+ words only. It only escalates a text the rules already rate as "review" (see Accuracy).

## Use

```bash
npx -y @cancelyoursaas/ai-detector scan ~/projects/mysite          # repo copy: md/mdx/html/astro/vue/svelte/jsx/tsx/locale json
npx -y @cancelyoursaas/ai-detector scan https://mysite.com         # live site: sitemap or crawl, near-duplicates, thin pages
npx -y @cancelyoursaas/ai-detector check                           # files changed vs upstream; exit 1 if any is likely-ai
echo "some copy" | npx -y @cancelyoursaas/ai-detector text
```

Flags: `--json`, `--no-model`, `--limit N`. Env: `AI_DETECTOR_THRESHOLD` (default 49), `AI_DETECTOR_MODEL=off`, `AI_DETECTOR_SKIP=1`.

**Push gate (Claude Code):** a `PreToolUse` hook on Bash runs `npx -y @cancelyoursaas/ai-detector hook`. When the command is a `git push`, it scans the changed content files and blocks (exit 2) if any is likely-ai, giving Claude the lines to rewrite. It handles `cd repo && git push`, `git -C dir push`, wrappers like `sudo`/`bash -c`, and skips branch deletes. The classifier joins only once cached (run `scan` once); it never downloads during a push. Other commands return in ~50 ms. Override once with `AI_DETECTOR_SKIP=1 git push`.

**Push gate (plain git):** `printf '#!/bin/sh\nexec npx -y @cancelyoursaas/ai-detector check\n' > .git/hooks/pre-push && chmod +x .git/hooks/pre-push`

Skipped: tests, build output, `node_modules`, agent docs (CLAUDE.md, AGENTS.md, SKILL.md), changelogs, and legal pages (privacy, terms, cookies), whose formal boilerplate trips the voice signal.

## Accuracy

`npm run eval -- <dir>` (see `scripts/eval.ts`). Human: pre-2022 essays and blogs (Paul Graham, Joel Spolsky, Julia Evans, Dan Luu, Derek Sivers, Seth Godin), 17 SaaS landing pages from 2021 (Wayback), RAID human news and abstracts. AI: RAID (ChatGPT, GPT-4, Llama, Mistral) and 60 pages written in Nov 2026 by Claude Haiku, Sonnet and Opus, both plain and told to "write like a human".

Blocking threshold (risk ≥ 49) and review tier (≥ 42), style rules, Nov 2026:

| Text | n | Blocked | Review or worse |
|---|---|---|---|
| Human essays/blogs, pre-2022 | 111 | 4% | 8% |
| Human SaaS landing pages, 2021 | 17 | 6% | 12% |
| Human news + academic abstracts (RAID) | 320 | 26% | 38% |
| Claude 2026 (Haiku/Sonnet/Opus), plain prompt | 30 | 50% | 60% |
| Claude 2026, told to "write like a human" | 30 | 27% | 43% |
| 2023 models (RAID: ChatGPT/GPT-4/Llama/Mistral) | 480 | 61% | 72% |

Classifier alone: AUROC 0.98 on RAID AI (it was trained on RAID, so that number is flattering), but it scored most 2026 Claude pages near 0 and put 11% of human samples over 90. That is why it can only escalate, never decide.

Caveats: thresholds were tuned on this same data and the landing-page set is small. Formal prose (abstracts, news, legal) has no personal voice and gets flagged far more; legal pages are skipped for that reason.

What this means:
- **No tool reliably detects current Claude copy.** Claude in 2026 avoids nearly every classic tell. It uses "delve", em dashes and "Furthermore" less often than people do. What still gives it away is structure: clipped contrasts, lists of three, and no human voice. The classifier, trained on 2023-era models, missed most of it.
- Google does not penalise AI text as such. It demotes scaled, templated and unhelpful content site-wide. `scan_site` reports near-duplicate and thin pages for that reason, and the advice pushes toward first-hand specifics.

## Install as a Claude plugin

The `plugin/` folder is a Claude plugin bundle (`plugin/.claude-plugin/plugin.json` and `plugin/.mcp.json`). Installing it registers this server as `ai-detector`, started with `npx -y @cancelyoursaas/ai-detector@0.2.2`. The version is pinned to the release the plugin was published with. It needs Node 18+. It does not install the push-gate hook described above; that stays a manual setting.

The plugin folder is not part of the npm package and adds no hooks, commands or settings of its own.

What it runs and contacts. The plugin runs the npm package above. Text is analysed on your machine and is not sent anywhere. The first time a text of 150 words or more is analysed, the classifier files (151 MB) are downloaded from Hugging Face into `~/.cache/ai-detector`; set `AI_DETECTOR_MODEL=off` to skip that. `scan_files` reads the files and folders you point it at, and `scan_site` fetches public pages from the site you give it. All three tools are read-only. The server has no telemetry.

## Try it on Glama

[ai-detector on Glama](https://glama.ai/mcp/servers/CancelYourSaas/ai-detector) lists every tool this server exposes with its quality score, and you can test it online in the [MCP Inspector](https://glama.ai/mcp/inspector) before installing.

## License

[MIT](LICENSE). Free to use, change and share, including at work. Some rule patterns come from MIT-licensed projects; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
