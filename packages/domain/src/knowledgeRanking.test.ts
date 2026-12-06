import { describe, expect, it } from "vitest";
import { countKnowledgeTokens, EMBEDDING_INPUT_MAX_BYTES, isPriceQuestion, knowledgeLookupResult, matchKnowledgeEntries, rankKnowledgeEntries, rerankedLookupResult, EMBEDDING_INPUT_TOKEN_BUDGET, fuseKnowledgeRanks, knowledgeLexicalQueries, knowledgePassageWeight, knowledgeQueryTerms, splitToByteBudget, splitToTokenBudget, withinKnowledgeBudget, type KnowledgePassage } from "./knowledgeRanking";

const passage = (id: string): KnowledgePassage => ({ chunkId: id, documentId: "document", title: "Management", content: "MNGT 10407", sourceUrl: "https://example.com/courses", sourceRevision: 2, sequence: 0 });
/** A passage of its own page, opening with its own section heading unless content says otherwise. */
const pagePassage = (id: string, url: string | null, content = `## Section ${id}\nMNGT 10407`): KnowledgePassage => ({ ...passage(id), documentId: url ?? `${id}.pdf`, sourceUrl: url, content });

describe("knowledge ranking", () => {
  it("matches dotted and plain acronyms without splitting course identifiers", () => {
    expect(knowledgeQueryTerms("B.A.A. Management MNGT 10407")).toEqual(["baa", "management", "mngt", "10407"]);
    expect(knowledgeLexicalQueries(["baa", "management", "10407"])).toEqual({ any: "(baa | b.a.a) | management | 10407", all: "(baa | b.a.a) & management & 10407", each: ["(baa | b.a.a)", "management", "10407"] });
    expect(knowledgeLexicalQueries(["trunking", "minutes", "hosted", "prices", "fees", "sip"]).each).toEqual(["trunk:*", "minut:*", "(host:* | h.o.s.t.e.d)", "(pric:* | p.r.i.c.e.s)", "(fees | f.e.e.s)", "(sip | s.i.p)"]);
  });
  it("promotes evidence found by both searches without duplicating it", () => {
    expect(fuseKnowledgeRanks([[passage("a"), passage("b")], [passage("b"), passage("c")]]).map(p => p.chunkId)).toEqual(["b", "a", "c"]);
  });
  it("does not inflate scores for duplicate candidates within one index", () => {
    expect(fuseKnowledgeRanks([[passage("a"), passage("a")], [passage("b")]])).toHaveLength(2);
  });
  it("caps the number of passages", () => {
    expect(fuseKnowledgeRanks([Array.from({ length: 20 }, (_, i) => passage(String(i)))])).toHaveLength(6);
  });
  it("ranks a pricing page above blog posts that matched the question better", () => {
    const page = (id: string, url: string): KnowledgePassage => ({ ...passage(id), documentId: url, sourceUrl: url });
    const blogs = Array.from({ length: 8 }, (_, i) => page(`blog-${i}`, `https://example.com/blog/competitor-${i}-pricing`));
    const pricing = page("pricing", "https://example.com/pricing");
    const fused = fuseKnowledgeRanks([[...blogs, pricing], [...blogs.slice(0, 4), pricing]]);
    expect(fused[0]?.chunkId).toBe("pricing");
  });
  it("ranks the pricing page above solution pages whose price FAQ matched the question better", () => {
    const page = (id: string, url: string) => pagePassage(id, url);
    const solutions = ["dental-clinics", "law-firms", "plumbers"].map(slug => page(slug, `https://example.com/solutions/${slug}`));
    const pricing = page("pricing", "https://example.com/fr/tarifs");
    const fused = fuseKnowledgeRanks([[...solutions, pricing], [...solutions, pricing]]);
    expect(fused.map(p => p.chunkId)).toEqual(["pricing", "dental-clinics", "law-firms", "plumbers"]);
  });
  it("weighs pricing pages above other product pages, in any language", () => {
    const weight = (url: string | null) => knowledgePassageWeight({ sourceUrl: url });
    for (const url of ["https://example.com/pricing", "https://example.com/fr/tarifs", "https://example.com/es/precios", "https://example.com/sr/cene"]) {
      expect(weight(url)).toBeGreaterThan(weight("https://example.com/solutions/dental-clinics"));
      expect(weight(url)).toBeGreaterThan(weight("https://example.com/features/inbox"));
    }
    expect(weight("https://example.com/solutions/dental-clinics")).toBeGreaterThan(weight("https://example.com/about"));
    expect(weight("https://example.com/blog/pricing-compared")).toBeLessThan(weight(null));
  });
  it("weighs a pricing page as any other page on a question that isn't about price", () => {
    expect(knowledgePassageWeight({ sourceUrl: "https://example.com/pricing" }, { priceQuestion: false })).toBe(knowledgePassageWeight({ sourceUrl: "https://example.com/careers" }));
    expect(knowledgePassageWeight({ sourceUrl: "https://example.com/pricing" }, { priceQuestion: true })).toBeGreaterThan(knowledgePassageWeight({ sourceUrl: "https://example.com/solutions/dental-clinics" }));
    const page = (id: string, url: string): KnowledgePassage => ({ ...passage(id), documentId: url, sourceUrl: url });
    const pricing = page("pricing", "https://example.com/pricing");
    const setup = page("setup", "https://docs.example.com/self-hosting/phone-calls");
    expect(fuseKnowledgeRanks([[setup, pricing], [setup, pricing]], 6, { priceQuestion: false }).map(p => p.chunkId)).toEqual(["setup", "pricing"]);
    expect(fuseKnowledgeRanks([[setup, pricing], [setup, pricing]]).map(p => p.chunkId)).toEqual(["pricing", "setup"]);
  });
  it("ranks a guide above API reference and changelog pages that matched the question better", () => {
    const page = (id: string, url: string): KnowledgePassage => ({ ...passage(id), documentId: url, sourceUrl: url });
    const reference = Array.from({ length: 6 }, (_, i) => page(`reference-${i}`, `https://docs.example.com/api-reference/calls/operation-${i}`));
    const changelog = page("changelog", "https://docs.example.com/changelog");
    const guide = page("guide", "https://docs.example.com/guides/phone-numbers");
    const fused = fuseKnowledgeRanks([[changelog, ...reference, guide], [changelog, ...reference.slice(0, 3), guide]]);
    expect(fused[0]?.chunkId).toBe("guide");
  });
  it("keeps one language copy of a page, the one that ranks first", () => {
    const page = (id: string, url: string): KnowledgePassage => ({ ...passage(id), documentId: url, sourceUrl: url });
    const fused = fuseKnowledgeRanks([[page("en-1", "https://example.com/pricing"), page("fr-1", "https://example.com/fr/pricing"), page("en-2", "https://example.com/pricing"), page("about", "https://example.com/about")]]);
    expect(fused.map(p => p.chunkId)).toEqual(["en-1", "en-2", "about"]);
  });
  it("gives one page at most two of the top passages while other pages matched", () => {
    const page = (id: string, url: string) => pagePassage(id, url);
    const guide = Array.from({ length: 5 }, (_, i) => page(`guide-${i}`, "https://example.com/answering-service-cost"));
    const others = ["dentists", "law-firms", "plumbers", "salons"].map(path => page(path, `https://example.com/${path}`));
    const fused = fuseKnowledgeRanks([[...guide, ...others], [...guide, ...others]]);
    expect(fused.map(p => p.chunkId)).toEqual(["guide-0", "guide-1", "dentists", "law-firms", "plumbers", "salons"]);
  });
  it("fills the remaining places with a page's further passages when few pages matched", () => {
    const page = (id: string, url: string) => pagePassage(id, url);
    const handbook = Array.from({ length: 5 }, (_, i) => page(`handbook-${i}`, "https://example.com/handbook"));
    const fused = fuseKnowledgeRanks([[...handbook, page("parking", "https://example.com/parking")]]);
    expect(fused.map(p => p.chunkId)).toEqual(["handbook-0", "handbook-1", "parking", "handbook-2", "handbook-3", "handbook-4"]);
  });
  it("keeps two passages of a section many pages repeat while other passages matched", () => {
    const faq = (slug: string) => pagePassage(slug, `https://example.com/solutions/${slug}`, "## How much does it cost?\nPlans are billed per month.");
    const industries = ["dentists", "law-firms", "plumbers", "salons", "hotels", "spas"].map(faq);
    const intro = pagePassage("dentists-intro", "https://example.com/solutions/dentists", "# AI receptionist for dentists\nAnswer every call.");
    const overview = pagePassage("overview", "https://example.com/solutions/overview", "## Plans for every business\nEach plan is billed per month.");
    const fused = fuseKnowledgeRanks([[...industries, intro, overview]]);
    expect(fused.map(p => p.chunkId)).toEqual(["dentists", "law-firms", "dentists-intro", "overview", "plumbers", "salons"]);
  });
  it("caps an uploaded file's passages the same way", () => {
    const file = (id: string, documentId: string): KnowledgePassage => ({ ...pagePassage(id, null), documentId });
    const fused = fuseKnowledgeRanks([[...Array.from({ length: 4 }, (_, i) => file(`menu-${i}`, "menu.pdf")), ...["a", "b", "c", "d"].map(id => file(id, `${id}.pdf`))]]);
    expect(fused.map(p => p.chunkId)).toEqual(["menu-0", "menu-1", "a", "b", "c", "d"]);
  });
  it("preserves French terms and exact identifier components", () => {
    expect(knowledgeQueryTerms("Quel est le numéro du cours de stratégie MNGT 10407 ?")).toEqual(["stratégie", "mngt", "10407"]);
  });
  it("drops Spanish, Serbian and elided French function words", () => {
    expect(knowledgeQueryTerms("¿Cuál es el precio de la limpieza dental?")).toEqual(["precio", "limpieza", "dental"]);
    expect(knowledgeQueryTerms("Koja je cena čišćenja zuba?")).toEqual(["cena", "čišćenja", "zuba"]);
    expect(knowledgeQueryTerms("Qu'est-ce que l'assurance couvre ?")).toEqual(["assurance", "couvre"]);
    expect(knowledgeQueryTerms("What are the")).toEqual([]);
  });
  it("budgets whole multilingual passages without cutting identifiers", () => {
    const budget = countKnowledgeTokens("éé\n");
    expect(withinKnowledgeBudget(["éé", "MNGT 10407"], budget, value => value)).toEqual(["éé"]);
    expect(withinKnowledgeBudget(["longer than budget ".repeat(100), "10407"], 5, value => value)).toEqual(["10407"]);
  });
  it("keeps capitalized identifiers that collide with another language's function words", () => {
    expect(knowledgeQueryTerms("What is your PO number?")).toEqual(["po"]);
    expect(knowledgeQueryTerms("Do you deliver to LA?")).toEqual(["deliver", "la"]);
    expect(knowledgeQueryTerms("where is la clinique")).toEqual(["clinique"]);
    expect(knowledgeQueryTerms("WHAT IS YOUR PO NUMBER")).toEqual([]);
  });
});

