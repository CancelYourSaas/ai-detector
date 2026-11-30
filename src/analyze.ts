import { RULES, type Rule } from "./rules.ts";
import { RULES_SV } from "./rules-sv.ts";
import { MIN_WORDS, modelScoreLong } from "./model.ts";

export type Hit = { rule: string; label: string; text: string; line: number; advice: string };
export type Lang = "en" | "sv";
export type Analysis = {
  words: number;
  /** Detected language; picks the rule set. The classifier only runs on English. */
  lang: Lang;
  /** 0-100 from the tell rules. Explainable: every point comes from a hit below. */
  styleScore: number;
  /** 0-100 from the local classifier, null when under 150 words or the model is off. */
  modelScore: number | null;
  /** 0-100 combined risk. */
  risk: number;
  verdict: "clean" | "review" | "likely-ai";
  burstiness: number | null;
  /** Human-voice marks per 100 words (parens, questions, I/my, And/But openers). Under 1.2 reads as generic. */
  voice: number | null;
  hits: Hit[];
  summary: { rule: string; label: string; count: number; advice: string }[];
};

// Calibrated in scripts/eval.ts on pre-2022 human web/landing copy: review ≈ 10% of human pages, likely-ai ≈ 5%.
export const THRESHOLDS = { review: 42, likelyAi: 49 };
// Score curve: density at which the score reaches 63%. Tuned with the thresholds above.
const K = 2.5;

export const countWords = (t: string) => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** Coefficient of variation of sentence length. People mix short and long sentences; models are even. */
export function burstiness(text: string): number | null {
  const lens = text
    .split(/(?<=[.!?])\s+|\n{2,}/)
    .map(countWords)
    .filter((n) => n >= 3);
  if (lens.length < 8) return null;
  const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
  const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length);
  return +(sd / mean).toFixed(2);
}

const SV_WORDS = /(?<![\p{L}])(?:och|att|det|som|för|på|är|med|inte|av|till|den|har|kan|om|eller|vi|du|ett|en|när|också|så)(?![\p{L}])/giu;
const EN_WORDS = /\b(?:the|and|to|of|is|that|for|with|it|you|are|this|on|be|as|not|or|have|can|we|your)\b/gi;

/** Swedish vs English by function-word counts. ponytail: two languages; add a table if a third shows up. */
export function detectLang(text: string): Lang {
  const sv = text.match(SV_WORDS)?.length ?? 0;
  const en = text.match(EN_WORDS)?.length ?? 0;
  // Short texts often have no function words at all: å/ä/ö decide a tie.
  return sv > en || (sv === en && /[åäöÅÄÖ]/.test(text)) ? "sv" : "en";
}

export const rulesFor = (lang: Lang) => (lang === "sv" ? RULES_SV : RULES);

/**
 * Marks of a person per 100 words: parentheses, questions, exclamations, semicolons, I/my/me, sentences opening with And/But/So/Or.
 * Current Claude copy has a median of ~0.5, human landing pages ~3.3 (AUROC 0.89 in eval.ts). Low = generic, voiceless copy.
 */
