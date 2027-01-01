import { describe, expect, it } from "vitest";
import { knowsSomething, type OpenQuestion, readAsk, readSuggestions, suggestionPrompt, withoutNumbers } from "./plan-suggestion-words.js";

const OPEN: OpenQuestion[] = [
  { key: "industry", question: "Which industry?", how: "idea" },
  { key: "vision_statement", question: "What is the vision?", how: "idea" },
  { key: "key_suppliers", question: "Who are the suppliers?", how: "said" },
  { key: "primary_base", question: "Where is the base?", how: "said" },
];
const KNOWN = { "Trading Name": "Sunny Bakery", "Primary Products": "Bread and cakes, 3 sorts" };
const WORDS = ["We bake bread for guesthouses in Durban", "Flour comes from Golden Mill, every Monday"];
const read = (answer: unknown) => readSuggestions(typeof answer === "string" ? answer : JSON.stringify(answer), OPEN, KNOWN, WORDS);

describe("suggested answers for a business's plan", () => {
  it("takes only questions and answers from the app, cut to size", () => {
    const got = readAsk({ open: [...OPEN, { key: "Bad key", question: "x", how: "idea" }, { key: "a", question: " ", how: "idea" }, { key: "b", question: "x", how: "always" }, null], known: { Name: " A \n B ", Empty: "", N: 4 } });
    expect(got).toEqual({ open: OPEN, known: { Name: "A B" } });
    expect(readAsk({ open: Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, question: "x", how: "idea" })) }).open).toHaveLength(12);
    for (const body of [null, "x", [], { open: "x", known: [] }]) expect(readAsk(body)).toEqual({ open: [], known: {} });
  });

  it("a name and a country alone are nothing to go by", () => {
    expect(knowsSomething({ "Trading Name": "Acme", Jurisdiction: "ZA" }, ["Hi there"])).toBe(false);
    expect(knowsSomething({ "Trading Name": "Acme", Industry: "Baking" }, [])).toBe(true);
    expect(knowsSomething({}, WORDS)).toBe(true);
  });

  it("the prompt holds what was told and asked, and says which question is one of fact", () => {
    const prompt = suggestionPrompt(OPEN, KNOWN, WORDS);
    for (const part of ["Primary Products: Bread and cakes, 3 sorts", `- ${WORDS[0]}`, "key_suppliers (fact): Who are the suppliers?", "industry (idea): Which industry?"]) expect(prompt).toContain(part);
  });

  it("says where each one comes from, and a fact only in the owner's own words", () => {
    expect(
      read('Sure:\n```json\n' + JSON.stringify({
        industry: { answer: "Baking for guesthouses", quote: "we bake bread for guesthouses in Durban" },
        vision_statement: { answer: "Every guest in town wakes up to fresh bread.", quote: "" },
        key_suppliers: { answer: "golden mill", quote: "" },
        primary_base: { answer: "Durban, KwaZulu-Natal", quote: "in Durban" },
      }) + "\n```"),
    ).toEqual({
      industry: { answer: "Baking for guesthouses", from: "chat" },
      vision_statement: { answer: "Every guest in town wakes up to fresh bread.", from: "idea" },
      key_suppliers: { answer: "golden mill", from: "chat" },
    });
    // A quote that the owner never wrote, or a word or two, makes it an idea.
    expect(read({ industry: { answer: "Baking", quote: "we are bakers since ever" } }).industry?.from).toBe("idea");
    expect(read({ industry: { answer: "Baking", quote: "bread" } }).industry?.from).toBe("idea");
  });

  it("passes on no number that wasn't told, no link or address, and nothing unasked", () => {
    for (const answer of ["Reach 500 customers", "See https://x.co", "Mail me@x.co", "Call 082 123 4567", "x".repeat(601), " ", 4]) expect(read({ industry: { answer } }), String(answer)).toEqual({});
    expect(read({ industry: { answer: "3 sorts of bread" } }).industry?.answer).toBe("3 sorts of bread");
    expect(read({ shareholder_distribution: { answer: "Ann owns it" } })).toEqual({});
    for (const answer of ["I can't", "{", "[]", "null", "{}"]) expect(read(answer)).toEqual({});
  });

  it("long rows of digits and passwords go no further", () => {
    expect(withoutNumbers("ID 800101 5009 087, pay into 6212345678. Password: hunter2, 30 days")).toBe("ID …, pay into …. Password: … 30 days");
    expect(withoutNumbers("We sell 1200 loaves in 2026")).toBe("We sell 1200 loaves in 2026");
  });
});
