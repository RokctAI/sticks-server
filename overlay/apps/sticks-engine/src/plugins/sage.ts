// Sticks side for Sage Accounting (South Africa). Every tool calls a Pulsar cmd
// (api.connectors.sage.*) through ctx.pulsar.call. Pulsar holds the Sage login and
// company; the Stick never sees the password.
//
// ASSUMPTION: the Sticks engine provides ctx.pulsar.call(cmd, args). Not verified
// against the engine in this repo.
type Ctx = {
  connection: Record<string, unknown>;
  pulsar?: { call: (cmd: string, args: Record<string, unknown>) => Promise<unknown> };
};

async function sage(cmd: string, args: Record<string, unknown>, ctx: Ctx): Promise<unknown> {
  if (!ctx.pulsar) throw new Error("Sage tools need the Pulsar bridge");
  const out = (await ctx.pulsar.call(`api.connectors.sage.${cmd}`, args)) as { status?: string; message?: string };
  if (out?.status === "error") throw new Error(out.message ?? "Sage error");
  return out;
}

const limit = (n: number | undefined) => Math.min(Math.max(n ?? 20, 1), 100);

export const tools = [
  {
    name: "sage_list_customers",
    description: "List Sage customers, optionally filtered by name.",
    input_schema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } } },
    write: false,
    run: async (input: { query?: string; limit?: number }, ctx: Ctx) =>
      sage("customers", { query: input.query, limit: limit(input.limit) }, ctx),
  },
  {
    name: "sage_list_suppliers",
    description: "List Sage suppliers, optionally filtered by name.",
    input_schema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } } },
    write: false,
    run: async (input: { query?: string; limit?: number }, ctx: Ctx) =>
      sage("suppliers", { query: input.query, limit: limit(input.limit) }, ctx),
  },
  {
    name: "sage_list_items",
    description: "List Sage products and services, optionally filtered by description.",
    input_schema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } } },
    write: false,
    run: async (input: { query?: string; limit?: number }, ctx: Ctx) =>
      sage("items", { query: input.query, limit: limit(input.limit) }, ctx),
  },
  {
    name: "sage_list_invoices",
    description: "List sales invoices, newest first. Filter by customer name, customer id, or unpaid only.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Customer name contains." },
        customer_id: { type: "number" },
        unpaid_only: { type: "boolean" },
        limit: { type: "number" },
      },
    },
    write: false,
    run: async (
      input: { query?: string; customer_id?: number; unpaid_only?: boolean; limit?: number },
      ctx: Ctx,
    ) =>
      sage(
        "invoices",
        {
          query: input.query,
          customer_id: input.customer_id,
          unpaid_only: input.unpaid_only ? 1 : 0,
          limit: limit(input.limit),
        },
        ctx,
      ),
  },
  {
    name: "sage_get_invoice",
    description: "Get one sales invoice by its Sage id.",
    input_schema: { type: "object", properties: { invoice_id: { type: "number" } }, required: ["invoice_id"] },
    write: false,
    run: async (input: { invoice_id: number }, ctx: Ctx) => sage("invoice", { invoice_id: input.invoice_id }, ctx),
  },
  {
    name: "sage_create_customer",
    description: "Create a Sage customer. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        email: { type: "string" },
        mobile: { type: "string" },
        tax_reference: { type: "string" },
      },
      required: ["name"],
    },
    write: true,
    run: async (input: { name: string; email?: string; mobile?: string; tax_reference?: string }, ctx: Ctx) =>
      sage("create_customer", input, ctx),
  },
  {
    name: "sage_create_invoice",
    description: "Create a sales invoice for a Sage customer. Not emailed from here. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "number" },
        lines: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              quantity: { type: "number" },
              unit_price: { type: "number" },
              item_id: { type: "number", description: "Optional Sage item id." },
              tax_type_id: { type: "number" },
            },
            required: ["description", "unit_price"],
          },
        },
        date: { type: "string", description: "YYYY-MM-DD" },
        due_date: { type: "string", description: "YYYY-MM-DD" },
        reference: { type: "string" },
        message: { type: "string" },
      },
      required: ["customer_id", "lines"],
    },
    write: true,
    run: async (
      input: {
        customer_id: number;
        lines: unknown[];
        date?: string;
        due_date?: string;
        reference?: string;
        message?: string;
      },
      ctx: Ctx,
    ) =>
      sage(
        "create_invoice",
        {
          customer_id: input.customer_id,
          lines: input.lines,
          date: input.date,
          due_date: input.due_date,
          reference: input.reference,
          message: input.message,
        },
        ctx,
      ),
  },
];
