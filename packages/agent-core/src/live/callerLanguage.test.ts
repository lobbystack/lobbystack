import { describe, expect, it } from "vitest";

import { callerLanguage, turnLanguage } from "./callerLanguage";

describe("turnLanguage", () => {
  it.each([
    ["How much does the Pro plan cost per month?", "English"],
    ["Bonjour, combien coûte le forfait pour une petite clinique?", "French"],
    ["Hola, ¿cuánto cuesta el plan para mi negocio?", "Spanish"],
    ["Olá, quanto custa o plano para minha empresa? Obrigado.", "Brazilian Portuguese"],
    ["Ciao, quanto costa il piano? Grazie.", "Italian"],
    ["Hallo, wie viel kostet der Plan für mein Geschäft?", "German"],
    ["Hallo, hoeveel kost het voor mijn bedrijf? Dank.", "Dutch"],
    ["Dzień dobry, ile kosztuje plan dla mojej firmy?", "Polish"],
    ["Merhaba, bu plan için ne kadar ödemem lazım?", "Turkish"],
    ["Hej, vad kostar det för mitt företag? Tack.", "Swedish"],
    ["Kumusta po, magkano ang plano para sa negosyo ko?", "Tagalog (Filipino)"],
    ["Zdravo, koliko košta paket za moj salon? Hvala.", "Serbian (Latin script)"],
    ["Xin chào, gói này bao nhiêu tiền?", "Vietnamese"],
    ["Здравствуйте, сколько стоит тариф?", "Russian"],
    ["Добрий день, скільки коштує тариф для їхньої компанії?", "Ukrainian"],
    ["مرحبا، هل يمكنك التحدث بالعربية؟", "Arabic"],
    ["料金はいくらですか", "Japanese"],
  ])("names the language of %s", (text, language) => {
    expect(turnLanguage(text)).toBe(language);
  });

  it("names no language for a short or empty turn", () => {
    for (const text of ["Okay.", "Yes", "Mm-hmm", "", "12345"]) expect(turnLanguage(text)).toBeUndefined();
  });
});

describe("callerLanguage", () => {
  it("follows a caller who switches language mid-call", () => {
    const turns = ["Hi, how much does the Starter plan cost?", "Okay.", "¿Puede hablar en español, por favor? Quiero saber el precio."];
    expect(callerLanguage(turns, "English")).toBe("Spanish");
    expect(callerLanguage([...turns, "Sí."], "English")).toBe("Spanish");
    expect(callerLanguage([...turns, "Actually, can we go back to English? What does the Pro plan include?"], "English")).toBe("English");
  });

  it("falls back to the call's language when no turn shows one", () => {
    expect(callerLanguage([], "French")).toBe("French");
    expect(callerLanguage(["Okay.", "Yes."], "French")).toBe("French");
  });
});