describe("price questions", () => {
  it.each([
    "how much does a call cost", "How much does LobbyStack cost per month?", "What are your prices?", "Is there a setup fee?", "Do you charge for extra minutes?",
    "combien coûte un appel", "Quels sont vos TARIFS ?", "C'est combien par mois ?", "Y a-t-il des frais d'installation ?",
    "¿cuánto cuesta una llamada?", "¿Cuál es el precio del plan Pro?",
    "koliko košta poziv", "Koja je cena?", "Kolika je cijena?",
    "Was kostet ein Anruf?", "Quanto custa?", "Wat kost het?", "Ile kosztuje połączenie?", "Fiyatı ne kadar?", "Magkano po?", "Сколько стоит звонок?", "Скільки коштує дзвінок?",
    "Is it 30 $ a month?", "Est-ce 30 € ?",
  ])("reads a price question in %s", (query) => {
    expect(isPriceQuestion(query)).toBe(true);
  });

  it.each([
    "do you support Spanish", "hours", "what integrations", "Can I keep my business number?", "Where do I park?", "J'ai pris rendez-vous hier",
    "How much time does a cleaning take?", "Combien de temps dure un rendez-vous ?", "¿Cuánto tiempo tarda?", "Koliko dugo traje pregled?", "",
  ])("reads no price question in %s", (query) => {
    expect(isPriceQuestion(query)).toBe(false);
  });

  it("reads a long adversarial question in linear time", () => {
    const inputs = [
      "how much ".repeat(200_000) + "time",
      "combien de ".repeat(200_000),
      "é".repeat(1_000_000),
      "a-".repeat(1_000_000),
      "x".repeat(2_000_000),
    ];
    const startedAt = performance.now();
    for (const input of inputs) isPriceQuestion(input);
    expect(performance.now() - startedAt).toBeLessThan(100);
  });

  it("puts the best pricing passage first for a price question and leaves other questions alone", () => {
    const solutions = ["dentists", "law-firms", "plumbers", "salons"].map(slug => pagePassage(slug, `https://example.com/solutions/${slug}`));
    const lists = [[...solutions, pagePassage("blog", "https://example.com/blog/pricing"), pagePassage("plans", "https://example.com/solutions/dentists/pricing")], solutions];
    expect(fuseKnowledgeRanks(lists).map(p => p.chunkId)).toEqual(["dentists", "law-firms", "plumbers", "salons", "plans", "blog"]);
    expect(fuseKnowledgeRanks(lists, 6, { pricingPages: [] }).map(p => p.chunkId)).toEqual(["plans", "dentists", "law-firms", "plumbers", "salons", "blog"]);
    expect(fuseKnowledgeRanks([solutions], 6, { pricingPages: [] }).map(p => p.chunkId)).toEqual(["dentists", "law-firms", "plumbers", "salons"]);
  });

  it("adds the pricing pages' passages a price question's lists missed, in their order, without changing which language copy stays", () => {
    const solutions = ["dentists", "law-firms", "plumbers", "salons"].map(slug => pagePassage(slug, `https://example.com/solutions/${slug}`));
    const support = pagePassage("support", "https://example.com/pricing/self-hosted");
    const plans = pagePassage("plans", "https://example.com/pricing");
    expect(fuseKnowledgeRanks([solutions, solutions], 6, { pricingPages: [support, plans] }).map(p => p.chunkId)).toEqual(["support", "dentists", "law-firms", "plumbers", "salons", "plans"]);

    const english = pagePassage("english", "https://example.com/pricing");
    const french = pagePassage("french", "https://example.com/fr/pricing");
    expect(fuseKnowledgeRanks([[english, french, ...solutions]], 6, { pricingPages: [french, english] }).map(p => p.chunkId)).toEqual(["english", "dentists", "law-firms", "plumbers", "salons"]);
  });
});

