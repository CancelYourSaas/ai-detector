import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeText, voiceMarks } from "../src/analyze.ts";
import { sourceText, markdownText } from "../src/extract.ts";
import { PUSH, changedFiles, scanFiles, isContentFile, parsePush } from "../src/files.ts";
import { styleHits } from "../src/analyze.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AI = `In today's fast-paced digital landscape, managing your meetings shouldn't be a hassle. That's where MeetMind comes in.
Our cutting-edge platform seamlessly integrates with your favorite tools, empowering teams to unlock the full potential of every conversation.
Whether you're a startup founder or an enterprise leader, MeetMind is designed to help you stay focused on what truly matters.
It's not just a note-taker, it's your team's second brain. Say goodbye to endless rewatching and elevate your workflow today.`;

const HUMAN = `I record every client call, mostly because I forget things. Last spring I lost a $4,000 change request because nobody wrote down
that the client wanted the invoice split in two (my fault; I was on my phone in a parking lot). So I built a tiny script that
transcribes the recording and greps it for money, dates and "can you". It's ugly. It runs on a cron job at 2am and emails me a list.
Would I sell it? Maybe. But first it has to survive a month of my own calls without me babysitting it.`;

test("marketing slop is likely-ai, a specific first-person paragraph is clean", async () => {
  const ai = await analyzeText(AI, { model: false });
  const human = await analyzeText(HUMAN, { model: false });
  assert.equal(ai.verdict, "likely-ai", JSON.stringify(ai.summary));
  assert.equal(human.verdict, "clean", JSON.stringify(human.summary));
  assert.ok(ai.hits.some((h) => h.rule === "not-x-but-y"));
  assert.ok(ai.hits.some((h) => h.rule === "marketing-phrase"));
  assert.ok(voiceMarks(HUMAN) > voiceMarks(AI));
});

test("hits carry the right line number", async () => {
  const a = await analyzeText("Plain first line.\nSecond line here.\nLet's dive in.", { model: false });
  assert.equal(a.hits.find((h) => h.rule === "throat-clearing")?.line, 3);
});

test("TSX extraction keeps copy, drops classes and code", () => {
  const src = `export const X = () => <div className="flex items-center gap-2 text-sm">
  <h1>Unlock the full potential of your meetings</h1>
  <p>Don't worry, it's easy.</p>
  {items.map((r) => r.summary?.wpm)}
  <Button label="Start your free trial today and see the difference" />
</div>;
const M = [{ key: 'conf', note: 'Weighted from up to seven delivery signals.' }];`;
  const t = sourceText(src);
  assert.match(t, /Unlock the full potential/);
  assert.match(t, /Start your free trial/);
  assert.match(t, /Weighted from up to seven/);
  assert.doesNotMatch(t, /items-center|summary\?|key:/);
  assert.equal(t.split("\n")[1].includes("Unlock"), true, "line numbers preserved");
});

test("markdown extraction drops code and front matter", () => {
  const t = markdownText("---\ntitle: x\n---\nHello there.\n```js\nconst delve = 1;\n```\nSee [the docs](https://x.y).");
  assert.doesNotMatch(t, /delve|title|https/);
  assert.match(t, /See the docs/);
});

test("push detection", () => {
  const yes = ["git push", "  git push", "git push origin main", "cd app && git push -u origin feat", "git -C /tmp/r push", "npm test; git push", "FOO=1 git push",
    "echo hi\ngit push", "git -c a=b -C d push", "git --no-pager push", "/usr/bin/git push", "sudo git push", "env FOO=1 git push", "! git push", "{ git push; }", "bash -c 'git push'", 'sh -c "git push origin x"'];
  for (const c of yes) assert.match(c, PUSH, c);
  for (const c of ["git pushx", "git push-foo", "git status", "gh pr create", "git commit -m pushing"]) assert.doesNotMatch(c, PUSH, c);
});

