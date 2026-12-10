// Sticks side for QuickBooks Online. Uses the shared connection stored by Pulsar.
type Ctx = { connection: Record<string, unknown> };

const BASE = "https://quickbooks.api.intuit.com/v3/company";
const MINOR = "minorversion=65";

function conn(ctx: Ctx): { token: string; realm: string } {
  const token = String(ctx.connection.access_token ?? "");
  const realm = String(ctx.connection.realm_id ?? "");
  if (!token || !realm) throw new Error("QuickBooks is not connected");
  return { token, realm };
}

async function query(sql: string, ctx: Ctx): Promise<unknown> {
  const { token, realm } = conn(ctx);
  const res = await fetch(`${BASE}/${realm}/query?query=${encodeURIComponent(sql)}&${MINOR}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`QuickBooks ${res.status}: ${await res.text()}`);
  return res.json();
}

async function write(entity: "customer" | "invoice", body: unknown, ctx: Ctx): Promise<unknown> {
  const { token, realm } = conn(ctx);
  const res = await fetch(`${BASE}/${realm}/${entity}?${MINOR}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`QuickBooks ${res.status}: ${await res.text()}`);
  return res.json();
}

function limit(n: number | undefined): number {
  return Math.min(Math.max(n ?? 20, 1), 100);
}

export const tools = [
  {
    name: "qbo_list_invoices",
    description: "List invoices, newest first.",
    input_schema: { type: "object", properties: { limit: { type: "number" } } },
    write: false,
    run: async (input: { limit?: number }, ctx: Ctx) =>
      query(`select * from Invoice orderby TxnDate desc maxresults ${limit(input.limit)}`, ctx),
  },
  {
    name: "qbo_get_invoice",
    description: "Get one invoice by its QuickBooks id.",
    input_schema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
    write: false,
    run: async (input: { id: string }, ctx: Ctx) => {
      const { token, realm } = conn(ctx);
      const res = await fetch(`${BASE}/${realm}/invoice/${encodeURIComponent(input.id)}?${MINOR}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (!res.ok) throw new Error(`QuickBooks ${res.status}: ${await res.text()}`);
      return res.json();
    },
  },
  {
    name: "qbo_list_customers",
    description: "List customers.",
    input_schema: { type: "object", properties: { limit: { type: "number" } } },
    write: false,
    run: async (input: { limit?: number }, ctx: Ctx) =>
      query(`select * from Customer maxresults ${limit(input.limit)}`, ctx),
  },
  {
    name: "qbo_create_customer",
    description: "Create a customer. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        display_name: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
      },
      required: ["display_name"],
    },
    write: true,
    run: async (input: { display_name: string; email?: string; phone?: string }, ctx: Ctx) =>
      write(
        "customer",
        {
          DisplayName: input.display_name,
          ...(input.email ? { PrimaryEmailAddr: { Address: input.email } } : {}),
          ...(input.phone ? { PrimaryPhone: { FreeFormNumber: input.phone } } : {}),
        },
        ctx,
      ),
  },
  {
    name: "qbo_create_invoice",
    description: "Create an invoice for an existing customer. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "string", description: "QuickBooks customer id." },
        lines: {
          type: "array",
          description: "Line items.",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              amount: { type: "number" },
              item_id: { type: "string", description: "Optional QuickBooks item id; omit for a free-text line." },
            },
            required: ["description", "amount"],
          },
        },
      },
      required: ["customer_id", "lines"],
    },
    write: true,
    run: async (
      input: { customer_id: string; lines: { description: string; amount: number; item_id?: string }[] },
      ctx: Ctx,
    ) =>
      write(
        "invoice",
        {
          CustomerRef: { value: input.customer_id },
          Line: input.lines.map((l) => ({
            DetailType: "SalesItemLineDetail",
            Amount: l.amount,
            Description: l.description,
            SalesItemLineDetail: {
              ...(l.item_id ? { ItemRef: { value: l.item_id } } : {}),
              Qty: 1,
              UnitPrice: l.amount,
            },
          })),
        },
        ctx,
      ),
  },
];
