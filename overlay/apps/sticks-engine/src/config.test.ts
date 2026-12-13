import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseUrlWithPassword, readSecret, RUNTIME_LOGIN, runtimeDatabaseUrl } from "./config.js";

describe("secrets from files", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sticks-secrets-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a secret file and trims the trailing newline", async () => {
    await writeFile(join(dir, "db_password"), "s3cret-value\n");
    expect(readSecret("db_password", dir)).toBe("s3cret-value");
  });

  it("refuses a missing secret and names the file, not a value", () => {
    expect(() => readSecret("content_key", dir)).toThrow("secret content_key is missing");
  });

  it("refuses an empty secret", async () => {
    await writeFile(join(dir, "content_key"), "  \n");
    expect(() => readSecret("content_key", dir)).toThrow("secret content_key is empty");
  });
});

describe("database URL", () => {
  it("adds the password from the secret and keeps login, host and database", () => {
    const url = databaseUrlWithPassword("postgresql://t_8f3k@db.internal:5432/t_8f3k", "p@ss/word");
    const parsed = new URL(url);
    expect(parsed.username).toBe("t_8f3k");
    expect(decodeURIComponent(parsed.password)).toBe("p@ss/word");
    expect(parsed.host).toBe("db.internal:5432");
    expect(parsed.pathname).toBe("/t_8f3k");
  });

  it("refuses a base URL that already carries a password", () => {
    expect(() => databaseUrlWithPassword("postgresql://u:pw@h/db", "x")).toThrow(
      "must not contain a password",
    );
  });

  it("refuses a base URL with no login", () => {
    expect(() => databaseUrlWithPassword("postgresql://h/db", "x")).toThrow("needs the tenant login");
  });

  it("refuses another schema (the engine keeps public)", () => {
    expect(() =>
      databaseUrlWithPassword("postgresql://u@h/db?schema=pulsar", "x"),
    ).toThrow("default public schema");
    expect(() =>
      databaseUrlWithPassword("postgresql://u@h/db?search_path=pulsar", "x"),
    ).toThrow("default public schema");
  });
});

describe("the engine's API runs on a runtime login, not the owner (stability check 2026-12-13)", () => {
  it("provisions only its runtime login and starts upstream on it", async () => {
    const source = await readFile(new URL("./engine.ts", import.meta.url), "utf8");
    // The one shared engine has its own Postgres (Ray 2026-12-07), so the old "never create roles" rule for a
    // shared tenant Postgres no longer holds; upstream's provisioning makes the one runtime login, nothing else.
    expect(source).toMatch(/provisionRuntimeRole\(databaseUrl, runtimeUrl\)/);
    expect(source).toMatch(/databaseUrl: runtimeUrl/);
    expect(source).not.toMatch(/migrateJobQueue|CREATE ROLE|GRANT /);
    expect(source).toContain("deployMigrations");
  });
});

describe("runtimeDatabaseUrl", () => {
  it("keeps host and database, swaps the login, and derives a stable password", () => {
    const owner = "postgresql://postgres:s3cret@postgres:5432/sticks_shared";
    const a = new URL(runtimeDatabaseUrl(owner));
    expect(a.username).toBe(RUNTIME_LOGIN);
    expect(a.host).toBe("postgres:5432");
    expect(a.pathname).toBe("/sticks_shared");
    expect(a.password).toMatch(/^[0-9a-f]{64}$/);
    expect(a.password).not.toContain("s3cret");
    expect(runtimeDatabaseUrl(owner)).toBe(runtimeDatabaseUrl(owner));
    expect(new URL(runtimeDatabaseUrl(owner.replace("s3cret", "other"))).password).not.toBe(a.password);
  });

  it("refuses an owner URL without a password", () => {
    expect(() => runtimeDatabaseUrl("postgresql://postgres@h/db")).toThrow("needs its password");
  });
});
