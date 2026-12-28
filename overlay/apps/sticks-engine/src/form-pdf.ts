// A small PDF writer for printed forms (bbbee.ts). Plain code writes the page, so a legal form's wording can't change on
// the way through a model, and a form costs no model turn. A4, the PDF standard fonts Helvetica and Helvetica Bold.
// Those fonts hold Western European letters only: printable() says whether a text can be printed, and a form leaves a
// field open for a pen when it can't (for example the Tshivenda letters with a mark under them).

const PAGE_W = 595.28;
const PAGE_H = 841.89;
export const MARGIN = 62;
export const WIDTH = PAGE_W - 2 * MARGIN;

// Widths of the characters 32 to 126, in thousandths of the font size (Adobe's published metrics for the two fonts).
const REGULAR = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
/** WinAnsi codes 128 to 159; the codes from 160 on are the same as Unicode's. */
const WIN: Record<string, number> = {
  "€": 128, "‚": 130, "ƒ": 131, "„": 132, "…": 133, "†": 134, "‡": 135, "ˆ": 136, "‰": 137, "Š": 138, "‹": 139, "Œ": 140, "Ž": 142,
  "‘": 145, "’": 146, "“": 147, "”": 148, "•": 149, "–": 150, "—": 151, "˜": 152, "™": 153, "š": 154, "›": 155, "œ": 156, "ž": 158, "Ÿ": 159,
};
const WIN_WIDTH: Record<number, number> = { 145: 222, 146: 222, 147: 333, 148: 333, 149: 350, 150: 556, 151: 1000 };

function code(ch: string): number | undefined {
  const n = ch.codePointAt(0)!;
  if (n >= 32 && n <= 126) return n;
  if (n >= 160 && n <= 255) return n;
  return WIN[ch];
}

/** Whether every character of a text can be printed with these fonts. */
export const printable = (text: string): boolean => [...text].every((ch) => code(ch) !== undefined);

/** Width of a text in points. */
export function textWidth(text: string, size: number, bold = false): number {
  let w = 0;
  for (const ch of text) {
    const c = code(ch);
    if (c === undefined) throw new Error(`"${ch}" can't be printed`);
    // Accented capitals and small letters are as wide as their plain letter; 667 and 556 are the usual ones.
    w += c <= 126 ? (bold ? BOLD : REGULAR)[c - 32]! : (WIN_WIDTH[c] ?? (c >= 192 && c <= 222 ? 722 : bold ? 611 : 556));
  }
  return (w * size) / 1000;
}

/** Breaks a text into lines no wider than `width`; a word that is too long by itself is cut. */
export function wrap(text: string, width: number, size: number, bold = false): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (let word of para.split(/ +/)) {
      while (textWidth(word, size, bold) > width) {
        let n = word.length - 1;
        while (n > 1 && textWidth(word.slice(0, n), size, bold) > width) n--;
        if (line) out.push(line);
        line = "";
        out.push(word.slice(0, n));
        word = word.slice(n);
      }
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, bold) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

