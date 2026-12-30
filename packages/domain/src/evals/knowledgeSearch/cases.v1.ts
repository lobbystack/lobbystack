export const knowledgeSearchBenchmarkVersion = "knowledge-search-v1";

/**
 * One question to the LobbyStack business's knowledge, with the passages
 * that answer it. Each group in `answers` is one fact the reply needs, given
 * as alternative phrasings any passage of the corpus may carry; the search
 * answers the question when every group is in its 6 results. A question with
 * no answer in the corpus has no groups. `forbidden` lists text no result
 * should hold, such as an illustration's sample price.
 */
export type KnowledgeSearchCase = {
  id: string;
  category: "call" | "translated" | "paraphrase" | "price" | "rare_term" | "no_answer";
  language: "en" | "fr" | "es" | "sr";
  question: string;
  answers: string[][];
  forbidden?: string[];
};

const VOICE_IS_GPT_LIVE = [
  "Voice runs on OpenAI GPT-Live",
  "Voice calls run on OpenAI GPT-Live",
  "GPT-Live model answers browser calls and phone calls",
  "GPT-Live model holds the conversation",
  "now runs on GPT-Live",
  "languages on OpenAI's GPT-Live",
  "languages, French included, with OpenAI's GPT-Live",
  "LobbyStack has no voice cloning. Pick one of GPT-Live's voices",
];
const PARTNER_ROLES = ["an owner, an admin or a member", "console has three roles", "| **Owner** | Everything an admin can do"];
const PARTNER_TIER_PRICE = ["$49 a month", "$49/mo"];
const ILLUSTRATION_PRICES = ["Essentials$149", "Setup fee $199"];
const SIP_TRUNK = ["Elastic SIP trunk", "Twilio SIP trunk"];
const SELF_HOSTING_COST = ["charges no license fee for self-hosting", "self-hosting costs nothing beyond your servers", "The Complete edition is free under the MIT license"];
const SELF_HOSTING = ["Docker Compose", "on your own server", "self-host it with Docker"];
const PER_MINUTE = ["$0.20/min", "$0.20 a minute", "$0.20 per minute", "$0.20 per voice minute"];
const FORWARDING = ["Forward your existing business line", "Keep your existing number", "Set up call forwarding"];

