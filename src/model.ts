/**
 * Local AI-text classifier: GPTTrace Ettin-150M (int8 ONNX, 151 MB, CC BY-SA 4.0), RAID #3 with attacks.
 * https://huggingface.co/nakas/gpttrace-ettin150-text-v5e. Downloaded once to ~/.cache/ai-detector, runs on CPU.
 * Reliable on passages of ~150+ words only (model card); shorter text returns null.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const REPO = "https://huggingface.co/nakas/gpttrace-ettin150-text-v5e/resolve/main";
const FILES = ["tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"];
export const MODEL_ID = "gpttrace-ettin150-text-v5e";
export const MIN_WORDS = 150;
const dir = () => process.env.AI_DETECTOR_CACHE || join(homedir(), ".cache", "ai-detector", MODEL_ID);

// Same normalisation as training (normalize.py in the model repo): drop invisible chars, map Cyrillic/Greek look-alikes.
const HOMO: Record<string, string> = Object.fromEntries(
  "аa еe оo рp сc уy хx іi јj ѕs һh ԁd ԛq ԝw ӏl АA ВB ЕE КK МM НH ОO РP СC ТT ХX ІI ЈJ ЅS ҮY ԀD ԚQ ԜW ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX οo νv ιi κk ρp τt υu χx αa"
    .split(" ")
    .map((p) => [p[0], p[1]]),
);
const LOOK = new RegExp(`[${Object.keys(HOMO).join("")}]`, "g");
const GC = /[Ͱ-ϿЀ-ԯ]/g;
export function normalize(text: string) {
  const t = [...text].filter((c) => !/\p{Cf}/u.test(c) && !(c >= "︀" && c <= "️")).join("");
  const look = t.match(LOOK)?.length ?? 0;
  if (!look) return t;
  const foreign = (t.match(GC)?.length ?? 0) - look;
  if ((t.match(/[A-Za-z]/g)?.length ?? 0) <= foreign) return t;
  return t.replace(/\p{L}+/gu, (w) => {
    const m = w.replace(LOOK, (c) => HOMO[c]);
    return /[Ͱ-ϿЀ-ԯ]/.test(m) ? w : m;
  });
}

export const isModelCached = () => FILES.every((f) => existsSync(join(dir(), f)));

async function ensureFiles() {
  const d = dir();
  for (const f of FILES) {
    const p = join(d, f);
    if (existsSync(p)) continue;
    mkdirSync(join(p, ".."), { recursive: true });
    console.error(`[ai-detector] downloading ${MODEL_ID}/${f} (one time)…`);
    const res = await fetch(`${REPO}/${f}`, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok) throw new Error(`Model download failed: ${f} HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const want = Number(res.headers.get("content-length"));
    if (want && buf.length !== want) throw new Error(`Model download truncated: ${f} ${buf.length}/${want} bytes`);
    const part = `${p}.${process.pid}.part`; // per-process, so the hook and MCP server can't interleave writes
    writeFileSync(part, buf);
    renameSync(part, p);
  }
  return d;
}

type Session = { run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>; inputNames: readonly string[] };
let loaded: Promise<{ tok: { encode(t: string): { ids: number[] } }; sess: Session; Tensor: new (t: string, d: BigInt64Array, s: number[]) => unknown }> | undefined;

function load() {
  return (loaded ??= (async () => {
    const d = await ensureFiles();
    const [{ Tokenizer }, ort] = await Promise.all([import("@huggingface/tokenizers"), import("onnxruntime-node")]);
    const tok = new Tokenizer(JSON.parse(readFileSync(join(d, FILES[0]), "utf8")), JSON.parse(readFileSync(join(d, FILES[1]), "utf8")));
    const sess = (await ort.InferenceSession.create(join(d, FILES[2]))) as unknown as Session;
    return { tok, sess, Tensor: ort.Tensor as never };
  })().catch((e) => {
    loaded = undefined;
    // A corrupt or partial file would fail forever; drop it so the next call downloads again.
    if (!/download|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/i.test(String(e))) rmSync(dir(), { recursive: true, force: true });
    throw e;
  }));
}

/** P(AI) for one passage, or null when it is too short to score. */
export async function modelScore(text: string): Promise<number | null> {
  if (text.split(/\s+/).filter(Boolean).length < MIN_WORDS) return null;
  const { tok, sess, Tensor } = await load();
  let ids = tok.encode(normalize(text)).ids;
  if (ids.length > 512) ids = [...ids.slice(0, 511), ids[ids.length - 1]]; // keep closing [SEP], as in training
  const t = (v: number[]) => new Tensor("int64", BigInt64Array.from(v.map(BigInt)), [1, v.length]);
  const feeds = Object.fromEntries(sess.inputNames.map((n) => [n, n.includes("mask") ? t(ids.map(() => 1)) : n.includes("token_type") ? t(ids.map(() => 0)) : t(ids)]));
  const out = Object.values(await sess.run(feeds))[0].data;
  if (out.length !== 2) throw new Error(`Unexpected classifier output length ${out.length}`); // [human, ai] per model card
  return 1 / (1 + Math.exp(-(Number(out[1]) - Number(out[0]))));
}

/** Long documents: score ~300-word windows and average, so a 3,000-word page is not judged on its first 512 tokens. */
export async function modelScoreLong(text: string): Promise<number | null> {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < MIN_WORDS) return null;
  const scores: number[] = [];
  for (let i = 0; i < words.length; i += 300) {
    const chunk = words.slice(i, i + 300);
    if (chunk.length < MIN_WORDS && scores.length) break; // ponytail: drop a short tail window, it would be noise
    scores.push((await modelScore(chunk.join(" ")))!);
  }
  return scores.reduce((a, b) => a + b, 0) / scores.length;
}
