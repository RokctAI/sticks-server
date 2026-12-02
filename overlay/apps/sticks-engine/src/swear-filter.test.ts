import { describe, expect, it } from "vitest";
import { cleanOutgoing, stripSwearing } from "./swear-filter.js";
import { emailGatewayRequest } from "./email-plugin.js";

describe("outgoing swear filter", () => {
  it("strips swear words and tidies spacing", () => {
    expect(stripSwearing("Sorry, the damn order is late.")).toBe("Sorry, the order is late.");
    expect(stripSwearing("This is shit!")).toBe("This is!");
    expect(stripSwearing("F*CK this, the parcel is here")).toBe("this, the parcel is here");
    expect(stripSwearing("Ag, jou ma se poes, it broke")).toBe("Ag, it broke");
  });

  it("leaves clean text and lookalike words alone", () => {
    const clean = "Your class starts at 9.\nScunthorpe shipment: assessed and passed.";
    expect(stripSwearing(clean)).toBe(clean);
  });

  it("cleans only the named string fields", () => {
    expect(cleanOutgoing({ body: "kak service", to: "shit@x.co", n: 1 }, ["body"])).toEqual({ body: "service", to: "shit@x.co", n: 1 });
  });

  it("cleans a sent email's subject and body but not the address", () => {
    const r = emailGatewayRequest("send", "POST", new URLSearchParams(), { to: "a@b.co", subject: "Damn delay", body: "The fucking courier is late." });
    expect(r.payload).toEqual({ to: "a@b.co", subject: "delay", body: "The courier is late." });
  });

  it("does not touch reads or searches", () => {
    expect(emailGatewayRequest("search", "GET", new URLSearchParams({ query: "shit" }), {}).payload).toEqual({ query: "shit" });
  });
});