test("push target dir, skip and delete", () => {
  assert.equal(parsePush("git -C sub push", "/repo")?.dir, "/repo/sub");
  assert.equal(parsePush("cd ../other && git push", "/w/repo")?.dir, "/w/other");
  assert.equal(parsePush('git -C "/a b" push', "/x")?.dir, "/a b");
  assert.equal(parsePush("AI_DETECTOR_SKIP=1 git push", "/x")?.skip, true);
  assert.equal(parsePush("git commit -m 'AI_DETECTOR_SKIP=1' && git push", "/x")?.skip, false);
  assert.equal(parsePush("git push origin --delete feat", "/x")?.noCopy, true);
  assert.equal(parsePush("git push origin :feat", "/x")?.noCopy, true);
  assert.equal(parsePush("git push origin main", "/x")?.noCopy, false);
});

test("no rule is slow on adversarial input (ReDoS)", () => {
  for (const blob of ["a".repeat(200_000), "a-".repeat(100_000), "—".repeat(50_000), "a, b and ".repeat(20_000), "<".repeat(30_000)]) {
    const t0 = Date.now();
    styleHits(blob);
    sourceText(blob);
    markdownText(blob);
    assert.ok(Date.now() - t0 < 2000, `${blob.slice(0, 6)}… took ${Date.now() - t0} ms`);
  }
});

test("changedFiles: unpushed commits on a new branch, non-ASCII names", () => {
  const d = mkdtempSync(join(tmpdir(), "aid-"));
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, stdio: "ignore" });
  g(d, "init", "-q", "--bare", "remote.git");
  g(d, "init", "-q", "site");
  const site = join(d, "site");
  g(site, "remote", "add", "upstream", "../remote.git"); // not called origin
  writeFileSync(join(site, "old.md"), "old copy that is already pushed somewhere");
  g(site, "add", ".");
  g(site, "commit", "-qm", "a");
  g(site, "push", "-q", "upstream", "HEAD:refs/heads/main");
  g(site, "checkout", "-qb", "feat"); // no upstream set
  writeFileSync(join(site, "café.md"), "nouvelle page");
  g(site, "add", ".");
  g(site, "commit", "-qm", "b");
  writeFileSync(join(site, "two.md"), "second unpushed commit");
  g(site, "add", ".");
  g(site, "commit", "-qm", "c");
  const files = changedFiles(site).map((f) => f.slice(site.length + 1)).sort();
  assert.deepEqual(files, ["café.md", "two.md"]);
});

