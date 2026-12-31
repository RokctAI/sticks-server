// Reads a file that came attached to an email (open-file.ts): the words of a PDF, a Word or an Excel file, or its pages
// as pictures when it is a scan. The file is a stranger's, so this runs in the sandbox only (helper.ts, op openFile): in
// a scratch folder, under a uid of its own, with no network and with caps on time and memory. It uses what the engine
// image has: python3, openpyxl and poppler-utils. Nothing in the file is run: no macro, no formula, no link.
//
// It reads ask.json {page?} and `file` from its folder, and writes answer.json there, with page-N.jpg or picture-N.* next to it:
//   {"kind": "PDF"|"Word"|"Excel"|"text", "text": "...", "pages"?, "pictures"?: [names], "picture_pages"?: [n],
//    "scanned_pages"?: [n], "cut"?: true, "left_out"?: "..."}   or   {"problem": "password"|"damaged"|"kind"|"too_big"|"page"}
// A tender's own files (src/tender-files.ts) ask for three things more, which a file from an email never gets:
//   archive (with entry?: n): what stands in a zip, or the file with that number in it. Without it a zip is not opened.
//   first: n: the words of a long PDF from that page on; "next_page" says where the answer stopped.
//   sheets: [n, n, n]: pages to write on: each with its size, its words and ruled lines with their places in points, and its picture.
// Plain Python kept in a string, like fileop-child.ts, so that it ships in the helper's own bundle. tests/test_open_file.py
// runs it with real files.
export const OPEN_FILE_SCRIPT = String.raw`
import datetime, html, io, json, os, re, subprocess, sys, zipfile
from xml.etree import ElementTree as ET

MOST_TEXT = 400000            # characters of one file; a Stick reads them in pieces
MOST_UNPACKED = 300 * 1024 * 1024
MOST_PAGES = 500
PAGES_AT_ONCE = 3             # pages shown as pictures in one answer
EDGE = 1568                   # the longest side a model gets
MOST_PICTURE = 900 * 1024     # the helper hands out files up to 1 MB
MOST_ENTRY = 60 * 1024 * 1024 # one file in a tender's zip


class Problem(Exception):
    pass


def tidy(text):
    text = re.sub(r"\r\n?", "\n", text)
    text = "".join(c for c in text if c in "\n\t" or ord(c) >= 32 and not 127 <= ord(c) <= 159)
    text = re.sub(r"[^\S\n]{3,}", "   ", text)
    text = re.sub(r"[^\S\n]+\n", "\n", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip("\n")


class Text:
    """Lines up to the cap; add() says whether there is room for more."""

    def __init__(self):
        self.lines, self.size, self.cut = [], 0, False

    def add(self, line):
        if self.size + len(line) > MOST_TEXT:
            self.lines.append(line[:max(0, MOST_TEXT - self.size)])
            self.cut = True
            return False
        self.lines.append(line)
        self.size += len(line) + 1
        return True

    def answer(self, kind, **more):
        out = {"kind": kind, "text": tidy("\n".join(self.lines)), **more}
        if self.cut:
            out["cut"] = True
        return out


# -- PDF ---------------------------------------------------------------------------------------------------

def tool(*argv, timeout=25):
    try:
        return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Problem("too_big")


def page_picture(n):
    for quality in (80, 60, 40):
        got = tool("pdftoppm", "-jpeg", "-jpegopt", "quality=%d" % quality, "-scale-to", str(EDGE), "-f", str(n), "-l", str(n), "-singlefile", "file", "page-%d" % n)
        name = "page-%d.jpg" % n
        if got.returncode or not os.path.exists(name):
            return None
        if os.path.getsize(name) <= MOST_PICTURE:
            return name
    return None


def pictures_of(pages):
    made = [(n, page_picture(n)) for n in pages]
    if not any(name for _, name in made):
        raise Problem("damaged")
    return {"pictures": [name for _, name in made if name], "picture_pages": [n for n, name in made if name]}


def pdf(ask):
    info = tool("pdfinfo", "file")
    said = info.stderr.decode("utf-8", "replace")
    if "Incorrect password" in said:
        raise Problem("password")
    pages = re.search(r"^Pages:\s+(\d+)", info.stdout.decode("utf-8", "replace"), re.M)
    if info.returncode or not pages or not int(pages.group(1)):
        raise Problem("damaged")
    pages = int(pages.group(1))
    if ask.get("page"):
        if not 1 <= ask["page"] <= pages:
            raise Problem("page")
        return {"kind": "PDF", "text": "", "pages": pages, **pictures_of([ask["page"]])}
    if ask.get("sheets"):
        return sheets(ask["sheets"], pages)
    first = ask.get("first") or 1
    if first > pages:
        raise Problem("page")
    got = tool("pdftotext", "-layout", "-enc", "UTF-8", "-f", str(first), "-l", str(MOST_PAGES), "file", "words.txt")
    if got.returncode and not os.path.exists("words.txt"):
        raise Problem("damaged")
    with open("words.txt", encoding="utf-8", errors="replace") as f:
        parts = f.read(MOST_TEXT * 8).split("\f")[:pages - first + 1]
    scanned = [i for i, part in enumerate(parts, first) if len(re.sub(r"\s", "", part)) < 15]
    if len(scanned) == len(parts):
        shown_first = scanned[:PAGES_AT_ONCE] or [1]
        return {"kind": "PDF", "text": "", "pages": pages, "scanned_pages": list(range(first, min(pages, first + 49) + 1)), **pictures_of(shown_first)}
    out, next_page = Text(), None
    for i, part in enumerate(parts, first):
        words = "(this page is a picture)" if i in scanned else tidy(part)
        if not out.add(("[page %d]\n" % i if pages > 1 else "") + words):
            next_page = i if i > first else None
            break
    more = {"scanned_pages": scanned[:50]} if scanned else {}
    if next_page:
        more["next_page"] = next_page
    if pages > MOST_PAGES:
        out.cut = True
    return out.answer("PDF", pages=pages, **more)


def ruled(n):
    """The straight lines drawn on a page, in points: across as [y, x1, x2] and down as [x, y1, y2]. They tell the empty box
    beside a label from the next one. Read from the page's picture, so it doesn't matter how the lines were made."""
    tool("pdftoppm", "-gray", "-r", "96", "-f", str(n), "-l", str(n), "-singlefile", "file", "lines-%d" % n)
    name = "lines-%d.pgm" % n
    with open(name, "rb") as f:
        head = re.match(rb"P5\s+(\d+)\s+(\d+)\s+255\s", f.read(64))
        wide, high = int(head.group(1)), int(head.group(2))
        f.seek(head.end())
        dark = f.read(wide * high).translate(bytes(1 if v < 190 else 0 for v in range(256)))
    os.remove(name)

    def runs(strips, least):
        """Neighbouring strips with the same dark run are one line; a filled block gives its two edges."""
        done, going = [], []
        for at, strip in enumerate(strips):
            still = []
            for m in re.finditer(b"\x01{%d,}" % least, strip):
                a, b = m.span()
                for g in going:
                    if abs(g[2] - a) < 8 and abs(g[3] - b) < 8 and g[1] == at - 1:
                        g[1], g[2], g[3] = at, min(g[2], a), max(g[3], b)
                        still.append(g)
                        break
                else:
                    still.append([at, at, a, b])
            done += [g for g in going if g[1] != at]
            going = still
        out = []
        for start, end, a, b in done + going:
            for at in ([(start + end + 1) / 2] if end - start < 5 else [start, end + 1]):
                out.append([round(v * 0.75, 1) for v in (at, a, b)])
        return sorted(out)[:600]

    across = runs((dark[y * wide:(y + 1) * wide] for y in range(high)), 24)
    down = runs((dark[x::wide] for x in range(wide)), 15)
    return across, down


def sheets(asked, pages):
    out, names = [], []
    for n in asked[:PAGES_AT_ONCE]:
        if not 1 <= n <= pages:
            raise Problem("page")
        tool("pdftotext", "-bbox", "-enc", "UTF-8", "-f", str(n), "-l", str(n), "file", "boxes.html")
        with open("boxes.html", encoding="utf-8", errors="replace") as f:
            page = f.read(4000000)
        size = re.search(r'<page width="([\d.]+)" height="([\d.]+)"', page)
        if not size:
            raise Problem("damaged")
        found = re.findall(r'<word xMin="([-\d.]+)" yMin="([-\d.]+)" xMax="([-\d.]+)" yMax="([-\d.]+)">(.*?)</word>', page, re.S)[:3000]
        name = None
        for dots, quality in ((150, 72), (150, 50), (110, 50)):
            tool("pdftoppm", "-jpeg", "-gray", "-jpegopt", "quality=%d" % quality, "-r", str(dots), "-f", str(n), "-l", str(n), "-singlefile", "file", "page-%d" % n)
            if os.path.exists("page-%d.jpg" % n) and os.path.getsize("page-%d.jpg" % n) <= MOST_PICTURE:
                name = "page-%d.jpg" % n
                break
        if not name:
            continue
        across, down = ruled(n)
        names.append(name)
        out.append({"page": n, "width": float(size.group(1)), "height": float(size.group(2)), "across": across, "down": down,
                    "words": [[round(float(a), 1), round(float(b), 1), round(float(c), 1), round(float(d), 1), html.unescape(w)[:200]] for a, b, c, d, w in found]})
    return {"kind": "PDF", "text": "", "pages": pages, "sheets": out, "pictures": names, "picture_pages": [s["page"] for s in out]}


# -- Word and Excel: a zip of XML ----------------------------------------------------------------------------

def opened_zip():
    try:
        z = zipfile.ZipFile("file")
        if sum(i.file_size for i in z.infolist()) > MOST_UNPACKED:
            raise Problem("too_big")
        return z
    except (zipfile.BadZipFile, OSError, ValueError):
        raise Problem("damaged")


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
FALLBACK = "{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback"
# What nobody sees in the document: deleted words, field codes, and the second copy of a text box.
UNSEEN = {W + "del", W + "moveFrom", W + "instrText", W + "delText", FALLBACK}


def hidden(run):
    mark = run.find("%srPr/%svanish" % (W, W))
    return mark is not None and mark.get(W + "val", "1") not in ("0", "false", "off")


def words(el):
    """The text of one paragraph or cell, text boxes too."""
    if el.tag in UNSEEN or el.tag == W + "r" and hidden(el):
        return ""
    if el.tag == W + "t":
        return el.text or ""
    if el.tag == W + "tab":
        return "\t"
    if el.tag in (W + "br", W + "cr"):
        return "\n"
    if el.tag == W + "tbl":
        return "\n" + "\n".join(rows(el)) + "\n"
    inner = "".join(words(c) for c in el)
    return inner + "\n" if el.tag == W + "p" else inner


def own(el, tag):
    """The rows of a table or the cells of a row, not those of a table inside a cell."""
    for c in el:
        if c.tag == tag:
            yield c
        elif c.tag in (W + "sdt", W + "sdtContent", W + "ins"):
            yield from own(c, tag)


def rows(table):
    for row in own(table, W + "tr"):
        if row.find("%strPr/%sdel" % (W, W)) is not None:
            continue
        cells = [re.sub(r"\s*\n\s*", " / ", "".join(words(c) for c in cell).strip()) for cell in own(row, W + "tc")]
        if any(cells):
            yield " | ".join(cells)


def word(z, ask):
    out = Text()
    names = z.namelist()
    letterhead = sorted(n for n in names if re.fullmatch(r"word/header\d*\.xml", n))
    footers = sorted(n for n in names if re.fullmatch(r"word/(footer\d*|footnotes)\.xml", n))
    seen = set()
    for name in letterhead + ["word/document.xml"] + footers:
        if name not in names:
            continue
        root = ET.fromstring(z.read(name))
        body = root.find(W + "body")
        text = tidy("".join(words(c) for c in (body if body is not None else root)))
        # The same header stands in a file once for the first page and once for the others.
        if text.strip() and text not in seen:
            seen.add(text)
            if not out.add(text):
                break
    answer = out.answer("Word")
    # A quote that is only pasted in as a picture.
    media = [n for n in names if re.fullmatch(r"word/media/[^/]+\.(png|jpe?g|gif|webp)", n, re.I) and z.getinfo(n).file_size <= MOST_PICTURE]
    if media and len(re.sub(r"\s", "", answer["text"])) < 200:
        answer["pictures"] = []
        for i, name in enumerate(sorted(media, key=lambda n: -z.getinfo(n).file_size)[:PAGES_AT_ONCE]):
            kept = "picture-%d%s" % (i + 1, os.path.splitext(name)[1].lower())
            with open(kept, "wb") as f:
                f.write(z.read(name))
            answer["pictures"].append(kept)
    return answer


def currency(number_format):
    """The money sign the sheet shows, so that a price in dollars isn't taken for rand."""
    sign = re.search(r'\[\$([^\-\]]+)|"\s*(R|ZAR|USD|EUR|GBP)\s*"|([$€£])|^\\?(R)(?=[\s#0\\])', number_format or "")
    return next((g.strip() for g in sign.groups() if g), "") + " " if sign else ""


def shown(value, number_format):
    if isinstance(value, bool):
        return "yes" if value else "no"
    if isinstance(value, datetime.datetime):
        return value.strftime("%Y-%m-%d" if value.time() == datetime.time(0) else "%Y-%m-%d %H:%M")
    if isinstance(value, float):
        # Without the noise of a sum like 0.1 + 0.2.
        if currency(number_format):
            return currency(number_format) + "%.2f" % value
        percent = "%" in re.sub(r'"[^"]*"', "", number_format or "")
        return ("%.10g%%" % (value * 100)) if percent else "%.15g" % round(value, 8) if abs(value) < 1e9 else "%.15g" % value
    if isinstance(value, int):
        return "%d%%" % (value * 100) if "%" in (number_format or "") else currency(number_format) + str(value)
    return re.sub(r"\s*\n\s*", " / ", str(value).strip())


S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def out_of_sight(z, path):
    """The rows and columns the sender hid: they are not on the sheet a person sees."""
    hidden_rows, hidden_columns = set(), set()
    with z.open(path) as f:
        for _, el in ET.iterparse(f):
            if el.tag == S + "col" and el.get("hidden") in ("1", "true"):
                hidden_columns.update(range(int(el.get("min")), min(int(el.get("max")), 16384) + 1))
            elif el.tag == S + "row":
                if el.get("hidden") in ("1", "true") and el.get("r"):
                    hidden_rows.add(int(el.get("r")))
                el.clear()
    return hidden_rows, hidden_columns


def excel(z, ask):
    import openpyxl
    values = openpyxl.load_workbook(open("file", "rb"), read_only=True, data_only=True)
    formulas = openpyxl.load_workbook(open("file", "rb"), read_only=True, data_only=False)
    out, unseen, some = Text(), 0, False
    for sheet in values.worksheets:
        if sheet.sheet_state != "visible":
            unseen += 1
            continue
        hidden_rows, hidden_columns = out_of_sight(z, sheet._worksheet_path)
        some = some or bool(hidden_rows or hidden_columns)
        asked = formulas[sheet.title]
        sheet.reset_dimensions()
        asked.reset_dimensions()
        if not out.add("[sheet %s]" % shown(sheet.title, "")):
            break
        # Read this way every sheet starts at A1 and leaves no row out, so a cell's place is its number.
        for number, (row, plan) in enumerate(zip(sheet.iter_rows(), asked.iter_rows()), 1):
            if number in hidden_rows:
                continue
            cells = []
            for column, (cell, formula) in enumerate(zip(row, plan), 1):
                if column in hidden_columns:
                    continue
                value = cell.value
                if value is None and isinstance(formula.value, str) and formula.value.startswith("="):
                    # Saved by a program that did not work the sum out: say so and never leave a total out unseen.
                    cells.append("(not worked out: %s)" % formula.value[:200])
                else:
                    cells.append("" if value is None else shown(value, getattr(cell, "number_format", "")))
            if not any(cells):
                continue
            while cells and not cells[-1]:
                cells.pop()
            if not out.add(" | ".join(cells)):
                break
        if out.cut:
            break
    more = {}
    if unseen or some:
        parts = ["%d hidden sheet%s" % (unseen, "" if unseen == 1 else "s")] if unseen else []
        parts += ["hidden rows or columns"] if some else []
        more["left_out"] = " and ".join(parts)
    return out.answer("Excel", **more)


# -- which it is: by what the file holds, never by its name ----------------------------------------------------------

def plain(data):
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        text = data.decode("utf-16", "replace")
    else:
        if b"\0" in data:
            raise Problem("kind")
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = data.decode("cp1252", "replace")
    odd = sum(1 for c in text[:4000] if ord(c) < 32 and c not in "\t\r\n\f")
    if odd > 5 or re.match(r"\s*(<!doctype|<html|<svg|<\?xml|<script|\{\\rtf|%!PS)", text, re.I):
        raise Problem("kind")
    out = Text()
    out.add(text)
    return out.answer("text")


def archive(z, ask):
    """What stands in a zip, or the file with one number in it. A zip in a zip stays closed."""
    inside = [i for i in z.infolist() if not i.is_dir() and not re.search(r"(^|/)(__MACOSX/|\.|Thumbs\.db$)", i.filename)]
    if not ask.get("entry"):
        return {"kind": "zip", "entries": [{"name": i.filename[-200:], "size": i.file_size} for i in inside[:100]]}
    if ask["entry"] > len(inside):
        raise Problem("page")
    one = inside[ask["entry"] - 1]
    if one.file_size > MOST_ENTRY:
        raise Problem("too_big")
    with z.open(one) as f:
        data = f.read(MOST_ENTRY + 1)
    if len(data) > MOST_ENTRY:
        raise Problem("too_big")
    with open("file", "wb") as f:
        f.write(data)
    return read({**ask, "archive": False, "entry": None})


def read(ask):
    with open("file", "rb") as f:
        head = f.read(1024)
    # A small zip holds the first file's own head near its start.
    if b"%PDF-" in head and head[:4] != b"PK\x03\x04":
        return pdf(ask)
    if head[:4] == b"PK\x03\x04":
        z = opened_zip()
        names = z.namelist()
        if "word/document.xml" in names:
            return word(z, ask)
        if any(re.fullmatch(r"xl/workbook\d*\.xml", n) for n in names):
            return excel(z, ask)
        if ask.get("archive"):
            return archive(z, ask)
        raise Problem("kind")
    if head[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        # The old Office box. Word and Excel put a file with a password in one too.
        with open("file", "rb") as f:
            raise Problem("password" if "EncryptedPackage".encode("utf-16-le") in f.read() else "old")
    with open("file", "rb") as f:
        return plain(f.read(MOST_TEXT * 4))


def main():
    with open("ask.json", encoding="utf-8") as f:
        ask = json.load(f)
    try:
        answer = read(ask)
    except Problem as p:
        answer = {"problem": str(p)}
    except MemoryError:
        answer = {"problem": "too_big"}
    except RuntimeError as e:  # zipfile: an entry with a password; or a document nested too deep
        answer = {"problem": "password" if "password" in str(e) else "damaged"}
    except (ImportError, FileNotFoundError):  # a tool this computer lacks: a fault of ours, not of the file
        raise
    except Exception:
        answer = {"problem": "damaged"}
    with open("answer.json", "w", encoding="utf-8") as f:
        json.dump(answer, f)


main()
`;
