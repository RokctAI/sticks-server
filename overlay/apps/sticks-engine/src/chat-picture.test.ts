import { describe, expect, it } from "vitest";
import { shows } from "./chat-picture.js";

describe("a picture that stands in a chat (chat-picture.ts; the rest on a database in linkedin-db.test.ts)", () => {
  it("is one a message shows, as a picture or a file, and nothing that only names it", () => {
    for (const kind of ["image", "file"]) expect(shows([{ kind: "text", text: "Here" }, { kind, artifactId: "a1" }], "a1")).toBe(true);
    for (const blocks of [undefined, null, "a1", [], [null], [{ kind: "text", text: "a1" }], [{ kind: "app", artifactId: "a1" }], [{ kind: "ask", picture: { artifactId: "a1" } }], [{ kind: "image", artifactId: "a2" }]]) expect(shows(blocks, "a1")).toBe(false);
  });
});
