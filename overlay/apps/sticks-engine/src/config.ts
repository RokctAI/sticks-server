// Settings for the one-process engine (spec 4.2, 4.3, 8.2, 8.3).
// Secrets come only from files under /run/secrets/; nothing secret is read from the environment.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SECRETS_DIR = "/run/secrets";

/** Reads one secret file, trimmed. The error names the file, never its value. */
export function readSecret(name: string, dir: string = SECRETS_DIR): string {
  let raw: string;
  try {
    raw = readFileSync(join(dir, name), "utf8");
  } catch {
    throw new Error(`secret ${name} is missing from ${dir}`);
  }
  const value = raw.trim();
  if (!value) throw new Error(`secret ${name} is empty`);
  return value;
}

/**
 * The tenant's database URL: the base (login, host, database, no password) from the environment,
 * with the password from /run/secrets/db_password. A base that already carries a password, or
 * that asks for another schema, is refused (spec 4.3: the engine keeps the default public schema).
 */
export function databaseUrlWithPassword(base: string, password: string): string {
  const url = new URL(base);
  if (url.password) throw new Error("STICKS_DATABASE_URL must not contain a password");
  if (!url.username) throw new Error("STICKS_DATABASE_URL needs the tenant login");
  if (url.searchParams.has("schema") || url.searchParams.has("search_path")) {
    throw new Error("the engine keeps the default public schema; remove schema and search_path");
  }
  url.password = password;
  return url.toString();
}

/** The login the engine's API runs on: a member of rakazo_app, no superuser, obeys row-level security. */
export const RUNTIME_LOGIN = "sticks_engine";

/**
 * The runtime login's URL, made from the owner's: same host and database, login RUNTIME_LOGIN, and a password
 * derived from the owner's password (HMAC), so no new secret is needed and a changed db_password rotates it too.
 */
export function runtimeDatabaseUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  if (!url.password) throw new Error("the owner database URL needs its password");
  const password = createHmac("sha256", decodeURIComponent(url.password)).update("sticks engine runtime login").digest("hex");
  url.username = RUNTIME_LOGIN;
  url.password = password;
  return url.toString();
}