export const knowledgeSearchCases: KnowledgeSearchCase[] = [
  // Questions from the LobbyStack business's own calls. A made-up vendor name stands in for the one the caller named: like it, it's in no passage.
  { id: "call-voice-vendor", category: "call", language: "en", question: "Does LobbyStack use VoxForge for its receptionist voice technology or voice generation?", answers: [VOICE_IS_GPT_LIVE] },
  { id: "call-partner-admin-levels", category: "call", language: "en", question: "How many different admin levels or permission tiers are available for white-label partners?", answers: [PARTNER_ROLES] },
  { id: "call-white-label-price", category: "call", language: "en", question: "How much does the white label cost?", answers: [PARTNER_TIER_PRICE], forbidden: ILLUSTRATION_PRICES },
  { id: "call-self-hosted-minutes", category: "call", language: "en", question: "If I self-hosted, what are the minutes and how does it work? Does it go through SIP trunking or is there per minutes quota", answers: [SIP_TRUNK, SELF_HOSTING_COST] },
  { id: "call-which-llm", category: "call", language: "fr", question: "Quel LLM tu utilises pour me répondre ?", answers: [VOICE_IS_GPT_LIVE] },
  // In production the partner roles entry, which mentions billing, came first.
  { id: "call-manage-billing", category: "call", language: "en", question: "How do I manage billing?", answers: [["**Plan and billing**"]] },
  { id: "call-price-per-month-fr", category: "call", language: "fr", question: "Je dois payer combien pour faire mon agent qui répond à mes clients ?", answers: [["$30/month", "$24/mo", "$30 a month", "15 browser test minutes"]] },

  // The business's unanswered questions, and others it has no answer to.
  { id: "unanswered-team-size", category: "no_answer", language: "fr", question: "Combien de personnes composent l’équipe de LobbyStack ?", answers: [] },
  { id: "no-answer-ceo-pay", category: "no_answer", language: "fr", question: "Le CEO de LobbyStack gagne combien d'argent ?", answers: [] },
  { id: "no-answer-office", category: "no_answer", language: "en", question: "Do you have an office I can visit?", answers: [] },
  { id: "no-answer-lifetime", category: "no_answer", language: "en", question: "Do you sell a lifetime deal?", answers: [] },
  { id: "no-answer-fax", category: "no_answer", language: "en", question: "Do you have a fax number?", answers: [] },
  { id: "no-answer-whatsapp", category: "no_answer", language: "en", question: "Can the receptionist answer customers on WhatsApp?", answers: [] },
  { id: "no-answer-founder", category: "no_answer", language: "en", question: "Who founded LobbyStack?", answers: [] },
  { id: "no-answer-funding", category: "no_answer", language: "en", question: "Is LobbyStack backed by venture capital?", answers: [] },
  { id: "no-answer-customer-count", category: "no_answer", language: "en", question: "How many businesses use LobbyStack today?", answers: [] },
  { id: "no-answer-android-app", category: "no_answer", language: "en", question: "Is there an Android app for LobbyStack?", answers: [] },
  { id: "no-answer-soc2", category: "no_answer", language: "en", question: "Is LobbyStack SOC 2 certified?", answers: [] },
  { id: "no-answer-mexico-office", category: "no_answer", language: "es", question: "¿Tienen oficinas en México?", answers: [] },
  { id: "no-answer-weather", category: "no_answer", language: "fr", question: "Quel temps fera-t-il demain à Montréal ?", answers: [] },
  { id: "no-answer-capital", category: "no_answer", language: "en", question: "What's the capital of Australia?", answers: [] },

  // Questions in French, Spanish and Serbian about English pages.
  { id: "fr-keep-number", category: "translated", language: "fr", question: "Est-ce que je peux garder mon numéro de téléphone actuel ?", answers: [FORWARDING] },
  { id: "fr-languages", category: "translated", language: "fr", question: "Quelles langues parle la réceptionniste ?", answers: [["70+ languages"]] },
  { id: "fr-voices", category: "translated", language: "fr", question: "Combien de voix différentes puis-je choisir ?", answers: [["22 voices", "How many voices are there? 22"]] },
  { id: "fr-free-trial", category: "translated", language: "fr", question: "Est-ce qu'il y a un essai gratuit ?", answers: [["14-day money-back guarantee", "15 browser test minutes"]] },
  { id: "fr-partner-roles", category: "translated", language: "fr", question: "Quels rôles peut avoir l'équipe d'un partenaire en marque blanche ?", answers: [PARTNER_ROLES] },
  { id: "es-white-label-price", category: "translated", language: "es", question: "¿Cuánto cuesta el plan de marca blanca para agencias?", answers: [PARTNER_TIER_PRICE], forbidden: ILLUSTRATION_PRICES },
  { id: "es-self-host", category: "translated", language: "es", question: "¿Se puede instalar en mi propio servidor?", answers: [SELF_HOSTING] },
  { id: "es-calendar", category: "translated", language: "es", question: "¿Funciona con Google Calendar?", answers: [["Google Calendar, Cal.com"]] },
  { id: "es-calls-at-once", category: "translated", language: "es", question: "¿Cuántas llamadas puede atender al mismo tiempo?", answers: [["calls at once"]] },
  { id: "sr-open-source", category: "translated", language: "sr", question: "Da li je LobbyStack otvorenog koda?", answers: [["MIT License"]] },

  // The same facts in other words than the pages use.
  { id: "paraphrase-voice-choice", category: "paraphrase", language: "en", question: "Can I pick a different voice for my agent?", answers: [["22 voices", "Pick one of GPT-Live's voices"]] },
  { id: "paraphrase-message-alert", category: "paraphrase", language: "en", question: "Will I find out when somebody leaves a message?", answers: [["email alert", "emails you after each call", "Email summary of every call"]] },
  { id: "paraphrase-own-hardware", category: "paraphrase", language: "en", question: "Can I run it on my own hardware instead of your cloud?", answers: [SELF_HOSTING] },
  { id: "paraphrase-existing-line", category: "paraphrase", language: "en", question: "Will it work with the phone line I already have?", answers: [FORWARDING] },
  { id: "paraphrase-partner-billing", category: "paraphrase", language: "en", question: "Who on my agency's team can change what we pay?", answers: [["**Billing** and **Payments** pages", "| **Billing** | Choose your tier, follow your pool, and set its overage | Owners |", "Owners can do everything, including billing"]] },
  { id: "paraphrase-referrals", category: "paraphrase", language: "en", question: "Do you pay people for sending customers your way?", answers: [["20% commission"]] },
  { id: "paraphrase-patient-data", category: "paraphrase", language: "en", question: "Is it safe for my dental patients' health information?", answers: [["makes no HIPAA claim"]] },
  { id: "paraphrase-number-countries", category: "paraphrase", language: "en", question: "Where can I get a local phone number?", answers: [["United States, Canada and Puerto Rico"]] },

  // Price questions.
  { id: "price-per-call", category: "price", language: "en", question: "How much does a call cost?", answers: [PER_MINUTE] },
  { id: "price-pro-plan", category: "price", language: "en", question: "What does the Pro plan cost?", answers: [["$100/month", "$80/mo", "$100 a month"]] },
  { id: "price-setup-fee", category: "price", language: "en", question: "Is there a setup fee?", answers: [["no setup fee"]], forbidden: ILLUSTRATION_PRICES },
  { id: "price-self-host-support", category: "price", language: "en", question: "How much is premium support for a self-hosted install?", answers: [["$25/business/month", "$20/business/mo", "$20/business/month"]] },
  { id: "price-combien-appel", category: "price", language: "fr", question: "Combien coûte un appel ?", answers: [PER_MINUTE] },

  // Rare terms that few passages hold.
  { id: "rare-sip-trunk-sid", category: "rare_term", language: "en", question: "What is TWILIO_SIP_TRUNK_SID used for?", answers: [["TWILIO_SIP_TRUNK_SID"]] },
  { id: "rare-telnyx", category: "rare_term", language: "en", question: "Can I use Telnyx as my carrier?", answers: [["Telnyx"]] },
  { id: "rare-zapier", category: "rare_term", language: "en", question: "Does it connect to Zapier?", answers: [["Zapier"]] },
  { id: "rare-mcp-recording", category: "rare_term", language: "en", question: "Which MCP tool gets a call recording?", answers: [["get_call_recording"]] },
  { id: "rare-hipaa", category: "rare_term", language: "en", question: "Are you HIPAA compliant?", answers: [["makes no HIPAA claim"]] },
];