describe("knowledge token budget", () => {
  it("counts words, digit groups, symbols and line breaks", () => {
    expect(countKnowledgeTokens("")).toBe(0);
    expect(countKnowledgeTokens("Parking is free.")).toBe(5);
    expect(countKnowledgeTokens("1250")).toBe(2);
    expect(countKnowledgeTokens("éé\n")).toBe(2);
  });

  // Real o200k counts, measured with js-tiktoken 1.0.21.
  it.each([
    ["an English passage", "Our clinic is open Monday to Friday from 8 a.m. to 6 p.m. Parking is free behind the building. New patients should arrive 15 minutes early to fill out forms.", 39],
    ["a French passage", "Notre clinique est ouverte du lundi au vendredi de 8 h à 18 h. Le stationnement est gratuit derrière l’édifice.", 28],
    [
      "a JSON passage with UUIDs",
      JSON.stringify({ chunkId: "3f2b8c1e-5a7d-4e2b-9c6f-1d8a0b4e7f21", documentId: "9a1c4e7b-2d3f-4b8a-8e5c-6f0d1a2b3c4d", content: "Parking is free behind the building." }),
      90,
    ],
    ["a Chinese passage", "我们的诊所周一至周五上午八点至下午六点营业。大楼后面有免费停车场。新患者应提前十五分钟到达填写表格。", 38],
    ["a Japanese passage", "当クリニックは月曜日から金曜日の午前8時から午後6時まで営業しています。建物の裏に無料駐車場があります。", 35],
    ["a Korean passage", "저희 병원은 월요일부터 금요일까지 오전 8시부터 오후 6시까지 운영합니다. 건물 뒤에 무료 주차장이 있습니다.", 34],
    ["a Russian passage", "Наша клиника открыта с понедельника по пятницу с 8 до 18 часов. Бесплатная парковка находится за зданием. Новым пациентам следует прийти за пятнадцать минут.", 43],
    ["an Arabic passage", "عيادتنا مفتوحة من الاثنين إلى الجمعة من الساعة 8 صباحًا حتى 6 مساءً. يوجد موقف مجاني خلف المبنى.", 28],
    ["a Hebrew passage", "המרפאה שלנו פתוחה מיום שני עד שישי משעה 8 בבוקר עד 6 בערב. יש חניה חינם מאחורי הבניין.", 37],
    ["a Hindi passage", "हमारा क्लिनिक सोमवार से शुक्रवार सुबह 8 बजे से शाम 6 बजे तक खुला रहता है। इमारत के पीछे मुफ्त पार्किंग है।", 33],
  ])("does not undercount %s", (_label, text, realTokens) => {
    const estimate = countKnowledgeTokens(text);
    expect(estimate).toBeGreaterThanOrEqual(realTokens);
    expect(estimate).toBeLessThanOrEqual(Math.ceil(realTokens * 2.5));
  });

  it("skips items that would exceed the budget and keeps later ones that fit", () => {
    expect(withinKnowledgeBudget(["word ".repeat(10), "short", "tiny"], 3, value => value)).toEqual(["short"]);
  });
});

