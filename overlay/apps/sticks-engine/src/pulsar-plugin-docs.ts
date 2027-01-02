// The Pulsar plugin documents and the call mapping, with no imports, so the live check can load this file
// directly with Node (type stripping) and test exactly what the engine serves.

/** Areas and their record types. New areas are added here; everything else is generated. */
export const PULSAR_AREAS: Readonly<Record<string, { title: string; doctypes: readonly string[] }>> = {
  crm: { title: "CRM", doctypes: ["Lead", "Opportunity", "Prospect", "Contact", "Customer", "Appointment", "Campaign", "Contract"] },
  selling: { title: "Selling", doctypes: ["Quotation", "Sales Order", "Customer"] },
  accounts: { title: "Accounts", doctypes: ["Sales Invoice", "Purchase Invoice", "Payment Entry"] },
  stock: { title: "Stock", doctypes: ["Item", "Stock Entry", "Delivery Note", "Purchase Receipt"] },
  hr: { title: "HR", doctypes: ["Employee", "Leave Application", "Attendance"] },
  projects: { title: "Projects", doctypes: ["Project", "Task", "Timesheet"] },
  // ERP add-on groups (Ray 2026-12-04): each is its own plugin so a plan can switch it apart from ERP core.
  manufacturing: { title: "Manufacturing", doctypes: ["BOM", "Work Order", "Job Card", "Subcontracting Order", "Asset"] },
  maintenance: { title: "Maintenance", doctypes: ["Maintenance Schedule", "Maintenance Visit", "Warranty Claim"] },
  quality: { title: "Quality", doctypes: ["Quality Inspection", "Quality Goal", "Non Conformance"] },
  // A school's lessons and a lender's loans (Ray 2026-12-25, for Supacharge's and Polaris's teams). Read only. Left out on
  // purpose: every record about a pupil (they are children) and Loan Application (income, phone, the quote's secret link).
  lms: { title: "Lessons", doctypes: ["LMS Course", "Course Chapter", "Course Lesson", "LMS Announcement", "LMS Plan", "LMS Tutor Catalog"] },
  lending: { title: "Loans", doctypes: ["Loan", "Loan Product", "Loan Disbursement", "Loan Repayment", "Loan Demand"] },
  // The company's Plan On A Page (Ray 2026-12-10): every Stick reads it; only the top Stick changes it (plan-editor.ts).
  plan: { title: "Plan On A Page", doctypes: ["Plan On A Page", "Vision", "Pillar", "Strategic Objective", "KPI"] },
};

/** Record types a Stick reads and never writes, whatever the owner opened for it. Pulsar holds the same (core stick_access.py LOOK_ONLY). */
export const LOOK_ONLY: ReadonlySet<string> = new Set([...PULSAR_AREAS.lms!.doctypes, ...PULSAR_AREAS.lending!.doctypes]);

/** The one way to add a product or to change its price or name (save-products.ts): the person's yes on a card, each time. */
export const SAVE_PRODUCTS_TOOL = "save_products";
const PRODUCT = "Item";
/** What of a product's record is its name or its price. */
const PRODUCT_WORDS: readonly string[] = ["item_code", "item_name", "standard_rate"];

/**
 * Why a write through the general tools for records is turned back: it makes a product, or changes one's name or price.
 * `tool` is the tool or the plugin operation (pulsar_create, stock_create, create). Undefined: it is something else.
 */
export function productByRecord(tool: string, args: Record<string, unknown>): string | undefined {
  const verb = /(?:^|_)(create|update)$/.exec(tool)?.[1];
  if (!verb || args.doctype !== PRODUCT) return undefined;
  const fields = args.fields && typeof args.fields === "object" ? Object.keys(args.fields) : [];
  if (verb === "update" && !fields.some((f) => PRODUCT_WORDS.includes(f))) return undefined;
  return `Nothing was saved. Products are added with ${SAVE_PRODUCTS_TOOL}, and their names and prices are changed with it: the person sees them on a card and says yes.`;
}

/** Areas the plan's list of plugins doesn't name: Pulsar itself opens them only to a business that has that SDK (sdk_access.py). */
export const PULSAR_GATED_AREAS: ReadonlySet<string> = new Set(["lms", "lending"]);

export const OPS = ["find", "get", "create", "update", "submit"] as const;
export type Op = (typeof OPS)[number];

export function pluginName(area: string): string {
  return `pulsar-${area}`;
}

