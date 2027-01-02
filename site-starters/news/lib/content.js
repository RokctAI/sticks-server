// Reads and checks everything under content/. A mistake in there stops the build, with a sentence that says what to
// mend, so a page with something missing never goes live.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(process.cwd(), "content");
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const POST_FIELDS = ["title", "date", "summary", "topic", "checked", "by", "sponsor", "picture", "picture_alt", "picture_from", "correction", "corrected_on"];
const PAPER = [251, 250, 247];

function readJson(name) {
  const text = fs.readFileSync(path.join(ROOT, name), "utf8");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`content/${name} is not valid JSON: ${e.message}`);
  }
}

/** "---", lines of "name: value", "---", then the text. */
export function splitFile(text, name) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
  if (!m) throw new Error(`${name} must start with a block of "name: value" lines between two lines of ---`);
  const fields = {};
  for (const line of m[1].split("\n")) {
    if (!line.trim()) continue;
    const at = line.indexOf(":");
    if (at < 1) throw new Error(`${name}: this line has no "name: value" in it: ${line}`);
    fields[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return { fields, text: m[2].trim() };
}

const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? "") && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);

function files(folder) {
  const at = path.join(ROOT, folder);
  return fs.existsSync(at) ? fs.readdirSync(at).filter((f) => f.endsWith(".md")).sort() : [];
}

function contrast(hex) {
  const light = (rgb) => {
    const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return (light(PAPER) + 0.05) / (light(rgb) + 0.05);
}

export function site() {
  const s = readJson("site.json");
  const wrong = [];
  if (!s.name) wrong.push("name is empty");
  if (!s.tagline) wrong.push("tagline is empty");
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(s.language ?? "")) wrong.push("language must be a short code, such as en");
  if (s.address && !/^https:\/\/[^/\s]+$/.test(s.address)) wrong.push("address must look like https://www.example.com, with nothing after it");
  if (!/^#[0-9a-fA-F]{6}$/.test(s.color ?? "")) wrong.push("color must look like #9a3412");
  else if (contrast(s.color) < 4.5) wrong.push("color is too light to read on the page, so take a darker one");
  if (!s.topics || !Object.keys(s.topics).length) wrong.push("topics needs at least one topic");
  for (const t of Object.keys(s.topics ?? {})) if (!SLUG.test(t)) wrong.push(`the topic ${t} may hold only small letters, numbers and single hyphens`);
  if (s.advert && !(s.advert.text && s.advert.by && /^https:\/\//.test(s.advert.link ?? ""))) wrong.push("advert needs text, by and a link that starts with https://");
  if (wrong.length) throw new Error(`content/site.json: ${wrong.join("; ")}`);
  return s;
}

export const words = () => readJson("words.json");

/** Every story, the newest first. */
export function posts() {
  const { topics } = site();
  return files("posts")
    .map((file) => {
      const name = `content/posts/${file}`;
      const slug = file.slice(0, -3);
      const { fields: f, text } = splitFile(fs.readFileSync(path.join(ROOT, "posts", file), "utf8"), name);
      const wrong = [];
      if (!SLUG.test(slug)) wrong.push("the file's name may hold only small letters, numbers and single hyphens");
      for (const k of Object.keys(f)) if (!POST_FIELDS.includes(k)) wrong.push(`there is no field called ${k}`);
      for (const k of ["title", "summary"]) if (!f[k]) wrong.push(`${k} is missing`);
      if ((f.summary ?? "").length > 220) wrong.push("summary is longer than 220 characters");
      if (!isDay(f.date)) wrong.push("date must be a day such as 2027-01-31");
      if (!topics[f.topic]) wrong.push(`topic must be one of: ${Object.keys(topics).join(", ")}`);
      if (!isDay(f.checked)) wrong.push("checked is missing: the fact checker writes the day on which the story passed");
      if (f.picture) {
        if (!f.picture.startsWith("/") || !fs.existsSync(path.join(process.cwd(), "public", f.picture))) wrong.push(`the picture ${f.picture} does not stand under public`);
        if (!f.picture_alt) wrong.push("picture_alt is missing: say what the picture shows");
        if (!f.picture_from) wrong.push("picture_from is missing: say whose picture it is");
      }
      if (Boolean(f.correction) !== isDay(f.corrected_on)) wrong.push("a correction needs both correction and corrected_on, the day");
      if (!text) wrong.push("the story has no text");
      if (wrong.length) throw new Error(`${name}: ${wrong.join("; ")}`);
      return { ...f, slug, text };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
}

/** About, Corrections and the like: one page for each file. */
export function pages() {
  return files("pages").map((file) => {
    const name = `content/pages/${file}`;
    const slug = file.slice(0, -3);
    const { fields, text } = splitFile(fs.readFileSync(path.join(ROOT, "pages", file), "utf8"), name);
    if (!SLUG.test(slug) || ["posts", "topics"].includes(slug)) throw new Error(`${name}: a page can't have this name`);
    if (!fields.title || !text) throw new Error(`${name}: title or text is missing`);
    return { slug, title: fields.title, text };
  });
}

export function address() {
  const own = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  return site().address || (own ? `https://${own}` : "http://localhost:3000");
}

/** A site with stories on it must say how a reader reaches it: the Corrections and Privacy pages promise that. */
export function reachable() {
  const { before_at: a, after_at: b } = site().email ?? {};
  if (posts().length && !(a && b)) throw new Error("content/site.json: email is empty. Readers need a way to report a mistake, so fill in before_at and after_at");
}

export const day = (date, language) => new Intl.DateTimeFormat(language, { dateStyle: "long", timeZone: "UTC" }).format(new Date(date));