describe("splitting an embedding input", () => {
  it("keeps text that already fits as one piece", () => {
    expect(splitToTokenBudget("Parking is free behind the building.")).toEqual(["Parking is free behind the building."]);
  });

  it("cuts an oversized passage into pieces under the provider's limit", () => {
    const text = "Our clinic is open Monday to Friday. ".repeat(2_000);
    const pieces = splitToTokenBudget(text, 100);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => countKnowledgeTokens(piece) <= 100)).toBe(true);
    expect(pieces.join(" ")).toBe(text.trim());
  });

  it("splits one word longer than the budget without dropping characters", () => {
    const text = "ж".repeat(20_000);
    const pieces = splitToTokenBudget(text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => countKnowledgeTokens(piece) <= EMBEDDING_INPUT_TOKEN_BUDGET)).toBe(true);
    expect(pieces.join("")).toBe(text);
  });

  it("rejects a budget that cannot hold one token", () => {
    expect(() => splitToTokenBudget("hello", 0)).toThrow("Invalid token budget.");
  });
});

describe("splitToByteBudget", () => {
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");

  it("keeps text within the budget whole", () => {
    expect(splitToByteBudget("Open Monday to Friday.")).toEqual(["Open Monday to Friday."]);
  });

  // cl100k needs about 1.4 tokens per estimated token on Vietnamese, so these
  // pieces passed the token budget and the provider rejected them.
  it("cuts Vietnamese text between words within the byte budget", () => {
    const text = "Chúng tôi mở cửa từ thứ Hai đến thứ Sáu, từ chín giờ sáng đến năm giờ chiều. ".repeat(800).trim();
    expect(splitToTokenBudget(text).some((piece) => bytes(piece) > EMBEDDING_INPUT_MAX_BYTES)).toBe(true);
    const pieces = splitToByteBudget(text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => bytes(piece) <= EMBEDDING_INPUT_MAX_BYTES)).toBe(true);
    expect(pieces.slice(0, -1).every((piece) => bytes(piece) > EMBEDDING_INPUT_MAX_BYTES / 2)).toBe(true);
    expect(pieces.join(" ")).toBe(text);
  });

  it("cuts a run without spaces, such as a base64 image, between characters", () => {
    const text = "iVBORw0KGgoAAAANSUhEUgAA+/".repeat(2_000);
    const pieces = splitToByteBudget(text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => bytes(piece) <= EMBEDDING_INPUT_MAX_BYTES)).toBe(true);
    expect(pieces.join("")).toBe(text);
  });

  it("never splits a character across pieces", () => {
    const text = "😀".repeat(100);
    const pieces = splitToByteBudget(text, 10);
    expect(pieces).toHaveLength(50);
    expect(pieces.every((piece) => piece === "😀😀")).toBe(true);
  });

  it("rejects a budget that cannot hold one character", () => {
    expect(() => splitToByteBudget("hello", 4)).toThrow("Invalid byte budget.");
  });
});

