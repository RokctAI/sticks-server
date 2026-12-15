import { describe, expect, it } from "vitest";
import { MESSAGE_EDITS_GRANT_SQL, MESSAGE_EDITS_TABLE_SQL } from "./message-edits-table.js";

describe("corrected-reply audit table", () => {
  it("is created by the owner login with the columns the correction writes", () => {
    expect(MESSAGE_EDITS_TABLE_SQL).toMatch(/^CREATE TABLE IF NOT EXISTS sticks_message_edits \(/);
    for (const col of ["message_id", "thread_id", "bot_id", "original_blocks", "what_changed", "edited_at"]) {
      expect(MESSAGE_EDITS_TABLE_SQL).toContain(col);
    }
  });

  it("grants the runtime role only when it exists", () => {
    expect(MESSAGE_EDITS_GRANT_SQL).toContain("IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app')");
    expect(MESSAGE_EDITS_GRANT_SQL).toContain("GRANT SELECT, INSERT ON sticks_message_edits TO rakazo_app");
  });
});