const literal = (text: string): string => {
  let out = "";
  for (const ch of text) {
    const c = code(ch)!;
    out += c === 40 || c === 41 || c === 92 ? `\\${ch}` : c > 126 ? `\\${c.toString(8).padStart(3, "0")}` : ch;
  }
  return `(${out})`;
};
/** Width and height of a JPEG in pixels, from its own header, and how many colours a pixel has. */
export function jpegSize(data: Uint8Array): { width: number; height: number; colours: number } | undefined {
  if (data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  for (let i = 2; i + 9 < data.length; ) {
    if (data[i] !== 0xff) return undefined;
    const mark = data[i + 1]!;
    if (mark === 0xff) {
      i += 1;
      continue;
    }
    if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return { height: (data[i + 5]! << 8) | data[i + 6]!, width: (data[i + 7]! << 8) | data[i + 8]!, colours: data[i + 9]! };
    i += 2 + ((data[i + 2]! << 8) | data[i + 3]!);
  }
  return undefined;
}

const n2 = (n: number) => String(Math.round(n * 100) / 100);

export type TextStyle = { size?: number; bold?: boolean; underline?: boolean };
/** A piece of a sentence with its own style; a paragraph is a list of them. */
export type Piece = string | ({ text: string } & Pick<TextStyle, "bold" | "underline">);

type Page = { ops: string[]; width: number; height: number; picture?: Uint8Array };

export class FormPdf {
  private readonly pages: Page[] = [{ ops: [], width: PAGE_W, height: PAGE_H }];
  /** Where the next line goes, counted down from the top of the page. */
  y = 70;
  readonly size = 9;

  private get sheet(): Page {
    return this.pages[this.pages.length - 1]!;
  }
  private get page(): string[] {
    return this.sheet.ops;
  }
  get pageCount(): number {
    return this.pages.length;
  }
  newPage(): void {
    this.pages.push({ ops: [], width: PAGE_W, height: PAGE_H });
    this.y = 70;
  }
  /** A page that is a picture of a page (a JPEG), as large as that page was: what is written next stands on top of it. */
  picturePage(picture: Uint8Array, width: number, height: number): void {
    if (!jpegSize(picture)) throw new Error("only a JPEG can be a page");
    this.pages.push({ ops: [`q ${n2(width)} 0 0 ${n2(height)} 0 0 cm /P Do Q`], width, height, picture });
    this.y = 70;
  }
  /** Starts a new page when `height` no longer fits on this one. */
  need(height: number): void {
    if (this.y + height > PAGE_H - 60) this.newPage();
  }
  /** One line of text at a place on the page; y is its top. */
  at(x: number, y: number, text: string, style: TextStyle = {}): void {
    const size = style.size ?? this.size;
    const base = this.sheet.height - y - size;
    this.page.push(`BT /${style.bold ? "F2" : "F1"} ${n2(size)} Tf ${n2(x)} ${n2(base)} Td ${literal(text)} Tj ET`);
    if (style.underline) this.line(x, y + size + 1.5, x + textWidth(text, size, style.bold), y + size + 1.5);
  }
  line(x1: number, y1: number, x2: number, y2: number, thick = 0.6): void {
    this.page.push(`${n2(thick)} w ${n2(x1)} ${n2(this.sheet.height - y1)} m ${n2(x2)} ${n2(this.sheet.height - y2)} l S`);
  }
  box(x: number, y: number, w: number, h: number): void {
    this.page.push(`0.6 w ${n2(x)} ${n2(this.sheet.height - y - h)} ${n2(w)} ${n2(h)} re S`);
  }
  centred(text: string, style: TextStyle = {}): void {
    const size = style.size ?? this.size;
    this.at((PAGE_W - textWidth(text, size, style.bold)) / 2, this.y, text, style);
    this.y += size * 1.35;
  }
  /** A paragraph at `indent`, with an optional mark (a number or a bullet) hanging in front of it. */
  para(pieces: Piece[], indent = 0, mark = "", gap = 5): void {
    type Word = { text: string; bold?: boolean; underline?: boolean };
    const words: Word[] = [];
    for (const p of pieces) {
      const { text, bold, underline } = typeof p === "string" ? { text: p, bold: false, underline: false } : p;
      for (const part of text.split(/(?<= )/)) if (part) words.push({ text: part, bold, underline });
    }
    const left = MARGIN + indent;
    const right = MARGIN + WIDTH;
    const lineHeight = this.size * 1.28;
    let line: Word[] = [];
    let used = 0;
    const lines: Word[][] = [];
    for (const w of words) {
      const width = textWidth(w.text.trimEnd(), this.size, w.bold);
      if (line.length && left + used + width > right) {
        lines.push(line);
        line = [];
        used = 0;
      }
      line.push(w);
      used += textWidth(w.text, this.size, w.bold);
    }
    if (line.length) lines.push(line);
    this.need(Math.min(lines.length, 3) * lineHeight);
    lines.forEach((ws, i) => {
      this.need(lineHeight);
      if (i === 0 && mark) this.at(left - 16, this.y, mark);
      let x = left;
      for (const w of ws) {
        this.at(x, this.y, w.text.trimEnd(), { bold: w.bold, underline: w.underline });
        x += textWidth(w.text, this.size, w.bold);
      }
      this.y += lineHeight;
    });
    this.y += gap;
  }
  /** A bordered table; each row is as high as its longest cell. `bold` names the columns in bold. */
  table(widths: number[], rows: string[][], opts: { bold?: number[]; minHeights?: number[]; x?: number; centre?: number[] } = {}): void {
    const x0 = opts.x ?? MARGIN;
    const lineHeight = this.size * 1.25;
    rows.forEach((row, r) => {
      const cells = row.map((text, c) => wrap(text, widths[c]! - 9, this.size, opts.bold?.includes(c)));
      const h = Math.max(opts.minHeights?.[r] ?? 0, Math.max(...cells.map((c) => c.length)) * lineHeight + 4);
      this.need(h);
      let x = x0;
      cells.forEach((lines, c) => {
        this.box(x, this.y, widths[c]!, h);
        lines.forEach((l, i) => {
          const inset = opts.centre?.includes(c) ? (widths[c]! - textWidth(l, this.size, opts.bold?.includes(c))) / 2 : 4.5;
          if (l) this.at(x + inset, this.y + 2 + i * lineHeight, l, { bold: opts.bold?.includes(c) });
        });
        x += widths[c]!;
      });
      this.y += h;
    });
  }

  /** The finished file. `title` is what a PDF reader shows on top. */
  bytes(title: string): Uint8Array {
    // Each object as its text, with the bytes of a picture behind it.
    const objects: { text: string; data?: Uint8Array }[] = [];
    const kids = this.pages.map((_, i) => `${6 + i * 2} 0 R`).join(" ");
    objects.push({ text: `<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /DisplayDocTitle true >> >>` });
    objects.push({ text: `<< /Type /Pages /Kids [${kids}] /Count ${this.pages.length} >>` });
    objects.push({ text: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>` });
    objects.push({ text: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>` });
    objects.push({ text: `<< /Title ${literal([...title.replace(/[–—]/g, "-")].filter((c) => (code(c) ?? 999) <= 126).join(""))} >>` });
    const pictures = this.pages.flatMap((p) => (p.picture ? [p.picture] : []));
    let shown = 0;
    this.pages.forEach((page, i) => {
      const body = page.ops.join("\n");
      const picture = page.picture ? ` /XObject << /P ${6 + this.pages.length * 2 + shown++} 0 R >>` : "";
      objects.push({ text: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${picture} >> /Contents ${7 + i * 2} 0 R >>` });
      objects.push({ text: `<< /Length ${body.length} >>\nstream\n${body}\nendstream` });
    });
    for (const data of pictures) {
      const { width, height, colours } = jpegSize(data)!;
      const space = colours === 1 ? "/DeviceGray" : "/DeviceRGB";
      objects.push({ text: `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode /Length ${data.length} >>\nstream\n`, data });
    }
    const out: Buffer[] = [];
    let length = 0;
    const add = (part: string | Uint8Array) => {
      const bytes = typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part);
      out.push(bytes);
      length += bytes.length;
    };
    add("%PDF-1.4\n");
    const offsets = objects.map((o, i) => {
      const at = length;
      add(`${i + 1} 0 obj\n${o.text}`);
      if (o.data) {
        add(o.data);
        add("\nendstream");
      }
      add("\nendobj\n");
      return at;
    });
    const xref = length;
    add(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
    add(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Uint8Array(Buffer.concat(out));
  }
}
