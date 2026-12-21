# Plan: Bing-Filler-Reparatur (s1 Diagnose → s2 Guard → s3 Retry → s4 Review)

Stand: 2026-12-21, Diagnose-Step s1 — **s2/s3 implementiert (s. §6)**.
Repo `C:/Users/phili/pi_search`.

## 0. Symptom (Befund-Legende)

pi_search Bing-Lane lieferte für `Elon Musk News` (timeRange week) **status ok,
10 Treffer, 0 Relevanz**: korrekter `doc.title` + korrektes `input[q]`, aber
fremde `li.b_algo`-Treffer (GMX/ComputerBase/Thunderbird/…). Der Filler
variiert PRO LADUNG (Adam&Eva Moden, Yahoo Mail, Google Maps, Porsche,
Facebook, Amazon Prime, Porn-Games, YouTube). Final-URL trägt überall
`rdr=1&rdrig=…`. Bisher ausschlaggebend: nicht filters/qft/count (titanic +
count30 korrekt), nicht das Browser-Profil; ohne `count=30` → Turnstile-Wall
(A0-Befund, docs/archive/plan-bing-ddg-ai.md).

Signalisierungslücke im Code: `bingEngineRun()` (src/search.ts Z. 464) meldet
nur `canary=drift` bzw. 0 Treffer als Note. Filler-SERPs parsen mit
`canary=ok` + 10 Treffern → **keine Note, level ok, Health-Success, kein
Fallback-Trigger**. Der Quality-Guard (s2) schließt genau diese Lücke.

## 1. Probe-Matrix (tools/probe-bing-filler.ts, live, 2026-12-21)

Wegwerf-Skript (Muster test/debug-bing-musk.ts): pro Zelle finalUrl + Top-3
`li.b_algo`-Titel; News-Vertical mit Markup-Dump. Modi: Vollmatrix, `second`,
`third`, `fourth`, `fifth` (Zielzellen). queries:
Q1 `Elon Musk News` (week), Q2 `elon musk spacex fusion`, Q3
`Elon Musk Tesla Aktie`, Q4 `titanic cast` (Kontrolle), Q5
`Bundesliga Tabellenstand` (week, frische DE-News-Query).

| Zelle (Variante) | Q1 | Q2 | Q3 | Q4 | Q5 |
|---|---|---|---|---|---|
| **base** (count=30, mkt, setlang, filters) | ✓ (4/4 Loads) | ✗ Filler (5 Loads, je anders) | ✗ Filler (5 Loads, je anders) | ✓ (5/5) | ✓ (3/3) |
| a `&form=QBLH` | ✓ | – | – | | |
| b `&sc=1` | ✓ | ✗* | ✗ (Telefonbuch) | | |
| b `&qs=ns` | ✓ | **✓** (Wikipedia×2 + GALA, 3/3 Overlap) | **✓** (wie Q2) | | ✓ |
| c `mkt=en-US` | ✗ Filler ×2 (Reddit/Mbonyi, Google Maps ×3) | | | | |
| d `count=20` | ✓ | | | | |
| e Query-Lowercase | ✓ | | | | |
| f News-Vertical `bing.com/news/search` | **b_algo=0, 19× `div.news-card`** | | | | |

\* Q2+sc=1 wurde von Connectivity-Drops gefressen; Q2 war unter base in 5
verschiedenen Loads filler — qs=ns war der EINZELNBEWEISTE Filler-Killer.

**Filler-Titel-Belege** (für Fixture-Tests, s2/F):
- Q2: „Windows Media Player ruft keine CD Albuminfos mehr ab…", „Kapverden:
  Währung, Zahlmittel und Geldwechsel", „Florida A&M University",
  „Startseite | Bundesagentur für Arbeit".
- Q3: „Ako funguje vrátenie peňazí… Temu", „Cyberpunk 2077 General
  Discussions", „Netflix in South Africa / MyBroadband", „eBay - Login"
  (b_algo=1!), „Telefonbuch Hattingen".
