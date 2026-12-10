// Sticks side for Xero. Uses the shared connection stored by Pulsar (access_token and tenant_id).
type Ctx = { connection: Record<string, unknown> };

const XERO = "https://api.xero.com/api.xro/2.0";

async function xero(path: string, ctx: Ctx, init: RequestInit = {}): Promise<unknown> {
  const token = String(ctx.connection.access_token ?? "");
  const tenant = String(ctx.connection.tenant_id ?? "");
  if (!token || !tenant) throw new Error("Xero is not connected");
  const res = await fetch(`${XERO}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "xero-tenant-id": tenant,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`Xero ${res.status}: ${await res.text()}`);
  return res.json();
}

export const tools = [
  {
    name: "xero_list_invoices",
    description: "List invoices, optionally only unpaid ones.",
    input_schema: {
      type: "object",
      properties: {
        page: { type: "number", description: "Page number, starts at 1." },
        unpaid_only: { type: "boolean" },
      },
    },
    write: false,
    run: async (input: { page?: number; unpaid_only?: boolean }, ctx: Ctx) => {
      const q = new URLSearchParams({ page: String(Math.max(input.page ?? 1, 1)) });
      if (input.unpaid_only) q.set("where", 'Status=="AUTHORISED"');
      return xero(`/Invoices?${q}`, ctx);
    },
  },
  {
    name: "xero_get_invoice",
    description: "Get one invoice by its Xero InvoiceID.",
    input_schema: { type: "object", properties: { invoice_id: { type: "string" } }, required: ["invoice_id"] },
    write: false,
    run: async (input: { invoice_id: string }, ctx: Ctx) =>
      xero(`/Invoices/${encodeURIComponent(input.invoice_id)}`, ctx),
  },
  {
    name: "xero_list_contacts",
    description: "List contacts (customers and suppliers), optionally by name.",
    input_schema: {
      type: "object",
      properties: {
        name_contains: { type: "string" },
        page: { type: "number" },
      },
    },
    write: false,
    run: async (input: { name_contains?: string; page?: number }, ctx: Ctx) => {
      const q = new URLSearchParams({ page: String(Math.max(input.page ?? 1, 1)) });
      if (input.name_contains) q.set("where", `Name.Contains("${input.name_contains.replace(/"/g, '\\"')}")`);
      return xero(`/Contacts?${q}`, ctx);
    },
  },
  {
    name: "xero_create_invoice",
    description: "Create a draft invoice for an existing Xero contact. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        contact_id: { type: "string" },
        lines: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              quantity: { type: "number" },
              unit_amount: { type: "number" },
              account_code: { type: "string", description: "Xero account code, e.g. 200 for sales." },
            },
            required: ["description", "unit_amount"],
          },
        },
        date: { type: "string", description: "YYYY-MM-DD" },
        due_date: { type: "string", description: "YYYY-MM-DD" },
        reference: { type: "string" },
      },
      required: ["contact_id", "lines"],
    },
    write: true,
    run: async (
      input: {
        contact_id: string;
        lines: { description: string; quantity?: number; unit_amount: number; account_code?: string }[];
        date?: string;
        due_date?: string;
        reference?: string;
      },
      ctx: Ctx,
    ) =>
      xero("/Invoices", ctx, {
        method: "PUT",
        body: JSON.stringify({
          Invoices: [
            {
              Type: "ACCREC",
              Status: "DRAFT",
              Contact: { ContactID: input.contact_id },
              Date: input.date,
              DueDate: input.due_date,
              Reference: input.reference,
              LineItems: input.lines.map((l) => ({
                Description: l.description,
                Quantity: l.quantity ?? 1,
                UnitAmount: l.unit_amount,
                AccountCode: l.account_code,
              })),
            },
          ],
        }),
      }),
  },
];
