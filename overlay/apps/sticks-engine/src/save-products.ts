// A Stick adds products to the business's books, or gives one a new price or name (agent queue item 1278). Ray wanted Helios'
// water in there, so that its cashier can write down what is sold (2027-01-02), and no Stick could make a product: the chief
// of staff and a cashier only look at stock, and a price was out of every Stick's reach.
//   - save_products names them. The person says yes on a card each time, in every approval mode and never as a rule (patch
//     0161). The card names each product, what it is called and costs now, what it would cost, and whose it is (ask-words.ts).
//   - Pulsar looks at it before the card (pay erp, api.erp.products.save_for). What it wouldn't take is said to the Stick and
//     becomes no card: a product without a price, one that is there already, a name that fits two (productsGuard).
//   - Both need the person who asked, and that person may change products themselves. The Stick's own rights stay as they are.
//   - This is the only way. A new product, a price or a name through the general tools for records is turned back, whatever
//     the owner opened for the Stick and whatever rule stands for those tools (productByRecord).
import type { GatewayCall } from "./plugin-tools.js";
import { problemOf } from "./pulsar-answer.js";
import { productByRecord, SAVE_PRODUCTS_TOOL } from "./pulsar-plugin-docs.js";

export { SAVE_PRODUCTS_TOOL };
export const SAVE_PRODUCTS_PLUGIN = "save-products";
export const SAVE_PRODUCTS_PATH = "/internal/save-products";
export const SAVE_PRODUCTS_CMD = "api.erp.products.save_for";
/** Pulsar takes no more in one go (AT_ONCE), and a person reads no more on one card. */
export const PRODUCTS_AT_ONCE = 10;
const LONGEST_NOTE = 300;

const WHATS = ["add", "change"] as const;
type What = (typeof WHATS)[number];

export function saveProductsPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Add and change products", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [SAVE_PRODUCTS_PATH]: {
        post: {
          operationId: SAVE_PRODUCTS_TOOL,
          summary: "Adds products of the business, or changes their price or name, after the person's yes on a card",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["what", "products"],
                  properties: {
                    what: { type: "string", enum: [...WHATS] },
                    products: {
                      type: "array",
                      minItems: 1,
                      maxItems: PRODUCTS_AT_ONCE,
                      items: {
                        type: "object",
                        required: ["name"],
                        properties: {
                          name: { type: "string", description: "What it is called; for a change, what it is called now" },
                          price: { type: "number", description: "What the person said one costs" },
                          wholesale_price: { type: "number", description: "What one costs in a wholesale sale, when the person said so; 0 takes it off" },
                          unit: { type: "string", description: "Only for a new one that isn't sold by the piece: kg, litre, box, hour" },
                          new_name: { type: "string", description: "Only to give it another name" },
                          note: { type: "string", description: "A line about it, when the person gave one" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "The products as they are now" } },
        },
      },
    },
  };
}

const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).replace(/\s+/g, " ").trim() : "");
const NOTHING = "Nothing was saved.";

export type ProductAsked = { name: string; price?: number; wholesale_price?: number; unit?: string; new_name?: string; note?: string };
export type ProductsAsked = { what: What; products: ProductAsked[] };

/** What the call names, or a sentence on what is wrong with it. A price is a plain number: "1,200" can be read two ways. */
export function productsAsked(body: Record<string, unknown>): ProductsAsked | string {
  const what = WHATS.find((w) => w === body.what);
  const all = Array.isArray(body.products) ? body.products : [];
  if (!what || !all.length) return `Say what to do ("what": add or change) and with which products ("products": a list, each with its name).`;
  if (all.length > PRODUCTS_AT_ONCE) return `That is more than ${PRODUCTS_AT_ONCE} products in one go. Do them in parts, each with its own yes.`;
  const products: ProductAsked[] = [];
  for (const raw of all) {
    const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = text(p.name);
    if (!name || name.length > 140 || text(p.new_name).length > 140) return "Each product needs its name, of 140 characters at most.";
    const [given, cheaper] = [text(p.price), text(p.wholesale_price)];
    for (const [what, amount] of [["price", given], ["wholesale price", cheaper]] as const) if (amount && !/^\d+(\.\d{1,2})?$/.test(amount)) return `The ${what} of "${name}" has to be a plain number, like 1200 or 12.50.`;
    products.push({
      name,
      ...(given ? { price: Number(given) } : {}),
      ...(cheaper ? { wholesale_price: Number(cheaper) } : {}),
      ...(text(p.unit) ? { unit: text(p.unit).slice(0, 30) } : {}),
      ...(what === "change" && text(p.new_name) ? { new_name: text(p.new_name) } : {}),
      ...(text(p.note) ? { note: text(p.note).slice(0, LONGEST_NOTE) } : {}),
    });
  }
  return { what, products };
}

