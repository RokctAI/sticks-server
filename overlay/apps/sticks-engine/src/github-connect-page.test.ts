import { describe, expect, it } from "vitest";
import { signState } from "./github-app.js";
import { askPage, connectedPage, readOffer, signOffer } from "./github-connect-page.js";

// The page that asks before GitHub is connected to a business (agent queue item 611). All names are made up.
const LIST = [{ id: "5", account: "acme" }, { id: "6", account: "acme-labs" }];

describe("connecting GitHub asks whose business it is for", () => {
  it("what the person was asked about comes back whole, for a quarter of an hour", () => {
    const now = Date.parse("2027-01-02T12:00:00Z");
    const offer = signOffer("org_1", LIST, "secret", now);
    expect(readOffer(offer, "secret", now + 14 * 60_000)).toEqual({ org: "org_1", list: LIST });
    expect(readOffer(offer, "secret", now + 16 * 60_000)).toBeUndefined();
    expect(readOffer(offer, "other", now)).toBeUndefined();
  });

  it("nobody can change it, and a link's own signature is no yes", () => {
    const offer = signOffer("org_1", LIST, "secret");
    const mac = offer.split(".")[1]!;
    const other = Buffer.from(JSON.stringify({ org: "org_2", list: [["5", "acme"]], until: 9_999_999_999 })).toString("base64url");
    for (const bad of [`${other}.${mac}`, `${other}.`, other, "", ".", `${offer}.x`, signState({ org: "org_1", by: "x" }, "secret")]) expect(readOffer(bad, "secret"), bad).toBeUndefined();
  });

  it("names the business, who made the link and each account, as letters only", () => {
    const html = askPage("Acme \u202Eevil <b>& Co", "ben@acme.example", [{ id: "5", account: `"><script>` }], "a.b");
    expect(html).toContain("<h1>Connect your GitHub to Acme evil &#60;b&#62;&#38; Co?</h1>");
    expect(html).toContain("<b>ben@acme.example</b> made this link.");
    expect(html).toContain("&#34;&#62;&#60;script&#62;");
    expect(html).not.toMatch(/<script|\u202E|https?:/);
    // A long name doesn't push the question away.
    expect(askPage("A".repeat(500), "", LIST, "a.b")).not.toContain("A".repeat(81));
    expect(askPage("Acme", "Administrator", LIST, "a.b")).not.toContain("made this link");
    expect(connectedPage("", [""])).toContain("your business");
  });
});