describe("knowledgeLookupResult", () => {
  const entries = [
    { id: "entry-1", title: "Parking", content: "Parking is behind the building.", priority: 1 },
    { id: "entry-2", title: "Payment", content: "We take cards and cash.", priority: 9 },
  ];

  it("ranks the matching entries with the search's passages, an entry first at each rank", () => {
    const passage = (id: string) => ({ chunkId: id, documentId: `doc-${id}`, title: "/visit", content: `Visitor parking ${id}.`, sourceUrl: "https://example.com/visit", sourceRevision: 1, sequence: 0 });
    const result = knowledgeLookupResult({ outcome: "found", matches: ["a", "b", "c", "d", "e", "f"].map(passage) }, matchKnowledgeEntries(entries, "Where is parking?"));
    expect(result.outcome).toBe("found");
    expect(result.matches.map((match) => match.sourceId)).toEqual(["entry-1", "doc-a", "doc-b", "doc-c", "doc-d", "doc-e"]);
    expect(result.matches[0]).toEqual({ kind: "entry", sourceId: "entry-1", title: "Parking", text: "Parking is behind the building.", url: null });
  });

  it("leaves out an entry the token budget can't hold", () => {
    const long = { kind: "entry" as const, sourceId: "long", title: "Long", text: "word ".repeat(4000), url: null };
    const passage = { chunkId: "c1", documentId: "doc-1", title: "/visit", content: "Visitor parking is free.", sourceUrl: "https://example.com/visit", sourceRevision: 1, sequence: 0 };
    expect(knowledgeLookupResult({ outcome: "found", matches: [passage] }, [long]).matches.map((match) => match.sourceId)).toEqual(["doc-1"]);
  });

  it("still answers from entries when the search failed, and is unavailable only with nothing to return", () => {
    expect(knowledgeLookupResult(null, matchKnowledgeEntries(entries, "Do you take cards?")).matches.map((match) => match.sourceId)).toEqual(["entry-2"]);
    expect(knowledgeLookupResult(null, [])).toEqual({ outcome: "unavailable", matches: [] });
    expect(knowledgeLookupResult({ outcome: "empty", matches: [] }, [])).toEqual({ outcome: "empty", matches: [] });
  });
});

