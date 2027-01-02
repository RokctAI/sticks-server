import { describe, expect, it } from "vitest";
import { toolAsksInEveryMode, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { askWords, type Look } from "./ask-words.js";
import { NEW_WORK_TOOLS } from "./mailbox-check.js";
import type { GatewayCall } from "./plugin-tools.js";
import { pulsarRequest } from "./pulsar-plugin-docs.js";
import { aboutProducts, lookAtProducts, PRODUCTS_AT_ONCE, productsAsked, productsGuard, SAVE_PRODUCTS_CMD, SAVE_PRODUCTS_PATH, saveProducts, type SaveProductsDeps } from "./save-products.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const RAY = "ray@hub.test";
const ADD = { what: "add", products: [{ name: "Spring water 1.5 L", price: 12.5 }] };
const CHANGE = { what: "change", products: [{ name: "rusks", price: 49.9 }] };
const about = (products: unknown[], more: Record<string, unknown> = {}) => ({ business: "Helios Foundry", currency: "ZAR", before_vat: false, products, ...more });
const WATER = { title: "Spring water 1.5 L", price: 12.5, unit: "Nos", note: "" };
const RUSKS = { title: "Rusks", price: 49.9, unit: "Nos", note: "", was: { title: "Rusks", price: 45.5, note: "" } };

const asked: Array<{ stick: string; who: string | undefined; cmd: string; payload: unknown }> = [];
const deps = (answer: unknown, see: Awaited<ReturnType<SaveProductsDeps["maySee"]>> = { ok: true }): SaveProductsDeps => ({
  gateway: async (stick, who): Promise<GatewayCall> => async (cmd, payload) => {
    asked.push({ stick, who, cmd, payload });
    if (answer instanceof Error) throw answer;
    return answer;
  },
  maySee: async () => see,
});

describe("a Stick adds and changes products (agent queue item 1278)", () => {
  it("saves them for the person who asked, and says what they are now", async () => {
    expect(await saveProducts(deps(about([WATER])), "tanya", RAY, { ...ADD, stick_id: "tanya" })).toMatchObject({ status: 200, body: { added: [{ name: "Spring water 1.5 L", price: 12.5, unit: "Nos" }] } });
    expect(asked.at(-1)).toEqual({ stick: "tanya", who: RAY, cmd: SAVE_PRODUCTS_CMD, payload: ADD });
    expect(await saveProducts(deps(about([RUSKS])), "tanya", RAY, CHANGE)).toMatchObject({ status: 200, body: { changed: [{ name: "Rusks", price: 49.9 }] } });
  });

  it("tells the wholesale price too, where there is one", async () => {
    const r = await saveProducts(deps(about([{ ...WATER, wholesale: 10 }, { ...WATER, title: "Ice", wholesale: null }])), "tanya", RAY, { what: "add", products: [{ name: "a", price: 1 }, { name: "b", price: 1 }] });
    expect(r.body.added).toEqual([{ name: WATER.title, price: 12.5, wholesale_price: 10, unit: "Nos" }, { name: "Ice", price: 12.5, unit: "Nos" }]);
  });

  it("says plainly when nothing was saved", async () => {
    const all = [
      await saveProducts(deps({ problem: "There is no product called “Tea” here." }), "tanya", RAY, CHANGE),
      await saveProducts(deps(new Error("Whoever asked may not change products.")), "tanya", RAY, ADD),
      await saveProducts(deps(null), "tanya", RAY, ADD),
      await saveProducts(deps(about([WATER])), "tanya", RAY, CHANGE), // an answer that doesn't say what it was before
      await saveProducts({ ...deps(null), gateway: async () => undefined }, "tanya", RAY, ADD),
      await saveProducts(deps(about([WATER])), "tanya", undefined, ADD),
      await saveProducts(deps(about([WATER]), { ok: false, message: "Your job does not include stock and deliveries." }), "tanya", RAY, ADD),
    ];
    expect(all.map((r) => r.status)).toEqual([400, 400, 503, 503, 503, 403, 403]);
    for (const r of all) expect(r.body.error).toContain("Nothing was saved.");
    expect(all[0]!.body.error).toContain("no product called");
    expect(all[6]!.body.error).toContain("Your job does not include");
  });

  it("reads what the call names, and takes no price that can be read two ways", () => {
    expect(productsAsked({ what: "change", products: [{ name: " Rusks ", price: "49.90", new_name: "Rye rusks", cost: 3 }] })).toEqual({ what: "change", products: [{ name: "Rusks", price: 49.9, new_name: "Rye rusks" }] });
    expect(productsAsked({ what: "add", products: [{ name: "Ice", unit: "kg", new_name: "x", note: "In  bags" }] })).toEqual({ what: "add", products: [{ name: "Ice", unit: "kg", note: "In bags" }] });
    for (const price of ["1,200", "R12", -3, 1.005, "twelve"]) expect(productsAsked({ what: "add", products: [{ name: "Ice", price }] })).toContain("plain number");
    expect(productsAsked({ what: "change", products: [{ name: "Ice", wholesale_price: "18.5" }, { name: "Tea", wholesale_price: 0 }] })).toEqual({ what: "change", products: [{ name: "Ice", wholesale_price: 18.5 }, { name: "Tea", wholesale_price: 0 }] });
    expect(productsAsked({ what: "add", products: [{ name: "Ice", price: 3, wholesale_price: "1,200" }] })).toContain("wholesale price");
    for (const body of [{}, { what: "remove", products: [{ name: "Ice" }] }, { what: "add", products: [] }, { what: "add", products: "Ice" }]) expect(typeof productsAsked(body)).toBe("string");
    expect(productsAsked({ what: "add", products: [{ price: 3 }] })).toContain("needs its name");
    expect(productsAsked({ what: "add", products: Array.from({ length: PRODUCTS_AT_ONCE + 1 }, (_, n) => ({ name: `P${n}`, price: 1 })) })).toContain("in parts");
  });

  it("reaches every Stick and asks each time", () => {
    expect(hiddenStickTools(new Set())).not.toContain("save_products");
    expect(stickToolRequest("save_products", ADD, { stickId: "s", threadId: "t" }, new Set())).toMatchObject({ method: "POST", path: SAVE_PRODUCTS_PATH, body: ADD });
    expect([isDeferredTool("save_products"), toolRequiresApproval("save_products", false), toolAsksInEveryMode("save_products"), toolResultTaintsRun("save_products")]).toEqual([true, true, true, false]);
    expect(NEW_WORK_TOOLS).toContain("save_products");
  });

  describe("its card", () => {
    const look = (answer: unknown): Look => async (tool, args) => (tool === "products_look" ? lookAtProducts(deps(answer), "tanya", RAY, args) : undefined);
    const card = (args: Record<string, unknown>, answer: unknown) => askWords({ tool: "save_products", args, text: "Allow Save products?", detail: "", reason: "", stick: "tanya", thread: "t", run: "r" }, look(answer));

    it("names a new product, its price and whose it is, and saves nothing for it", async () => {
      const c = await card(ADD, about([WATER]));
      expect(c.text).toBe("Add the product “Spring water 1.5 L” at R12.50 each?\n\nFor Helios Foundry.");
      expect(c).toMatchObject({ yes: true, about: "Add the product “Spring water 1.5 L” at R12.50 each" });
      expect(asked.at(-1)!.payload).toEqual({ ...ADD, look: 1 });
      expect((await card(ADD, about([{ ...WATER, unit: "Kg", note: "In bags" }], { before_vat: true }))).text).toBe("Add the product “Spring water 1.5 L” at R12.50 per kg?\n\nIts note: In bags\nFor Helios Foundry.\nVAT comes on top of these prices.");
    });

    it("shows the old price beside the new one, and an old name beside the new one", async () => {
      expect((await card(CHANGE, about([RUSKS]))).text).toBe("Change the price of “Rusks” from R45.50 to R49.90 each?\n\nFor Helios Foundry.\nQuotes and invoices you have already stay as they are.");
      const renamed = { ...RUSKS, title: "Rye rusks", price: 45.5 };
      expect((await card(CHANGE, about([renamed], { before_vat: true }))).text).toBe("Rename the product “Rusks” to “Rye rusks”?\n\nFor Helios Foundry.\nQuotes and invoices you have already stay as they are.");
      expect((await card(CHANGE, about([{ ...renamed, price: 50 }]))).text).toContain("from R45.50 to R50.00 each?\n\nIts new name: “Rye rusks”.");
      expect((await card(CHANGE, about([{ ...RUSKS, price: 45.5, note: "Half a kilo" }]))).text).toContain("Change the note of the product “Rusks”?\n\nIts note: Half a kilo");
    });

    it("shows a wholesale price that is given, changed or taken off", async () => {
      const crate = { title: "Crate", price: 85, wholesale: 80, unit: "Nos", note: "" };
      const was = { title: "Crate", price: 85, note: "" };
      expect((await card(ADD, about([crate]))).text).toBe("Add the product “Crate” at R85.00 each?\n\nIts wholesale price: R80.00 each.\nFor Helios Foundry.");
      expect((await card(CHANGE, about([{ ...crate, was }], { before_vat: true }))).text).toBe("Give “Crate” a wholesale price of R80.00 each?\n\nFor Helios Foundry.\nVAT comes on top of these prices.\nQuotes and invoices you have already stay as they are.");
      expect((await card(CHANGE, about([{ ...crate, was: { ...was, wholesale: 78 } }]))).text).toContain("Change the wholesale price of “Crate” from R78.00 to R80.00 each?");
      expect((await card(CHANGE, about([{ ...crate, wholesale: null, was: { ...was, wholesale: 78 } }]))).text).toContain("Take the wholesale price off “Crate”?");
      expect((await card(CHANGE, about([{ ...crate, was: { ...was, price: 90, wholesale: 78 } }]))).text).toContain("from R90.00 to R85.00 each?\n\nIts wholesale price: R80.00 each (now R78.00).");
      expect((await card(CHANGE, about([{ ...crate, was }, RUSKS]))).text).toContain("- Crate: wholesale R80.00 each\n- Rusks: R49.90 each (now R45.50)");
    });

    it("lists several, each on a line of its own", async () => {
      const pack = { title: "Pack of 12", price: 99, unit: "Box", note: "" };
      const c = await card(ADD, about([WATER, pack]));
      expect(c.text).toBe("Add 2 products?\n\n- Spring water 1.5 L: R12.50 each\n- Pack of 12: R99.00 per box\nFor Helios Foundry.");
      expect(c.about).toBe("Add 2 products: Spring water 1.5 L, Pack of 12");
      expect((await card(CHANGE, about([RUSKS, { ...RUSKS, title: "Tea", price: 45.5 }]))).text).toContain("- Rusks: R49.90 each (now R45.50)\n- Rusks: new name “Tea”");
    });

    it("offers no yes when it can't be read or saved", async () => {
      for (const answer of [undefined, {}, new Error("down"), { problem: "There is no price for “Tea”." }]) expect((await card(ADD, answer)).yes).toBe(false);
    });
  });

  describe("what is turned back before anybody is asked", () => {
    const at = (tool: string, args: Record<string, unknown>, requestedBy: string | undefined = RAY) => ({ stick: "tanya", tool, args, requestedBy });

    it("a product that can't be saved as it is asked", async () => {
      expect(await productsGuard(deps(about([WATER])), at("save_products", ADD))).toBeUndefined();
      expect(asked.at(-1)!.payload).toMatchObject({ look: 1 });
      expect(await productsGuard(deps({ problem: "There is no price for “Tea”. Ask the person what it costs." }), at("save_products", ADD))).toBe("There is no price for “Tea”. Ask the person what it costs. Nothing was saved. Nobody was asked either.");
      expect(await productsGuard(deps(about([WATER])), at("save_products", ADD, ""))).toContain("only when a person of the business asks");
    });

    it("a new product, a name or a price through the tools for records", async () => {
      const item = { area: "stock", doctype: "Item", name: "Rusks" };
      for (const [tool, args] of [
        ["pulsar_create", { ...item, fields: { item_code: "Tea" } }],
        ["pulsar_update", { ...item, fields: { standard_rate: 3 } }],
        ["pulsar_update", { ...item, fields: { item_name: "Tea", weight_per_unit: 1 } }],
      ] as const) {
        expect(aboutProducts(tool, args)).toBe(true);
        expect(await productsGuard(deps(null), at(tool, args))).toContain("save_products");
        expect(() => pulsarRequest("stock", tool.slice("pulsar_".length), new URLSearchParams(), args)).toThrow("save_products");
      }
    });

    it("leaves other steps alone", () => {
      const weight = { area: "stock", doctype: "Item", name: "Rusks", fields: { weight_per_unit: 1 } };
      expect(aboutProducts("pulsar_update", weight)).toBe(false);
      expect(pulsarRequest("stock", "update", new URLSearchParams(), weight)).toMatchObject({ method: "PUT" });
      expect(aboutProducts("pulsar_find", { area: "stock", doctype: "Item" })).toBe(false);
      expect(aboutProducts("pulsar_create", { area: "stock", doctype: "Stock Entry", fields: { item_code: "Rusks" } })).toBe(false);
      expect(aboutProducts("gmail_send", { body: "x" })).toBe(false);
    });
  });
});