/**
 * The document reader (Ray 11-29): one plugin over core's parser engine (pulsar.parsers), called by type.
 * Types: "statement" (the bank's own PDF only), "receipt" and "invoice" (PDF or photo, read by our OCR service). It rides the one gateway (cmd api.documents.parse). Pulsar answers 403 unless the
 * Stick's Pulsar account has a finance or lending role (Accounts User/Manager, Loan Manager), so other Sticks
 * cannot use it even when the plugin is on. Nothing is stored: the Stick shows the fields for the person to check.
 * The Stick names the file by its path on its own computer; the engine reads it there (withDocument).
 */
export const DOCUMENTS_AREA = "documents";
export const DOCUMENT_TYPES = ["statement", "receipt", "invoice"] as const;
export const GATEWAY_PATH = "/api/v1/method/rokct.platform.api";

export function documentsPluginDocument(engineUrl: string): unknown {
  const base = `/internal/pulsar/${DOCUMENTS_AREA}`;
  return {
    openapi: "3.0.3",
    info: { title: "Read documents", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [`${base}/types`]: { get: { operationId: "documents_types", summary: "List the document types that can be read", responses: { "200": { description: "Types" } } } },
      [`${base}/parse`]: {
        post: {
          operationId: "documents_parse",
          summary: "Read a document the person uploaded (a bank statement PDF, or a receipt or supplier invoice as a PDF or photo) and return the fields and rows found, for them to check",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["type"],
                  properties: {
                    type: { type: "string", enum: [...DOCUMENT_TYPES] },
                    file: { type: "string", description: "The file's path on the Stick's own computer" },
                    text: { type: "string", description: "Text already read from the document, instead of a file" },
                    start_row: { type: "integer", description: "For a long document: the row to read on from, as read_on_from_row said" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "type, ok, error, fields, rows. error \"queued\" with read_id: the photo is waiting to be read; tell the person and ask documents_result later. retake true with hints: the photo was not good enough; say the hint in your own friendly words and ask for a new photo" } },
        },
      },
      [`${base}/result`]: {
        get: {
          operationId: "documents_result",
          summary: "Fetch a queued photo read by its read_id: status \"queued\" (still waiting), \"done\" with the result, or \"failed\" (it could not be read; tell the person and ask them to send it again)",
          parameters: [
            { name: "read_id", in: "query", required: true, schema: { type: "string" } },
            { name: "start_row", in: "query", schema: { type: "integer" }, description: "For a long document: the row to read on from, as read_on_from_row said" },
          ],
          responses: { "200": { description: "read_id, status, result" } },
        },
      },
    },
  };
}

/** The gateway takes only `payload` for the cmd's arguments (core http_api._gateway); any other top-level field is dropped. */
function gatewayCall(cmd: string, payload: Record<string, unknown> = {}): { method: string; path: string; body: { cmd: string; payload: Record<string, unknown> } } {
  return { method: "POST", path: GATEWAY_PATH, body: { cmd, payload } };
}

function documentsRequest(op: string, body: Record<string, unknown>, query?: URLSearchParams): { method: string; path: string; body?: unknown } {
  if (op === "result") {
    const readId = String(query?.get("read_id") ?? body.read_id ?? "");
    if (!/^[0-9a-f]{32}$/.test(readId)) throw new PulsarProxyError("bad read_id", 400);
    return gatewayCall("api.documents.parse_result", { read_id: readId });
  }
  if (op === "types") return gatewayCall("api.documents.parser_types");
  if (op !== "parse") throw new PulsarProxyError("unknown operation", 404);
  const type = String(body.type ?? "");
  if (!(DOCUMENT_TYPES as readonly string[]).includes(type)) throw new PulsarProxyError("unknown document type", 400);
  const payload: Record<string, unknown> = { type };
  for (const k of ["file_base64", "kind", "text"]) if (body[k] !== undefined) payload[k] = body[k];
  return gatewayCall("api.documents.parse", payload);
}

