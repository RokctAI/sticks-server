import { describe, expect, it } from "vitest";
import { FormPdf, printable, textWidth, wrap } from "./form-pdf.js";

const latin1 = (b: Uint8Array) => Buffer.from(b).toString("latin1");

describe("the form writer", () => {
  it("says which letters it can print", () => {
    expect(printable("Café Müller (Pty) Ltd – “één”")).toBe(true);
    expect(printable("Tshilidzi Ṱhavhani")).toBe(false);
  });

  it("wraps on words, and cuts a word that is wider than the line", () => {
    const lines = wrap("one two three four five six seven", 60, 9);
    expect(lines.join(" ")).toBe("one two three four five six seven");
    for (const l of lines) expect(textWidth(l, 9) <= 60).toBe(true);
    const cut = wrap("x".repeat(80), 60, 9);
    expect(cut.join("")).toBe("x".repeat(80));
    for (const l of cut) expect(textWidth(l, 9) <= 60).toBe(true);
  });

  it("writes a PDF whose table of contents points at its objects", () => {
    const doc = new FormPdf();
    doc.para(["Brackets ( ) and a \\ stay text"], 0);
    doc.newPage();
    doc.table([100, 100], [["a", "b"]]);
    const file = latin1(doc.bytes("A – title"));
    expect(file.startsWith("%PDF-1.4")).toBe(true);
    expect(file).toContain("(\\() Tj");
    expect(file).toContain("/Count 2");
    const xref = Number(/startxref\n(\d+)/.exec(file)![1]);
    expect(file.slice(xref, xref + 4)).toBe("xref");
    const offsets = [...file.slice(xref).matchAll(/^(\d{10}) 00000 n/gm)].map((m) => Number(m[1]));
    offsets.forEach((at, i) => expect(file.slice(at, at + 8).startsWith(`${i + 1} 0 obj`)).toBe(true));
  });

  it("a long text goes on to a new page instead of off the paper", () => {
    const doc = new FormPdf();
    for (let i = 0; i < 90; i++) doc.para([`Line ${i}`]);
    expect(latin1(doc.bytes("t"))).toMatch(/\/Count [2-9]/);
  });
});
