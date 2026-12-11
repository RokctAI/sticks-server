// Sticks side for WhatsApp. Sends through the shared hub number.
// Platform keys come from the engine environment, never from the tenant.
type Ctx = { connection: Record<string, unknown> };

async function send(body: Record<string, unknown>, ctx: Ctx): Promise<unknown> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN ?? "";
  const phoneId = String(ctx.connection.phone_number_id ?? process.env.WHATSAPP_PHONE_NUMBER_ID ?? "");
  if (!token || !phoneId) throw new Error("WhatsApp is not configured");
  const res = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
  });
  if (!res.ok) throw new Error(`WhatsApp ${res.status}: ${await res.text()}`);
  return { sent: true, ...((await res.json()) as object) };
}

export const tools = [
  {
    name: "whatsapp_send_text",
    description:
      "Send a WhatsApp text message to a phone number. Only works inside the 24-hour customer window; otherwise use whatsapp_send_template. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient number in international format, digits only." },
        text: { type: "string" },
      },
      required: ["to", "text"],
    },
    write: true,
    run: async (input: { to: string; text: string }, ctx: Ctx) =>
      send({ to: input.to, type: "text", text: { body: input.text } }, ctx),
  },
  {
    name: "whatsapp_send_template",
    description:
      "Send an approved WhatsApp message template. Required to contact a customer outside the 24-hour window. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient number in international format, digits only." },
        template: { type: "string", description: "Approved template name." },
        language: { type: "string", description: "Template language code, e.g. en_US." },
        variables: {
          type: "array",
          items: { type: "string" },
          description: "Body variables in template order.",
        },
      },
      required: ["to", "template", "language"],
    },
    write: true,
    run: async (
      input: { to: string; template: string; language: string; variables?: string[] },
      ctx: Ctx,
    ) =>
      send(
        {
          to: input.to,
          type: "template",
          template: {
            name: input.template,
            language: { code: input.language },
            ...(input.variables?.length
              ? { components: [{ type: "body", parameters: input.variables.map((text) => ({ type: "text", text })) }] }
              : {}),
          },
        },
        ctx,
      ),
  },
  {
    // Hermes v1.0.0 idea ("deliverable mode"): a chart or a report arrives as a real file in the chat, not a link.
    name: "whatsapp_send_file",
    description:
      "Send a file you made (a chart, a PDF, a spreadsheet) as a real WhatsApp attachment, not a link. link is an https address WhatsApp can download. Pictures show inline; other files arrive as documents with their file name. Only inside the 24-hour customer window. Needs owner approval.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient number in international format, digits only." },
        link: { type: "string", description: "https address of the file" },
        filename: { type: "string", description: "Name shown for a document, like Report.pdf" },
        caption: { type: "string" },
      },
      required: ["to", "link"],
    },
    write: true,
    run: async (input: { to: string; link: string; filename?: string; caption?: string }, ctx: Ctx) => {
      if (!/^https:\/\//.test(input.link)) throw new Error("link must be an https address");
      const name = input.filename || decodeURIComponent(new URL(input.link).pathname.split("/").pop() || "file");
      const image = /\.(png|jpe?g|webp)$/i.test(name);
      const media: Record<string, unknown> = { link: input.link, ...(input.caption ? { caption: input.caption } : {}) };
      if (!image) media.filename = name;
      return send({ to: input.to, type: image ? "image" : "document", [image ? "image" : "document"]: media }, ctx);
    },
  },
];
