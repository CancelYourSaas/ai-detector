/**
 * Swedish AI-writing tells: the English rule families (rules.ts) translated to how current models write Swedish,
 * plus anglicisms that machine-written Swedish carries ("spelar en avgörande roll", "i slutet av dagen").
 * Weights mirror the English rule they correspond to.
 * ponytail: weights are NOT calibrated on Swedish human text yet (the English ones are, in scripts/eval.ts).
 * Calibrate when a Swedish human corpus is available.
 */
import { RULES, type Rule } from "./rules.ts";

// \b is ASCII-only in JS regex, so it breaks next to å/ä/ö. Unicode letter boundaries instead.
const B = (p: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${p})(?![\\p{L}\\p{N}])`, "giu");
const list = (s: string) => s.trim().split(/\s*\|\s*/).join("|");

/** Language-neutral rules (punctuation, markdown, emoji) shared with English. */
const shared = new Set(["bold-lead", "hr-sections", "bold-label", "emoji-bullet"]);

export const RULES_SV: Rule[] = [
  // ── Rester från chatten ──
  // Only phrases no company writes on a live page. "Bra fråga", "säg till om du vill", "vill du att jag" are normal FAQ voice.
  { id: "chat-residue", label: "Chattbotsrester", weight: 6, re: B("hoppas (?:detta|det här) (?:hjälper|var till hjälp)|som (?:en )?AI(?:-språkmodell)?|här är en (?:omskriven|uppdaterad|reviderad|förbättrad) version(?: av (?:texten|artikeln))?|vill du att jag (?:skriver|gör|ändrar|lägger till|förkortar|förlänger) (?:om )?(?:texten|artikeln)"), advice: "Ta bort chattbotsfraserna, behåll bara innehållet." },
  // Template slots only: a capitalised slot word plus at most two more words, no digits or colon ("[Pris på förfrågan]" is copy).
  { id: "placeholder", label: "Ifylld mall saknas", weight: 6, re: /\[(?:Ditt|Din|Dina|Företagsnamn|Företagets|Infoga|Kundens|Kundnamn|Stadens)(?: [\p{L}-]+){0,2}\]|\[(?:Namn|Stad|Ort|Datum|Citat)\]|lorem ipsum/giu, advice: "En platshållare har publicerats. Fyll i eller ta bort." },

  // ── Iscensätter i stället för att säga ──
  { id: "not-x-but-y", label: "\"Inte bara X, utan Y\"", weight: 3, re: B("inte (?:bara|enbart|endast|längre bara) [^.!?\\n]{1,70}?,? utan (?:också|även|om)?|handlar inte (?:bara |enbart )?om [^.!?\\n]{1,60}?,? utan (?:om)?|det är inte [^.!?;\\n]{1,60}?[,;—–] (?:det är)"), advice: "Den negativa halvan bemöter något ingen påstått. Säg den positiva poängen direkt." },
  { id: "staged-question", label: "Iscensatt fråga och svar", weight: 2.5, re: B("(?:resultatet|svaret|haken|hemligheten|skillnaden|lösningen|poängen)\\?|låter det bekant\\?|varför spelar (?:det|detta) (?:någon )?roll\\?|vad betyder (?:det|detta) för dig\\?"), advice: "Stryk den retoriska frågan och skriv svaret som en vanlig mening." },
  { id: "throat-clearing", label: "Uppvärmning före poängen", weight: 2.5, re: B("låt oss (?:dyka (?:ner|djupare)|titta (?:närmare|på)|utforska|ta en (?:närmare )?titt|bryta ner)|i (?:den här|denna) (?:artikel|guide|text|bloggpost)(?:en)? (?:går vi igenom|kommer vi att|ska vi|tittar vi på|utforskar vi)|här är (?:allt|det) du behöver veta|häng med (?:när|så)|sanningen är (?:att)?|utan vidare dröjsmål|det visar sig att"), advice: "Hoppa över inledningen och börja med poängen." },
  { id: "deep-saying", label: "Djupsinnig fras", weight: 2, re: B("i grund och botten|i slutändan|i slutet av dagen|på slutet av dagen|kärnan i (?:det hela|saken)|det som verkligen (?:spelar roll|räknas)|i en värld där|verkligheten är (?:att)?"), advice: "Byt aforismen mot det konkreta påståendet." },
  { id: "significance", label: "Uppblåst betydelse", weight: 2, re: B("spelar en (?:avgörande|viktig|central|nyckel|betydande|stor) roll|en avgörande roll|ett (?:tydligt )?bevis på|banar väg för|ett steg i rätt riktning|(?:understryker|betonar|lyfter fram) vikten av|markerar (?:en|ett) (?:ny|nytt|viktig|viktigt) (?:era|kapitel|milstolpe)|ständigt föränderliga? (?:värld|landskap|marknad)"), advice: "Behåll fakta, stryk påståendet om att det är avgörande eller historiskt." },
  { id: "filler", label: "Utfyllnadsfras", weight: 1.5, re: B("det är (?:viktigt|värt|bra) att (?:notera|komma ihåg|tänka på|nämna|förstå) att|värt att (?:notera|nämna) (?:är )?att|när det (?:kommer till|gäller) att|i dagens (?:snabbrörliga|digitala|moderna|hektiska|föränderliga|uppkopplade) (?:värld|samhälle|landskap|marknad)|sammanfattningsvis|avslutningsvis|kort sagt|allt som allt|först och främst|ett (?:brett|stort|varierat) (?:utbud|spektrum|urval) av|en (?:mängd|uppsjö|rad) olika|det råder ingen tvekan om|utan tvekan|i termer av"), advice: "Stryk utfyllnaden och säg saken." },
  { id: "transition-opener", label: "Uppsatsaktig övergång", weight: 1, re: /(?:^|[.!?]\s+)(?:Dessutom|Vidare|Slutligen|Utöver detta|Med det sagt|Därutöver|Följaktligen|Sammantaget|Ytterst|Avslutningsvis|Sammanfattningsvis),/gmu, advice: "Ta bort bindeordet eller slå ihop meningarna." },
  { id: "fragments", label: "Rad med dramatiska fragment", weight: 2.5, re: /(?:^|(?<=[.!?][ \t]))(?:[A-ZÅÄÖ][\p{L}'’-]*(?: [\p{L}'’-]+){0,2}[.!](?:[ \t]+|$)){3,}/gmu, advice: "Slå ihop fragmenten till en mening med ett konkret påstående." },
  { id: "summary-heading", label: "Rubriken \"Slutsats/Sammanfattning\"", weight: 1.5, re: /^\s*(?:#{1,6}\s*)?(?:Slutsats|Sammanfattning|Slutord|Avslutande (?:tankar|ord)|Summering)\s*:?\s*$/gimu, advice: "Avsluta med sista konkreta faktan, eller ge rubriken ett innehåll (\"Vad det kostar totalt\")." },

  // ── Marknadsföringsfloskler ──
  { id: "marketing-phrase", label: "AI-marknadsfras", weight: 2.5, re: B("ta (?:ditt|din|dina|det|ert|er) [\\p{L}-]{1,30}(?: [\\p{L}-]{1,30})? till nästa nivå|lyft (?:ditt|din|dina) [\\p{L}-]{1,30}|säg (?:hej ?då|adjö) till|oavsett om du (?:är|vill|har|letar|planerar) [^.!?\\n]{1,60}? eller|skräddarsydd?a? (?:efter|för) (?:dina|era|ditt|din) (?:unika |specifika )?(?:behov|önskemål)|(?:den|det) perfekta (?:lösningen|balansen|kombinationen|valet)|sömlös(?:t|a)? (?:integration|integrerad|övergång|upplevelse)|det är här [\\p{L} ]{1,30} kommer in|förvandla(?:r)? (?:ditt|din|dina) [\\p{L}-]{1,30}|upptäck (?:hur|varför|allt om|fördelarna)|(?:banbrytande|toppmodern|i världsklass|spjutspets|allt-i-ett|nästa nivå|revolutionerande)"), advice: "Säg vad produkten konkret gör och för vem. Använd en siffra eller ett exempel." },
  { id: "ai-word", label: "Överanvänt AI-ord", weight: 1.2, re: B(list("mångfacetterad|mångfacetterade|holistisk|holistiska|synergi|synergier|sömlös|sömlöst|sömlösa|fängslande|skattkista|pulserande|nyanserad|nyanserade|outforskad|harmonisk|harmoniskt|tidlös|tidlöst|tidlösa|sofistikerad|sofistikerat|sofistikerade|oöverträffad|oöverträffat|ovärderlig|ovärderligt|banbrytande|revolutionera|revolutionerar|navigera|navigerar|utforska|utforskar|landskapet|resan|adressera|adresserar")), advice: "Byt stockordet mot ett enkelt eller konkret ord." },
  { id: "ai-word-weak", label: "Vanligt AI-ord (svagt ensamt)", weight: 0.4, re: B(list("avgörande|optimal|optimalt|optimala|säkerställa|säkerställer|robust|robusta|innovativ|innovativa|dynamisk|dynamiska|omfattande|effektivisera|förstärka|förbättra|värdefull|värdefulla|elegant|eleganta|stilren|stilrena|smidig|smidigt|enkelt och smidigt")), advice: "Svagt ensamt; i klungor läses det som AI. Välj det vardagliga ordet." },

  // ── Strukturella drag ──
  // 0.3, not 0.5 as in English: Swedish product copy lists real things ("JPG, DXF och DWG"); triads alone must not fail a page.
  { id: "triad", label: "Uppräkning i tre led", weight: 0.3, re: /(?<![\p{L}'’-])[\p{L}'’-]{1,30}(?: [\p{L}'’-]{1,30}){0,3}, [\p{L}'’-]{1,30}(?: [\p{L}'’-]{1,30}){0,3},? (?:och|eller) [\p{L}'’-]{1,30}/gu, advice: "Svagt ensamt. Modeller skriver betydligt fler tretal än människor; behåll tre bara när det verkligen är tre." },
  { id: "cute-closer", label: "Snärtig avslutning", weight: 2, re: B("lycka till med (?:ditt|din|dina|projektet|renoveringen)!?|ditt framtida jag (?:kommer att )?tacka(?:r)? dig|resten är historia|och det är (?:hela )?poängen"), advice: "Avsluta med sista konkreta faktan i stället för en poäng." },

  // " – " (spaced en dash) is correct Swedish typography for tankstreck, so it weighs little; the English em dash
  // is not Swedish typography and counts like the English rule.
  { id: "em-dash", label: "Långt tankstreck (—)", weight: 0.6, re: /\s?—\s?|\s--\s/g, advice: "Svenska använder inte —. Skriv punkt, komma, kolon eller parentes." },
  { id: "tankstreck", label: "Tankstreck ( – )", weight: 0.2, re: /\s–\s/g, advice: "Svagt ensamt. Många tankstreck i rad läses som AI; byt några mot punkt eller komma." },
  ...RULES.filter((r) => shared.has(r.id)),
];
