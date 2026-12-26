import { describe, expect, it } from "vitest";
import { aboutPrivateMatters, OUT, withoutPrivate } from "./private-details.js";

// Every name, number and key here is made up; the long ones are put together at run time, so no scanner sees a key.
const key = (start: string) => start + "a1B2c3D4".repeat(4);

describe("what is taken out of a chat before anybody at Sticks Platforms may read it", () => {
  it.each([
    ["a password", "The password is Sunny!2026", "Sunny!2026"],
    ["a password with a name between", "My password for the bank app is hunter2x, keep it", "hunter2x"],
    ["a password in Afrikaans", "Die wagwoord is Blommetjie7", "Blommetjie7"],
    ["a password without is", "Sign in with password hunter2", "hunter2"],
    ["a password with a colon", "Password: 'abc def-1'", "'abc"],
    ["an API key", `api key: ${key("k")}`, key("k")],
    ["a key by its own look", `Use ${key("sk-live-")} for it`, key("sk-live-")],
    ["a bearer token", `Authorization: Bearer ${key("t")}`, key("t")],
    ["a key without a name", `It gave me ${key("Zq")} back`, key("Zq")],
    ["a sign-in in a link", "Open https://user:geheim1@example.test/x", "geheim1"],
    ["what a link carries", "Open https://example.test/join?token=abc123", "abc123"],
    ["a one-time PIN", "The OTP is 482 913", "482 913"],
    ["a code said first", "482913 is your verification code", "482913"],
    ["a PIN", "my pin is 4471", "4471"],
    ["a card's three digits", "CVV: 123", "123"],
    ["a card", "Card 4111 1111 1111 1111 please", "4111 1111"],
    ["a card with dashes", "4111-1111-1111-1111", "1111"],
    ["a short bank account", "Account number: 6204417 at the bank", "6204417"],
    ["a branch code", "branch code 250655", "250655"],
    ["a long bank account", "Pay it into 62044171234", "62044171234"],
    ["a South African ID number", "Her ID is 900101 5800 083", "5800"],
    ["a passport", "Passport A12345678", "A12345678"],
    ["an IBAN", "DE89 3704 0044 0532 0130 00", "3704"],
    ["a tax number", "tax number 9012345678", "9012345678"],
    ["a phone number", "Call +27 82 555 0101", "555"],
    ["an email address", "Mail thandi@example.test today", "thandi"],
  ])("%s", (_what, text, secret) => {
    const out = withoutPrivate(text);
    expect(out).not.toContain(secret);
    expect(out).toMatch(/taken out|https:\/\/example\.test\/join$/);
  });

  it("takes a private key's whole block, also one that was cut off", () => {
    const pem = ["-----BEGIN PRIVATE", "KEY-----\nMIIabc\nDEF\n-----END PRIVATE", "KEY-----"].join(" ");
    expect(withoutPrivate(`Here:\n${pem}\nThanks`)).toBe(`Here:\n${OUT.key}\nThanks`);
    expect(withoutPrivate(`Here:\n${pem.slice(0, 40)}`)).toBe(`Here:\n${OUT.key}`);
  });

  it("leaves what is needed to find a mistake", () => {
    for (const text of [
      "Done. Three customers got a friendly reminder this morning: Mokoena Builders, Dube Transport and Kgomo Foods.",
      "Together they owe R 24 450. I look again on Tuesday.",
      "The tender closes on 2026-12-31 at 11:00, and the briefing is on 05/01/2027.",
      "The project is worth R 1 234 567.89 over 24 months.",
      "Invoice INV-2026-0042 is 14 days late.",
      "The tax is R 4 500 and the VAT is 15 percent.",
      "The password didn't work, so I asked again.",
    ]) expect(withoutPrivate(text)).toBe(text);
    expect(withoutPrivate("On 2026-12-26 15:32 a call from 082 555 0101")).toBe(`On 2026-12-26 15:32 a call from ${OUT.number}`);
  });

  it("a long text without spaces doesn't hold up the server", () => {
    const at = performance.now();
    for (const text of ["x".repeat(20_000), "1 ".repeat(10_000), "password ".repeat(2_000), "a@".repeat(10_000), "code to ".repeat(2_500)]) withoutPrivate(text);
    expect(performance.now() - at).toBeLessThan(2_000);
  });

  it("running it twice changes nothing more", () => {
    const once = withoutPrivate("The password is Sunny!2026, OTP is 482913, api key: abcdef123456, card 4111 1111 1111 1111");
    expect(withoutPrivate(once)).toBe(once);
  });
});

describe("chats that are never asked about", () => {
  it.each([
    "What is Sipho's salary?", "Send the payslips", "He is off sick today", "She is pregnant", "Write a warning letter to him",
    "A customer complained about the bread", "There is a grievance", "Sy salaris is laat", "Hy is siek", "'n Klagte van 'n kliënt",
    "The final warning was in May", "He was dismissed", "Umholo wakhe", "Isikhalazo sekhasimende",
  ])("%s", (text) => expect(aboutPrivateMatters(text)).toBe(true));

  it.each([
    "Remind everyone who still owes us from November", "The invoice was paid yesterday", "Payment terms are 30 days",
    "Pay the supplier on Friday", "The switch is disabled", "Klaar, dankie", "Move the skill to the wall", "Fill in the form",
  ])("not: %s", (text) => expect(aboutPrivateMatters(text)).toBe(false));
});