// Swedish: jag/mig/min (not "vi": company copy uses it everywhere), sentences opening with Och/Men/Så/Eller.
// ponytail: the 1.2 floor is calibrated on English only.
const VOICE_RE = {
  en: /\(|\?|!|;|\b(?:I|I'm|I've|I'd|my|me)\b|(?:^|[.!?]\s+)(?:And|But|So|Or) /gm,
  sv: /\(|\?|!|;|(?<![\p{L}])(?:jag|mig|min|mitt|mina)(?![\p{L}])|(?:^|[.!?]\s+)(?:Och|Men|Så|Eller) /gmu,
};
export function voiceMarks(text: string, lang: Lang = "en") {
  const n = text.match(VOICE_RE[lang])?.length ?? 0;
  return +((n / countWords(text)) * 100).toFixed(2);
}
const VOICE_MIN_WORDS = 120;
const VOICE_FLOOR = 1.2; // human p10 is ~1.5

/** Line number lookup: newline offsets once, then binary search (a per-hit rescan was O(hits x length)). */
function lineIndex(text: string) {
  const nl: number[] = [];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) nl.push(i);
  return (idx: number) => {
    let lo = 0, hi = nl.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (nl[mid] < idx) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

export function styleHits(text: string, rules: Rule[] = RULES): Hit[] {
  const hits: Hit[] = [];
  const lineAt = lineIndex(text);
  for (const r of rules) {
    for (const m of text.matchAll(r.re)) {
      if (!m[0].trim()) continue;
      hits.push({ rule: r.id, label: r.label, text: m[0].trim().slice(0, 140), line: lineAt(m.index!), advice: r.advice });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

export function styleScore(text: string, hits = styleHits(text), lang: Lang = "en") {
  const w = countWords(text);
  const weight = Object.fromEntries(rulesFor(lang).map((r) => [r.id, r.weight]));
  // Burstiness is reported, not scored: 2023 models wrote flat rhythm, 2026 Claude does not, and human abstracts do (eval.ts).
  const raw = hits.reduce((a, h) => a + weight[h.rule], 0);
  const b = burstiness(text);
  let density = (raw / Math.max(w, 150)) * 100; // ponytail: floor 150 words so one hit in a short UI string does not max out
  const v = w >= VOICE_MIN_WORDS ? voiceMarks(text, lang) : null;
  if (v !== null && v < VOICE_FLOOR) density += (VOICE_FLOOR - v) * 1.2;
  return { score: Math.round(100 * (1 - Math.exp(-density / K))), burstiness: b, voice: v };
}

export type AnalyzeOptions = { model?: boolean };

export async function analyzeText(text: string, opts: AnalyzeOptions = {}): Promise<Analysis> {
  const lang = detectLang(text);
  const hits = styleHits(text, rulesFor(lang));
  const { score, burstiness: b, voice } = styleScore(text, hits, lang);
  const words = countWords(text);
  let modelScore: number | null = null;
  // The classifier is trained on English; on Swedish its score means nothing.
  if (lang === "en" && opts.model !== false && process.env.AI_DETECTOR_MODEL !== "off" && words >= MIN_WORDS) {
    try {
      const p = await modelScoreLong(text);
      modelScore = p === null ? null : Math.round(p * 100);
    } catch (e) {
      console.error(`[ai-detector] model unavailable, style rules only: ${e instanceof Error ? e.message : e}`);
    }
  }
  // The classifier is a minor input: on 2026 Claude copy it caught 2 of 24 pages and it fires on ~15% of
  // pre-2022 human windows (eval.ts). The rules are measured on current models and say what to fix.
  // So it only escalates: a review-level text the classifier is also sure about (>= 90) becomes likely-ai.
  const risk = modelScore !== null && modelScore >= 90 && score >= THRESHOLDS.review ? Math.max(score, THRESHOLDS.likelyAi) : score;
  const verdict = risk >= THRESHOLDS.likelyAi ? "likely-ai" : risk >= THRESHOLDS.review ? "review" : "clean";
  const byRule = new Map<string, { rule: string; label: string; count: number; advice: string }>();
  for (const h of hits) {
    const s = byRule.get(h.rule) ?? { rule: h.rule, label: h.label, count: 0, advice: h.advice };
    s.count++;
    byRule.set(h.rule, s);
  }
  const summary = [...byRule.values()].sort((a, b) => b.count - a.count);
  if (voice !== null && voice < VOICE_FLOOR)
    summary.unshift({ rule: "no-human-voice", label: lang === "sv" ? `Generisk röst (${voice} personliga markörer per 100 ord; människor skriver 1,5+)` : `Generic voice (${voice} human marks per 100 words; people write 1.5+)`, count: 1, advice: lang === "sv" ? "Lägg till det bara ni vet: en detalj från egen erfarenhet, en siffra från ett riktigt uppdrag, en åsikt, en kommentar inom parentes, en verklig fråga. Det är också det Googles signaler för hjälpsamt innehåll belönar." : "Add what only you know: a first-hand detail, a number from your own use, an opinion, an aside in parentheses, a real question. This is also what Google's helpful-content signals reward." });
  return { words, lang, styleScore: score, modelScore, risk, verdict, burstiness: b, voice, hits, summary };
}