- Q1 (frühere Runden): GMX/ComputerBase/Thunderbird, Adam&Eva, Yahoo Mail,
  Google Maps, Porsche, Facebook, Amazon Prime, Porn-Games, YouTube,
  „SaintMeghanMarkle - Reddit", „Best of Israel Mbonyi Mix".
- **Korrekt-Referenzen**: Q4 = IMDb Full cast / Wikipedia / TMDB (5/5),
  Q1 = tagesschau/DIE ZEIT, Q5 = bundesliga.de/kicker, qs=ns Q2/Q3 =
  Elon-Musk-Wikipedia/GALA.

**News-Vertical-Markup** (Dump Zelle 12/13): kein `li.b_algo`, dafür
`div.news-card.newsitem.cardcommon` mit `data-title` (Titel), `data-url`
(Ziel-URL, MSN-Redirect mit ocid=BingNewsVerp), `data-author` (Quelle),
`title`-Attribut (gleicher Text wie data-title). 19 Karten, Sortierung
offline verifizierbar — Parser wäre trivial, aber EIGENENER Kernel.

### 1.1 Nebbefund: Connectivity-Roulette (Diagnose-Infra, NICHT Produktbug)

- `net::ERR_CONNECTION_CLOSED/RESET` setzte bei ~8–9 aufeinanderfolgenden
  Navigationen pro Browser-Session ein und hielt dann an (Recovery per
  `closeBrowser()`+Reconnect+Warmup half nicht; curl blieb jederzeit 200).
- Erst-Hit-einer-Session wird regelmäßig verworfen → Warmup-Nav nötig.
- Der laufende Broker-Daemon hatte **HeadlessChrome/159-UA**
  (`/json/version`); Broker-Default ist headless (`parseHeadless`: Opt-out
  via GOOGLESEARCH_HEADLESS=0). Headed-Neustart des Brokers reduzierte die
  Drops messbar, beseitigte sie nicht restlos (Reputations-Abklatsch der
  heutige ~90 Probe-Navigationen von einer IP).
- Konsequenz für s2/s3: Probe-Zellen brauchen Retry+Warmup; im Produkt ist
  das ein einmaliger Lauf pro Suche — anderes Regime.
- learnings fürs Skript: tsx ≥ 4.21 minifiziert AUCH im `page.evaluate`-
  Payload jede benannte Funktion zu `__name(…)` (ReferenceError im Browser)
  → Payload ohne innere Funktionen (nur inline for-Schleifen);
  `process.exit(0)` im finally verschluckt Stacks → Per-Cell-Catch.

## 2. webaio-Referenz (test-artifacts/pi-webaio)

- `src/search.ts:317 parseBingResults()`: identische Selektoren wie unser
  `bingDom.ts` (`li.b_algo`, `h2 a`, ck/a `u=a1`-Decode via Buffer-Base64,
  `.b_caption p`), Domain-Filter bing.com raus. **KEINE Filler-/Relevanz-
  Heuristik im Parser** — webaio würde vom Filler ebenfalls nicht wissen.
- Fetch: Plain `https://www.bing.com/search?q=…`, `maxRetries: 0`,
  Per-Engine-Deadline (Z. 1298–1340). Kein News-Intent, keine Vertical.
- Failure-Semantik (Z. 1400–1440): HTTP ≥ 400 / Timeout / **`parsed.length
  === 0` → `recordEngineFailure(…)`**; Filler mit 10 Treffern = SUCCESS.
  Health-Store identisch zu unserem portierten Muster (Threshold 2, 10 min).