test("JSX text with {expressions} and entities is extracted", () => {
  const t = sourceText("<p>Don't miss {count} items, they are great for you.</p>\n<p>Save time &amp; money with our tool.</p>");
  assert.match(t, /Don't miss X items/);
  assert.match(t, /Save time & money/);
});

test("content file filter", () => {
  assert.ok(isContentFile("src/pages/Home.tsx"));
  assert.ok(isContentFile("content/blog/post.mdx"));
  assert.ok(!isContentFile("node_modules/x/README.md"));
  assert.ok(!isContentFile("src/foo.test.tsx"));
  assert.ok(!isContentFile("CLAUDE.md"));
  assert.ok(!isContentFile("package.json"));
  assert.ok(!isContentFile("src/pages/privacy.tsx"));
  assert.ok(!isContentFile("app/terms/page.tsx"));
  assert.ok(isContentFile("content/photos.md"), "tos inside a word must not match");
  assert.ok(isContentFile("src/protos.tsx"));
});

const AI_SV = `I dagens moderna värld spelar badrummet en avgörande roll i hemmet. Det är här måttbeställt glas kommer in.
Oavsett om du planerar en totalrenovering eller bara vill uppdatera din dusch, erbjuder vi skräddarsydda lösningar efter dina unika behov.
Det handlar inte bara om design, utan om en sömlös upplevelse. Låt oss dyka ner i hur du tar ditt badrum till nästa nivå.
Sammanfattningsvis är glas det perfekta valet för ett tidlöst, elegant och harmoniskt badrum.`;

const HUMAN_SV = `Jag mätte nischen tre gånger och fick tre olika mått (golvet lutar 6 mm mot brunnen, så klart). Det minsta måttet vann:
870 mm i bredd, minus 5 mm för silikon på varje sida. Glaset kom på pall en tisdag och var för tungt för en person.
Men det passade. Vad hade jag gjort annorlunda? Beställt hålen för väggprofilen samtidigt, i stället för att borra själv i kakel.`;

test("Swedish: detects language, AI copy is likely-ai, concrete first-person copy is clean", async () => {
  const ai = await analyzeText(AI_SV, { model: false });
  const human = await analyzeText(HUMAN_SV, { model: false });
  assert.equal(ai.lang, "sv");
  assert.equal(human.lang, "sv");
  assert.equal(ai.verdict, "likely-ai", JSON.stringify(ai.summary));
  assert.equal(human.verdict, "clean", JSON.stringify(human.summary));
  for (const id of ["not-x-but-y", "marketing-phrase", "significance", "throat-clearing", "filler"])
    assert.ok(ai.hits.some((h) => h.rule === id), id);
  assert.ok(voiceMarks(HUMAN_SV, "sv") > voiceMarks(AI_SV, "sv"));
});

test("Swedish word boundaries work next to å/ä/ö", async () => {
  const a = await analyzeText("Glaset ger en sömlös övergång.", { model: false });
  assert.ok(a.hits.some((h) => h.rule === "marketing-phrase" || h.rule === "ai-word"), JSON.stringify(a.hits));
  const b = await analyzeText("Det är en osömlösare variant.", { model: false });
  assert.ok(!b.hits.some((h) => h.rule === "ai-word" && /sömlös/.test(h.text)), JSON.stringify(b.hits));
});

test("Swedish spaced en dash weighs far less than an em dash", async () => {
  const base = "Glaset levereras på pall och vi ringer dagen innan leverans så att någon kan ta emot det hemma";
  const en = await analyzeText(Array(6).fill(`${base} – glaset är tungt.`).join(" "), { model: false });
  const em = await analyzeText(Array(6).fill(`${base} — glaset är tungt.`).join(" "), { model: false });
  assert.ok(en.styleScore < em.styleScore, `${en.styleScore} vs ${em.styleScore}`);
});

test("Swedish FAQ voice and bracketed copy are not chat residue or placeholders", async () => {
  for (const t of ["En bra fråga är hur tjockt glaset är.", "Säg till om du vill ha frostat glas.", "Vill du att jag mäter hemma?", "Glaset kostar [Pris på förfrågan] och [Antal: 2 st]."]) {
    const a = await analyzeText(t, { model: false });
    assert.ok(!a.hits.some((h) => h.rule === "chat-residue" || h.rule === "placeholder"), `${t} ${JSON.stringify(a.hits)}`);
  }
  for (const t of ["Hoppas detta hjälper!", "Välkommen till [Företagsnamn] i [Stad].", "Här är en omskriven version av texten."]) {
    const a = await analyzeText(t, { model: false });
    assert.ok(a.hits.some((h) => h.rule === "chat-residue" || h.rule === "placeholder"), t);
  }
});

test("scanFiles reports files too short to score", async () => {
  const d = mkdtempSync(join(tmpdir(), "aid-"));
  writeFileSync(join(d, "tiny.md"), "Just a few words here.");
  const skipped: { file: string; reason: string }[] = [];
  assert.deepEqual(await scanFiles([join(d, "tiny.md")], { base: d, skipped }), []);
  assert.deepEqual(skipped, [{ file: "tiny.md", reason: "too short to score" }]);
});

test("server version matches package.json", async () => {
  const { createServer } = await import("../src/server.ts");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal((createServer() as any).server._serverInfo.version, pkg.version);
});

test("check outside a git repo prints a clear message and exits non-zero", () => {
  const d = mkdtempSync(join(tmpdir(), "aid-"));
  const r = spawnSync("node", [new URL("../src/cli.ts", import.meta.url).pathname, "check"], { cwd: d, encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Not a git repository/);
});
