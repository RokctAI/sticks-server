// Model and speech calls go through the model gateway (spec 4.4, 8.3; brief task 13). The engine holds
// no provider key: it sends its gateway key where the provider's own key would go, under the
// gateway's path for that provider. The contract is in docs/gateway-protocol.md.
import { readSecret, SECRETS_DIR } from "./config.js";

/** Auth header per provider. Only providers whose header is settled are listed (see the doc). */
export const PROVIDER_AUTH: Readonly<Record<string, "x-api-key" | "bearer">> = {
  anthropic: "x-api-key",
  openai: "bearer",
  groq: "bearer",
};

/**
 * Any environment variable named like a provider key (`*_API_KEY`). The engine refuses to start if one
 * is set to a non-empty value (startEngine), so a provider key cannot reach a tenant through its
 * environment. The rule is the name pattern, not a fixed list, so a new provider is covered too.
 */
export const PROVIDER_KEY_ENV_PATTERN = /_API_KEY$/;

const PROVIDER_ID = /^[a-z][a-z0-9-]*$/;

/** The base URL for one provider: `${gateway}/<provider>`, with no trailing slash. */
export function gatewayUrlFor(gatewayUrl: string, provider: string): string {
  if (!PROVIDER_ID.test(provider)) throw new Error(`not a provider id: ${provider}`);
  const base = gatewayUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("STICKS_GATEWAY_URL must be an http(s) URL");
  return `${base}/${provider}`;
}

/** The auth headers for one provider, carrying the gateway key in the provider's own header. */
export function gatewayHeaders(provider: string, gatewayKey: string): Record<string, string> {
  const style = Object.prototype.hasOwnProperty.call(PROVIDER_AUTH, provider) ? PROVIDER_AUTH[provider] : undefined;
  if (!style) throw new Error(`no auth header is settled for provider ${provider}`);
  if (!gatewayKey) throw new Error("the gateway key is empty");
  return style === "x-api-key" ? { "x-api-key": gatewayKey } : { authorization: `Bearer ${gatewayKey}` };
}

/**
 * Hub builder (Ray 2026-12-06): Sticks that improve Sticks run on the hub, in an engine started with
 * STICKS_BUILDER=1. That engine spends only the hub-only key, /run/secrets/builder_gateway_key, and never
 * falls back to gateway_key, so builder work cannot use up the key the rest of the platform relies on.
 * The key is optional: with no builder key, the builder engine does not start and building is off.
 */
export const BUILDER_KEY = "builder_gateway_key";

export function isBuilder(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): boolean {
  return (env.STICKS_BUILDER ?? "").trim() === "1";
}

/** The secret file this engine's model calls spend: builder_gateway_key on the hub builder, else gateway_key. */
export function gatewayKeyName(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
  return isBuilder(env) ? BUILDER_KEY : "gateway_key";
}

/** The gateway key this engine spends (or a folder given for tests). */
export function readGatewayKey(secretsDir: string = SECRETS_DIR, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
  return readSecret(gatewayKeyName(env), secretsDir);
}

/**
 * Start-up check for the builder key. A builder engine without its key refuses to start (building is off).
 * Any other engine refuses to start if the builder key is in its secrets folder, so the hub-only key can
 * never reach a tenant's engine.
 */
export function checkBuilderKey(env: NodeJS.ProcessEnv | Record<string, string | undefined>, hasSecret: (name: string) => boolean): void {
  if (isBuilder(env)) {
    if (!hasSecret(BUILDER_KEY)) throw new Error(`STICKS_BUILDER=1 needs ${BUILDER_KEY}; without it building is off`);
  } else if (hasSecret(BUILDER_KEY)) {
    throw new Error(`${BUILDER_KEY} is only for the hub builder engine (STICKS_BUILDER=1); remove it from this engine`);
  }
}

/** The provider key variables (any `*_API_KEY`) set to a non-empty value. Empty values do not count. */
export function providerKeysInEnv(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => PROVIDER_KEY_ENV_PATTERN.test(name) && (env[name] ?? "").trim() !== "")
    .sort();
}

/**
 * A catalogue entry pointed at the gateway: its base URL becomes `${gateway}/<its provider>`. Every other
 * field is kept as it is. Works on any model shape with `provider` and `baseUrl` (pi-ai's Model type).
 */
export function throughGateway<T extends { provider: string; baseUrl: string }>(model: T, gatewayUrl: string): T {
  return { ...model, baseUrl: gatewayUrlFor(gatewayUrl, model.provider) };
}