describe("rankKnowledgeEntries", () => {
  const entries = [
    { id: "roles", title: "Partner team roles", content: "A partner console has three roles: owner, admin and member.", priority: 0 },
    { id: "trial", title: "Is there a free trial?", content: "Yes. Free includes 30 voice minutes.", priority: 0 },
    { id: "number", title: "Can I keep my business number?", content: "Yes. Forward your existing line.", priority: 5 },
  ];

  it("offers an entry near the question's meaning though no word matches, as for a question in another language", () => {
    expect(rankKnowledgeEntries(entries, "Quels rôles peut avoir l'équipe ?", [{ id: "roles", distance: 0.41 }, { id: "trial", distance: 0.78 }]).map((entry) => entry.sourceId)).toEqual(["roles"]);
  });

  it("puts an entry both its words and its meaning find first", () => {
    expect(rankKnowledgeEntries(entries, "Is there a free trial to keep my business line?", [{ id: "trial", distance: 0.3 }]).map((entry) => entry.sourceId)).toEqual(["trial", "number"]);
  });

  it("keeps word matches and skips entries only near by nothing", () => {
    expect(rankKnowledgeEntries(entries, "Can I keep my number?", [{ id: "trial", distance: 0.55 }, { id: "unknown", distance: 0.1 }]).map((entry) => entry.sourceId)).toEqual(["number"]);
  });
});

