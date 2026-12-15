import { describe, expect, it } from "vitest";
import { grantMessageEditsToRuntime, MESSAGE_EDITS_GRANT_SQL, MESSAGE_EDITS_TABLE_SQL } from "./message-edits-table.js";

describe("corrected-reply audit table", () => {
  it("is created by the owner login with the columns the correction writes", () => {
    expect(MESSAGE_EDITS_TABLE_SQL).toMatch(/^CREATE TABLE IF NOT EXISTS sticks_message_edits \(/);
    for (const col of ["message_id", "thread_id", "bot_id", "original_blocks", "what_changed", "edited_at"]) {
      expect(MESSAGE_EDITS_TABLE_SQL).toContain(col);
    }
  });

  it("grants the runtime role only when it exists", async () => {
    const seen: string[] = [];
    const run = async (text: string) => {
      seen.push(text);
      return text.includes("pg_roles") ? [] : [];
    };
    await grantMessageEditsToRuntime(run);
    expect(seen).toHaveLength(1);
    const withRole = async (text: string) => {
      seen.push(text);
      return text.includes("pg_roles") ? [{ n: 1 }] : [];
    };
    seen.length = 0;
    await grantMessageEditsToRuntime(withRole);
    expect(seen).toEqual([expect.stringContaining("pg_roles"), MESSAGE_EDITS_GRANT_SQL]);
  });
});