type Facts = { title: string; price: number; wholesale?: number; note: string };
export type ProductLook = Facts & { unit: string; was?: Facts };
export type ProductsLook = { what: What; business: string; currency: string; beforeVat: boolean; products: ProductLook[] };
export type SaveProductsDeps = {
  gateway: (stick: string, requestedBy: string | undefined) => Promise<GatewayCall | undefined>;
  /** Whether the business's owner lets this Stick see products (record-access.ts); else the words for the Stick. */
  maySee: (stick: string) => Promise<{ ok: true } | { ok: false; message: string }>;
};
export type SaveProductsReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

/** Pulsar's answer, checked. */
function readLook(what: What, said: unknown): ProductsLook | undefined {
  const a = (said && typeof said === "object" ? said : {}) as Record<string, unknown>;
  const rows = Array.isArray(a.products) ? (a.products as Array<Record<string, unknown>>) : [];
  const fact = (r: Record<string, unknown>): Facts => ({ title: text(r.title), price: Number(r.price), ...(Number(r.wholesale) > 0 ? { wholesale: Number(r.wholesale) } : {}), note: text(r.note) });
  const products = rows.map((r) => ({ ...fact(r), unit: text(r.unit), ...(r.was && typeof r.was === "object" ? { was: fact(r.was as Record<string, unknown>) } : {}) }));
  if (!products.length || !products.every((p) => p.title && Number.isFinite(p.price) && !!p.was === (what === "change"))) return undefined;
  return { what, business: text(a.business), currency: text(a.currency), beforeVat: a.before_vat === true, products };
}

type Said = { ok: true; look: ProductsLook } | { ok: false; status: 400 | 403 | 503; error: string };
const NO_ANSWER = "The products could not be reached just now. Try again in a while.";

async function ask(deps: SaveProductsDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>, look: boolean): Promise<Said> {
  const asked = productsAsked(body);
  if (typeof asked === "string") return { ok: false, status: 400, error: asked };
  const who = (requestedBy ?? "").trim();
  if (!who) return { ok: false, status: 403, error: "A product is added or changed only when a person of the business asks, in your own chat." };
  const see = await deps.maySee(stick);
  if (!see.ok) return { ok: false, status: 403, error: see.message };
  const call = await deps.gateway(stick, who);
  if (!call) return { ok: false, status: 503, error: "This Stick has no Pulsar account yet." };
  let said: Record<string, unknown> | null | undefined;
  try {
    said = (await call(SAVE_PRODUCTS_CMD, { ...asked, ...(look ? { look: 1 } : {}) })) as typeof said;
  } catch (error) {
    return { ok: false, status: 400, error: `${(error instanceof Error ? error.message : "Pulsar did not answer").replace(/\.$/, "")}.` };
  }
  const problem = problemOf(said);
  if (problem) return { ok: false, status: 400, error: problem };
  const found = readLook(asked.what, said);
  return found ? { ok: true, look: found } : { ok: false, status: 503, error: NO_ANSWER };
}

/** One save_products call from a Stick's run, after the person's yes. Pure apart from deps; tested. */
export async function saveProducts(deps: SaveProductsDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<SaveProductsReply> {
  const r = await ask(deps, stick, requestedBy, body, false);
  if (!r.ok) return { status: r.status, body: { error: `${r.error} ${NOTHING} Tell the person in plain words.` } };
  const products = r.look.products.map((p) => ({ name: p.title, price: p.price, ...(p.wholesale ? { wholesale_price: p.wholesale } : {}), unit: p.unit }));
  return { status: 200, body: { [r.look.what === "add" ? "added" : "changed"]: products, note: "Say so in a few words. Use these names and prices on quotes, orders and invoices." } };
}

/** What the card about it has to say. Read only, as the person who asked; a problem is a sentence of its own. */
export async function lookAtProducts(deps: SaveProductsDeps, stick: string, requestedBy: string | undefined, args: Record<string, unknown>): Promise<ProductsLook | { problem: string }> {
  const r = await ask(deps, stick, requestedBy, args, true);
  return r.ok ? r.look : { problem: r.error };
}

/** Whether the guard below has something to say about this step at all. */
export const aboutProducts = (tool: string, args: Record<string, unknown>): boolean => tool === SAVE_PRODUCTS_TOOL || productByRecord(tool, args) !== undefined;

/** Turns a step back before anybody is asked about it: undefined lets it go on to its card. */
export async function productsGuard(deps: SaveProductsDeps, at: { stick: string; requestedBy?: string; tool: string; args: Record<string, unknown> }): Promise<string | undefined> {
  if (at.tool !== SAVE_PRODUCTS_TOOL) return productByRecord(at.tool, at.args);
  const found = await lookAtProducts(deps, at.stick, at.requestedBy, at.args);
  return "problem" in found ? `${found.problem} ${NOTHING} Nobody was asked either.` : undefined;
}