describe("pricing pages on a price question", () => {
  const page = (id: string, url: string): KnowledgePassage => ({ chunkId: id, documentId: id, title: id, content: `${id} text`, sourceUrl: url, sourceRevision: 1, sequence: 0 });

  it("take two places at most, so a passage both sides ranked first stays in", () => {
    const setupFee = page("setup-fee", "https://example.com/solutions/dental");
    // Two passages each of the pricing page and the self-hosted pricing page.
    const pricing = ["plans", "faq", "support", "editions"].map((id, index) => ({ ...page(id, index < 2 ? "https://example.com/pricing" : "https://example.com/pricing/self-hosted"), documentId: index < 2 ? "pricing" : "self-hosted" }));
    const fused = fuseKnowledgeRanks([[setupFee, ...pricing], [setupFee, ...pricing]], 6, { priceQuestion: true, pricingPages: pricing });
    expect(fused.slice(0, 3).map((passage) => passage.chunkId)).toContain("setup-fee");
    expect(fused.slice(0, 3).filter((passage) => passage.sourceUrl?.includes("/pricing")).length).toBe(2);
    expect(fused).toHaveLength(5);
  });

  it("still return their further passages ahead of passages only the embedding side found", () => {
    const pricing = ["plans", "faq", "support", "editions"].map((id, index) => ({ ...page(id, index < 2 ? "https://example.com/pricing" : "https://example.com/pricing/self-hosted"), documentId: index < 2 ? "pricing" : "self-hosted" }));
    const nearest = ["parking", "hours", "team", "careers"].map((id) => page(id, `https://example.com/${id}`));
    const fused = fuseKnowledgeRanks([pricing, [...pricing, ...nearest]], 6, { priceQuestion: true, pricingPages: pricing, keywordMatches: new Set(pricing.map((passage) => passage.chunkId)) });
    expect(fused.slice(0, 4).map((passage) => passage.chunkId)).toEqual(["plans", "faq", "support", "editions"]);
    expect(fused).toHaveLength(6);
  });
});

describe("rerankedLookupResult", () => {
  const passage = (id: string, content: string): KnowledgePassage => ({ chunkId: id, documentId: `doc-${id}`, title: `/${id}`, content, sourceUrl: `https://example.com/${id}`, sourceRevision: 1, sequence: 0 });
  const entries = [{ id: "roles", title: "Partner team roles", content: "Owners, admins and members.", priority: 0 }];

  it("keeps the reranker's order across passages and entries, and skips a passage the search dropped", () => {
    const result = rerankedLookupResult({ outcome: "found", matches: [passage("billing", "Open Settings > Plan and billing."), passage("plans", "Starter is $30.")] }, [{ kind: "document", id: "billing" }, { kind: "entry", id: "roles" }, { kind: "document", id: "gone" }, { kind: "document", id: "plans" }], entries);
    expect(result.outcome).toBe("found");
    expect(result.matches.map((match) => match.sourceId)).toEqual(["doc-billing", "roles", "doc-plans"]);
  });

  it("comes back empty when the reranker picked nothing", () => {
    expect(rerankedLookupResult({ outcome: "empty", matches: [] }, [], entries)).toEqual({ outcome: "empty", matches: [] });
  });
});