- `src/bm25.ts:179 tokenize()`: Lowercase, Punctuation-Strip
  (`[^a-z0-9\-_\s]` — Umlaute fallen RAUS, nicht normalisiert!), Split,
  `minTermLen=2`, Stopword-Set. Nur Ranking-Bonus (RELEVANCE_WEIGHT klein,
  `scoreAndRankResults` Z. 764), kein Gate. → Tokenizer-VORLAGE für unseren
  Guard, aber Umlaut-Normalisierung + Substring-Regel müssen dazu.
- `rankEngines()` reorderet Engines nach Zuverlässigkeits-Statistik —
  unser Gegenstück ist der Health-Store (bereits portiert).

Fazit Referenz: webaio bietet **kein** Filler-Präzedenz — der Guard ist
Neubau; nur der Tokenizer ist wiederverwertbare Idee.

## 3. Design-Entscheidungen

### (A) Root-Cause-Hypothese(n)

| # | Hypothese | Evidenz | Bewertung |
|---|---|---|---|
| H1 | **Bing-seitiger SERP-FILL**: Bei.intent-ambiguen Queries (Person/Entity + Modifikator, kein Vertical-Signal) füllt Bing die `li.b_algo`-Slots serverseitig mit fremden Popular-Seiten. Zustand ist query- AND load-abhängig. | Filler variiert pro Load (Q2: 5 verschiedene, Q3: 5 verschiedene); doc.title/input[q] korrekt (Bing „weiß" die Query); `qs=ns` kippt Q2/Q3 von Filler auf Entity-relevant (3/3) → es ist ein Query-KLASSIFIKATIONS-zustand, den URL-Params beeinflussen; Kontrolles Q4/Q5 nie affected. | **Primär.** Nicht client-seitig reparierbar (kein Param-Zwangsfix bewiesen) → Guard + Retry. |
| H2 | **Bot-Verdacht verstärkt FILL + Throttle**: HeadlessChrome-UA + harte Direkt-URL-Navigation ohne Tippen. | Broker-Default headless (UA HeadlessChrome/159);headed-Neustart reduzierte ERR_CONNECTION_CLOSED;Filler Roulette war zu allen Zeitpunkten unter headless. | Sekundär/Contributing. Produkt-Lauf ist 1 Navigation/Suche (andere Last); UA-Umstellung ist Broker-Config, kein Suchpfad-Thema. Notieren, nicht jetzt fixen. |
| H3 | ~~rdr=1&rdrig=~~ Filler-Signal | `rdr=1` steht AUCH auf korrekten SERPs (Q4 5/5). | Verworfen. |
| H4 | ~~filters/qft/count~~ | titanic + count30 + ez2 korrekt; count20 = wie count30. | Verworfen (A0-Befund bestätigt). |

**Empfehlung**: H1 als Arbeitsannahme. Der Guard (B) détektiert den Zustand
unabhängig von der Ursache; der Retry (D) nutzt `qs=ns` als einzigen
belegten Kipp-Hebel.

### (B) Quality-Guard: Filler-Erkennung über Query-Term-Overlap

Neues Modul `src/bingQuality.ts` (node-seitig, REIN, ohne Browser — wie
dedupe.ts-Testbarkeit):

1. **Tokenizer** (beide Seiten identisch):
   - Lowercase; Umlaut-Expansion `ä→ae, ö→oe, ü→ue, ß→ss` (BEIDE Seiten —
     „Schön" ↔ „Schoen" matcht dann; webaio-Warning: deren Strip wirft
     Umlaute einfach raus).
   - Punctuation-Strip (alles außer `[a-z0-9\s-]` nach Expansion), Split an
     Whitespace.
   - **Einzeichen-Terme raus** (`length < 2` — sonst matcht „a" alles).
   - **Stoppwörter** raus: kleine DE+EN-Liste (der/die/das/und/oder/für/mit/
     dem/den/ein/eine/eine/… + a/an/the/and/or/of/to/in/on/for). Bleiben
     NUR Stoppwörter übrig (Query „und der") → Guard läuft NICHT (kein
    unterscheidbares Signal; False-Negative-Präferenz).
2. **Match-Regel**: Substring (`titleNorm.includes(term)`) — deckt
   Komposita/Suffixe ab („aktie" ⊂ „aktien", „musk" ⊂ „muskokarte").
3. **Skor**: `hits` = Anzahl der Top-3-Titel mit ≥ 1 Query-Term-Treffer;
   `ratio = hits / min(3, results.length)`.
4. **Schwelle**: `isFiller = ratio < 1/3` (d.h. ≤ 1 von 3 Treffern trifft).
   Begründung aus den s1-Daten: korrekte SERPs traben **≥ 2/3** (Q1 3/3 in
   4 Loads, Q4 3/3 in 5 Loads, Q5 3/3, qs=ns 3/3); alle 12+ beobachteten
   Filler-Loads = **0/3**. 1/3 ist die Grauzone → als Filler werten
   (False-Positive-Kosten = 1 Retry-Navigation; False-Negative-Kosten =
   Müll geht als Resultat raus — asymmetrisch zugunsten des Guards).
5. **Guard-Bedingungen**: nur wenn `results.length >= 3` UND Tokenizer
   liefert ≥ 1 Term (sonst nicht urteilbar → nicht filler).

Export: `tokenizeTerms(text): string[]`, `fillerRatio(query, titles): number`,
`isFillerSerp(query, titles): boolean` (+ Schwellwert-Konstante).

### (C) Signalisierung: Note + degraded-Pfad

- `bingSearch()` (src/bing.ts) berechnet NACH der Extraktion
  `filler: isFillerSerp(query, results.map(r => r.title))` und gibt es im
  `BingSearchResponse` zurück (neues Feld `filler: boolean`; Retry-Logik
  siehe D sitzt auch dort).
- `bingEngineRun()` (src/search.ts) hängt bei `filler=true` die Note
  `bing: Filler-SERP erkannt (N/3 Top-Titel mit Query-Terminen)` an —
  Wortlaut so wählen, dass er (D) both Retry- und Health-Pfad triggert.
- **ZERO_HIT_DRIFT_RE** (src/provider.ts Z. 159) erweitern:
  `/(?<!\d)0 Treffer|Selector-Drift|Filler-SERP/i` → damit sehen
  `classifyFallback()` („degraded: <note>" → Fallback-Trigger) UND
  `outcomeFailureReason()` (→ Health-Store-Failure-Zählung, Threshold 2 →
  Cooldown) den Filler als Failure. Ein正则-Adjust + Tests in
  test/provider.test.ts.
- `classifyStatusLevel()` (status.ts) stuft nicht-deferred Notes bereits
  generisch auf degraded — keine Änderung nötig.

### (D) Retry-Strategie

- Ort: `bingSearch()` nach erstem Extraktionsdurchlauf.
- Trigger: `filler === true` UND `deadline.remainingMs() > RETRY_FLOOR_MS`
  (Vorschlag **12 s**: zweite Navigation braucht goto(≤20 s Cap, phasen-
  gecappt) + Wait + Extract; unter 12 s Rest ist der zweite Wurf mehr
  Risiko als Nutzen — dann Note + degraded durchreichen). Ohne Deadline-
  Controller (Direct-Call ohne D2) → Retry erlaubt (festes Budget).
- **Variante: `&qs=ns` an die Retry-URL** (einziger in s1 belegter
  Filler-Killer: Q2/Q3 base=Filler → qs=ns=3/3 relevant; Q1/Q5 unter qs=ns
  unverändert korrekt — kein Regressionsschaden beobachtet). Alternativen
  (form=QBLH, sc=1, count=20) zeigten auf Q1 identisches Verhalten zum
  Base — kein Beleg für Kipp-Wirkung; Q2/Q3 blieben unter sc=1 filler.
- **Max 1 Retry.** Zweiter Wurf filler → Note (mitRatio des zweiten Wurfs)
  + degraded; KEINE Endlosschleife, kein Variant-Cartesian.
- Retry-Note vs. Health: der Retry läuft INNERHALB eines EngineRuns →
  Health sieht nur das Endergebnis (filler nach Retry → Failure). Bewusst:
  ein Run = eine Bing-Lane-Bewertung.

### (E) News-Vertical-Route: NEIN (v1), dokumentiert als Option

- Markup verstanden (data-title/data-url/data-author, 19 Karten) — Parser
  wäre trivial (~30 Zeilen Kernel + Fixture).
- ABER: `qs=ns` auf der Haupt-Route liefert bereits News-/Entity-relevante
  Treffer (s1-Zellen 13/14); die Vertical bringt eigenen Kernel, eigenen
  Canary, eigenen Degradepfad, eigene Tests + eine zweite URL-Form im
  Snapshot/HTML-Report. Aufwand/Nutzen für v1 schlecht.
- **Offen für s3**: falls der Retry in Live-Tests weiter Filler durchlässt,
  ist die Vertical der saubere zweite Würfel-Joker NUR für News-Intent-
  Queries (timeRange gesetzt ODER „news"-Term in der Query).

### (F) Test-Plan

1. **test/bing-quality.test.ts** (neu, s2):
   - Tokenizer: Umlaut-Expansion (beide Seiten), Einzeichen-Raus,
     Stoppwörter, Substring/Komposita („aktie" ⊂ „aktien"), Leerstring.
   - Guard-Schwellwert: 0/3 → filler, 1/3 → filler, 2/3 → ok, 3/3 → ok;
     results < 3 → nicht urteilbar (false); nur Stoppwörter → false.
   - **Fixture-Titel aus den s1-Debug-Logs**: Filler-Sets (Media Player,
     Kapverden, Temu, Cyberpunk, FAMU, BA, eBay-Login, Telefonbuch,
     MeghanMarkle-Reddit, Mbonyi/YouTube, Google Maps, Adam&Eva) je gegen
     ihre Query → true; Korrekt-Sets (Titanic IMDb/Wikipedia/TMDB,
     tagesschau Elon Musk, kicker Bundesliga, Wikipedia/GALA) → false.
2. **test/provider.test.ts** (s2): ZERO_HIT_DRIFT_RE matcht
   „bing: Filler-SERP erkannt (0/3 …)" → classifyFallback-Trigger
   `degraded: …` + outcomeFailureReason ≠ null; Negative-Test:
   Deferred-/Drop-Notes triggern weiterhin nicht.
3. **test/bing.test.ts** (s3, Retry): Retry-Pfad mit Stub-Page (Muster der
   bestehenden Fixture-Tests via headless Chromium + setContent): erster
   DOM = Filler-Fixture, zweiter = Korrekt-Fixture → 2 Navigationen,
   qs=ns in der zweiten URL, Endergebnis ok; Budget-Gate: Deadline mit
   < 12 s Rest → kein Retry, filler-Note durch.
4. **Live-Smoke** (s4): `Elon Musk News` week + `elon musk spacex fusion`
   + `titanic cast` gegen den headed Broker.

## 4. Offene Fragen für s2/s3

1. **Q2/Q3 qs=ns-Ergebnisqualität**: Wikipedia/GALA-Starporträts statt
   echter „spacex fusion"/„Tesla Aktie"-Treffer — Overlap ✓, Intent-Treffer
   unklar. Reicht das als „nicht-Filler", oder soll der Retry-Check
   zusätzlich einen Second-Draw (gleiche URL, anderer Load) erlauben?
   Datenlage: Q2/Q3 waren in 5+5 Loads NIE korrekt unter base → Re-Draw
   unter base war aussichtslos; qs=ns ist der einzige belegte Kipp.
2. **Wo Guard-Feld**: `filler: boolean` im BingSearchResponse vs. in
   `BingParseStats`? (Vorschlag: eigenes Feld — Stats sind DOM-Zähler.)
3. **Note-Wortlaut**: muss „Filler-SERP" enthalten (Regex-Anker) —
   exakter Wortlaut + Ratio-Angabe in s2 fixieren.
4. **Stoppwort-Liste**: DE+EN Minimalset in s2 festlegen (Vorschlag ~25
   Terms), Pflegeort = bingQuality.ts-Konstante.
5. **Broker-UA (H2)**: Headless-Default lässt sich separatum bewerten
   (GOOGLESEARCH_HEADLESS / Broker-Flag) — NICHT in diesen Plan
   hineinziehen; Backlog-Notiz für s4-Doku.
6. **Connectivity-Roulette**: betraf nur SchnellNavigation-Diagnostik.
   Produkt-Regime (1 Nav/Suche) unverändert — aber falls s3-Live-Smokes
   ERR_CONNECTION_CLOSED sehen: Warmup-Nav + Retry im Skript, nicht im
   Produkt.

## 5. Artefakte

- `tools/probe-bing-filler.ts` — Wegwerf-Probe (Modi: none/second/third/
  fourth/fifth; warmup/recovery/throttle-aware).
- Logs: /tmp/probe-bing-filler{3..13}.log (Diagnose-Runden).
- Commit: Plan-Doku + Probe-Skript (s1).
## 6. Implementierungsstand s3 (2026-12-21)

### s2 — Quality-Guard (Commit 283b223)

- Modul **`src/serp-quality.ts`** (nicht §B-Name `bingQuality.ts` —
  Browser-/playwright-frei wie urls.ts/consensus.ts): `tokenizeTerms()`
  (Umlaut-Expansion BEIDE Seiten, Einzeichen-Raus, 28 Stoppwörter DE+EN
  in expandierter Form, Dedupe), `serpRelevance()` (`{hits, checked,
  ratio, judgeable}`), `isFillerSerp()`. Schwellwert ganzzahlig:
  `hits × 3 ≤ checked` — 0/3 UND 1/3 → Filler (s1-Daten: korrekte SERPs
  ≥ 2/3 in 15/15 Loads, alle 12+ Filler-Loads 0/3).
- **Kein `filler`-Feld im BingSearchResponse** (Offene Frage 2): die
  Note baut die extrahierte Pure-Funktion `bingDegradeNotes(query, res)`
  in src/search.ts (exported) aus `serpRelevance` über die Top-Titel.
  Note-Wortlaut (Offene Frage 3): `bing: Filler-SERP erkannt (n/3
  Top-Titel ohne Query-Bezug)` — n = checked − hits.
- `ZERO_HIT_DRIFT_RE` (provider.ts) um `|Filler-SERP` erweitert →
  classifyFallback() + outcomeFailureReason() sehen den Filler als
  Failure; Health-Store ohne Code-Änderung (generischer Threshold 2).
- Tests: test/serp-quality.test.ts (12, inkl. echter s1-Fixture-Titel)
  + 1 in test/provider.test.ts.

### s3 — qs=ns-Retry (zweiter Wurf)

- **Ort/Variante wie §D**: Retry in src/bing.ts — `runBingSerp()`
  (exportiert, Page injizierbar: Verdrahtungstests mit route-
  Interception; `bingSearch()` bleibt die newPage()/close()-Schale).
  Ein Wurf = `loadBingSerpAttempt()` (goto → Consent → Wait → Kernel);
  nach dem ersten Wurf entscheidet `bingQsNsRetryDecision()` (pure,
  exportiert): Filler (serpRelevance) UND Rest-Deadline ≥
  `BING_RETRY_MIN_REMAINING_MS` (12 s, §D-Vorschlag; Muster
  PAGE_BUDGET_FLOOR_MS/ASSIST_RETRY_MIN_REMAINING_MS) → zweiter Wurf
  auf DERSELBEN Page mit `buildBingUrl(…, { qsNs: true })` (`&qs=ns`).
  Max 1 Retry; ohne Deadline (Direct-Call) → festes Budget, Retry
  erlaubt; zweiter Wurf deadline-abgeschnitten → erster Wurf bleibt.
- **Response-Feld `qsNsRetry: "none" | "attempted" | "skipped"`** —
  Treffer/Canary/HTML stammen bei "attempted" aus dem zweiten Wurf.
  Health-Store sieht nur das Endergebnis (§D: ein Run = eine
  Lane-Bewertung).
- **Notes** (bingDegradeNotes(), drittes Argument `qsNsRetry`): nur wenn
  der (ggf. zweite) Wurf weiterhin filler ist — `attempted` → Retry-Note
  `bing: Filler-SERP → Retry mit &qs=ns gefahren (max. 1 Wurf)` VOR der
  Filler-Note (Ratio des ZWEITEN Wurfs); `skipped` → Budget-Note
  `… qs=ns-Retry übersprungen (Restbudget < 12000 ms)` + Filler-Note.
  Beide Wortlaute tragen den Anker „Filler-SERP" → dieselbe
  Failure-Semantik. Sauberer zweiter Wurf → keine Note (gute Treffer,
  Level ok). Drift/0-Treffer nach Retry behalten ihren Vorrang.
- **Tests**: test/bing-retry.test.ts (8): URL-Bau, Entscheidungs-
  matrix (filler/clean × Deadline drüber/drunter/ohne), Notizketten,
  classifyFallback/outcomeFailureReason-Verdrahtung, 4 browserseitige
  runBingSerp()-Tests mit route-Interception (Filler→Retry→sauber,
  Budget-Gate skipped, Erstwurf sauber, Filler bleibt).

### News-Vertical (§E): bewusst verworfen (v1)

- s1-Freigabe war konditional („falls der Retry in Live-Tests weiter
  Filler durchlässt"). Der s3-Live-Smoke (tools/smoke-bing-retry.ts,
  Wegwerf-Skript; Q1 „Elon Musk News" week ×2, Q2 „elon musk spacex
  fusion" week, Q3 „Elon Musk Tesla Aktie" week, jeweils Broker-Path)
  lieferte **jeweils korrekte SERPs ohne Retry** (qsNsRetry "none",
  keine Notes; Q2/Q3 sogar mit Wikipedia/GALA-Treffern unter base —
  der Fill ist load-abhängig, das Produkt-Regime 1 Nav/Suche sieht
  ihn selten). Die Bedingung für den Re-Open („Retry lässt Filler
  durch") ist damit **nicht eingetreten** → §E-Verdict steht:
  KEINE News-Vertical in v1. Re-Open nur, falls künftige Smokes
  Filler trotz Retry durchlassen (dann: div.news-card-Kernel, ~30
  Zeilen, eigener Canary/Degradepfad — s1-Markup-Befund §1f).

### Live-Smoke s3 (Bing-only, kein Google-Budget)

- Direkt-Skript (runBingSerp, Broker-Path): 4 Läufe, alle qsNsRetry
  "none", notes [] — Q1: Handelsblatt/tagesschau/ZEIT/RND/Google
  News; Q2+Q3: de-/en-Wikipedia + GALA.
- pi_search-Tool-Form (`engines: ["bing"]`, timeRange week,
  cacheTtlMs 0): Bing-Sektion **10/10 relevante Titel**, status ok,
  keine Notes, ein bing-navigate-Wurf (291 ms Engine-Wall-Time).
- Der Retry-Pfad selbst ist live nicht über einen Filler-Trigger
  gelaufen (Filler-Ladung traf in diesen Smokes nicht ein) — er ist
  browserseitig über route-Interception (test/bing-retry.test.ts)
  belegt: Filler-Erstwurf → qs=ns-Zweitwurf → korrekte Treffer.