/** The OpenAPI document for one area. `find` and `get` are GET (read-only); the rest are POST (ask approval). */
export function areaPluginDocument(area: string, engineUrl: string): unknown {
  if (area === DOCUMENTS_AREA) return documentsPluginDocument(engineUrl);
  const a = PULSAR_AREAS[area];
  if (!a) throw new Error(`unknown Pulsar area: ${area}`);
  const doctype = { name: "doctype", in: "query", required: true, schema: { type: "string", enum: [...a.doctypes] } };
  const nameParam = { name: "name", in: "query", required: true, schema: { type: "string" } };
  const body = (props: Record<string, unknown>, required: string[]) => ({
    required: true,
    content: { "application/json": { schema: { type: "object", required, properties: props } } },
  });
  const base = `/internal/pulsar/${area}`;
  return {
    openapi: "3.0.3",
    info: { title: `Pulsar ${a.title}`, version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [`${base}/find`]: {
        get: {
          operationId: `${area}_find`,
          summary: `Find ${a.title} records (${a.doctypes.join(", ")}) with optional filters`,
          parameters: [doctype, { name: "filters", in: "query", schema: { type: "string", description: "JSON list of [field, op, value]" } }, { name: "limit", in: "query", schema: { type: "integer" } }, { name: "start", in: "query", schema: { type: "integer" }, description: "How many records to pass over" }, { name: "order_by", in: "query", schema: { type: "string" }, description: "Such as posting_date desc" }],
          responses: { "200": { description: "Matching records" } },
        },
      },
      [`${base}/get`]: { get: { operationId: `${area}_get`, summary: `Read one ${a.title} record`, parameters: [doctype, nameParam], responses: { "200": { description: "The record" } } } },
      [`${base}/create`]: {
        post: { operationId: `${area}_create`, summary: `Create a ${a.title} record`, requestBody: body({ doctype: doctype.schema, fields: { type: "object" } }, ["doctype", "fields"]), responses: { "200": { description: "The new record" } } },
      },
      [`${base}/update`]: {
        post: { operationId: `${area}_update`, summary: `Update a ${a.title} record`, requestBody: body({ doctype: doctype.schema, name: { type: "string" }, fields: { type: "object" } }, ["doctype", "name", "fields"]), responses: { "200": { description: "The record" } } },
      },
      [`${base}/submit`]: {
        post: { operationId: `${area}_submit`, summary: `Submit a ${a.title} draft`, requestBody: body({ doctype: doctype.schema, name: { type: "string" } }, ["doctype", "name"]), responses: { "200": { description: "The record" } } },
      },
    },
  };
}

export class PulsarProxyError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404) {
    super(message);
  }
}

/** Maps one plugin call to a Pulsar /api/resource request. Refuses record types outside the area. */
/** Which records of a find are asked for: from `start` on, `limit` at most. */
export function findPage(q: URLSearchParams): { start: number; limit: number } {
  const limit = Math.floor(Number(q.get("limit")));
  return { start: Math.max(0, Math.floor(Number(q.get("start"))) || 0), limit: limit > 0 ? Math.min(limit, 100) : 20 };
}

export function pulsarRequest(area: string, op: string, q: URLSearchParams, body: Record<string, unknown>): { method: string; path: string; body?: unknown } {
  if (area === DOCUMENTS_AREA) return documentsRequest(op, body, q);
  const a = PULSAR_AREAS[area];
  if (!a) throw new PulsarProxyError("unknown area", 404);
  if (!(OPS as readonly string[]).includes(op)) throw new PulsarProxyError("unknown operation", 404);
  const doctype = String((op === "find" || op === "get" ? q.get("doctype") : body.doctype) ?? "");
  if (!a.doctypes.includes(doctype)) throw new PulsarProxyError(`${doctype || "that record type"} is not in ${a.title}`, 403);
  if (LOOK_ONLY.has(doctype) && op !== "find" && op !== "get") throw new PulsarProxyError(`A Stick may read a ${doctype} but never change one. Nothing was changed.`, 403);
  const product = productByRecord(op, body);
  if (product) throw new PulsarProxyError(product, 403);
  const dt = encodeURIComponent(doctype);
  const name = String((op === "get" ? q.get("name") : body.name) ?? "");
  if ((op === "get" || op === "update" || op === "submit") && !name) throw new PulsarProxyError("name is required", 400);
  const nm = encodeURIComponent(name);
  switch (op as Op) {
    case "find": {
      const p = new URLSearchParams({ fields: JSON.stringify(["*"]), limit_page_length: String(findPage(q).limit) });
      const { start } = findPage(q);
      if (start) p.set("limit_start", String(start));
      const order = (q.get("order_by") ?? "").trim();
      if (order) {
        if (!/^[a-z][a-z0-9_]{0,80}( (asc|desc))?$/i.test(order)) throw new PulsarProxyError("order_by is one field, such as posting_date desc", 400);
        p.set("order_by", order);
      }
      const f = q.get("filters");
      if (f) {
        try {
          JSON.parse(f);
        } catch {
          throw new PulsarProxyError("filters must be JSON", 400);
        }
        p.set("filters", f);
      }
      return { method: "GET", path: `/api/resource/${dt}?${p}` };
    }
    case "get":
      return { method: "GET", path: `/api/resource/${dt}/${nm}` };
    case "create":
      return { method: "POST", path: `/api/resource/${dt}`, body: body.fields ?? {} };
    case "update":
      return { method: "PUT", path: `/api/resource/${dt}/${nm}`, body: body.fields ?? {} };
    case "submit":
      return { method: "POST", path: `/api/resource/${dt}/${nm}/submit` };
  }
}
