import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gatewayHeaders,
  gatewayUrlFor,
  providerKeysInEnv,
  readGatewayKey,
  gatewayKeyName,
  checkBuilderKey,
  throughGateway,
} from "./gateway.js";

const KEY = "gw-test-key-0001";

describe("gateway URLs and headers (spec 4.4, brief task 13)", () => {
  it("builds one base URL per provider, with no double slash", () => {
    expect(gatewayUrlFor("https://gateway.example/", "anthropic")).toBe("https://gateway.example/anthropic");
    expect(gatewayUrlFor("http://127.0.0.1:9000///", "openai")).toBe("http://127.0.0.1:9000/openai");
  });

  it("refuses a provider id that is not a plain name, and a non-http gateway", () => {
    expect(() => gatewayUrlFor("https://g", "../admin")).toThrow("not a provider id");
    expect(() => gatewayUrlFor("https://g", "Anthropic")).toThrow("not a provider id");
    expect(() => gatewayUrlFor("ftp://g", "anthropic")).toThrow("http(s)");
  });

  it("sends the gateway key in each provider's own header", () => {
    expect(gatewayHeaders("anthropic", KEY)).toEqual({ "x-api-key": KEY });
    expect(gatewayHeaders("openai", KEY)).toEqual({ authorization: `Bearer ${KEY}` });
  });

  it("refuses a provider with no settled header, and an empty key", () => {
    expect(() => gatewayHeaders("unknown-vendor", KEY)).toThrow("no auth header");
    expect(() => gatewayHeaders("openai", "")).toThrow("empty");
  });

  it("reads the gateway key from /run/secrets/gateway_key (a folder for tests)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sticks-gw-"));
    try {
      await writeFile(join(dir, "gateway_key"), `${KEY}\n`);
      expect(readGatewayKey(dir)).toBe(KEY);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("no provider key in the engine's environment (brief task 13)", () => {
  it("an unset or empty provider key does not count", () => {
    expect(providerKeysInEnv({ OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "   " })).toEqual([]);
  });

  it("a provider key set in the environment is named, so startup can refuse it", () => {
    expect(providerKeysInEnv({ OPENAI_API_KEY: "sk-real-looking", PATH: "/bin" })).toEqual(["OPENAI_API_KEY"]);
  });

  it("ANY *_API_KEY variable is refused, not only the names the engine knows", () => {
    expect(
      providerKeysInEnv({ SOME_NEW_PROVIDER_API_KEY: "x", MISTRAL_API_KEY: "y", PATH: "/bin" }),
    ).toEqual(["MISTRAL_API_KEY", "SOME_NEW_PROVIDER_API_KEY"]);
  });

  it("names that only contain the words are not provider keys", () => {
    expect(providerKeysInEnv({ API_KEY_HINT: "x", OPENAI_API_KEY_FILE: "/run/secrets/k", GATEWAY_KEY: "x" })).toEqual(
      [],
    );
  });
});

describe("catalogue entries point at the gateway (brief task 13)", () => {
  it("each model's base URL becomes the gateway prefix for its own provider; other fields are kept", () => {
    const model = { id: "claude", provider: "anthropic", baseUrl: "https://api.anthropic.com", api: "anthropic-messages" };
    expect(throughGateway(model, "https://gw.example")).toEqual({
      ...model,
      baseUrl: "https://gw.example/anthropic",
    });
  });

  it("a provider id that is not a plain name is refused", () => {
    expect(() => throughGateway({ provider: "Bad Name", baseUrl: "x" }, "https://gw.example")).toThrow(
      "not a provider id",
    );
  });
});

/**
 * A small fake of the gateway (spec 4.4): a pass-through under one path per provider. It checks the
 * prefix and the gateway key in the provider's header, answers a canned reply, streams one, and
 * refuses a key it does not know (401) or a tenant over its ceiling (402).
 */
describe("against a fake gateway", () => {
  let server: Server;
  let base: string;
  let ceilingExceeded = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://gw");
      const path = url.pathname;
      const provider = path.split("/")[1];
      const expected = provider === "anthropic" ? req.headers["x-api-key"] : req.headers.authorization;
      const ok = provider === "anthropic" ? expected === KEY : expected === `Bearer ${KEY}`;
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad_key" }));
        return;
      }
      if (ceilingExceeded) {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "over_ceiling" }));
        return;
      }
      if (provider === "anthropic" && path === "/anthropic/v1/messages") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "message", content: [{ type: "text", text: "canned" }] }));
        return;
      }
      if (provider === "openai" && path === "/openai/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"he"}}]}\n\n');
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    server.close();
  });

  it("a messages call reaches the provider's prefix with the gateway key in its header", async () => {
    const response = await fetch(`${gatewayUrlFor(base, "anthropic")}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...gatewayHeaders("anthropic", KEY) },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ type: "message" });
  });

  it("a streamed chat call returns the provider's own stream", async () => {
    const response = await fetch(`${gatewayUrlFor(base, "openai")}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...gatewayHeaders("openai", KEY) },
      body: JSON.stringify({ model: "m", stream: true, messages: [] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(await response.text()).toContain("[DONE]");
  });

  it("an unknown key is refused with 401", async () => {
    const response = await fetch(`${gatewayUrlFor(base, "anthropic")}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "not-a-key" },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  it("a tenant over its ceiling is refused with 402", async () => {
    ceilingExceeded = true;
    try {
      const response = await fetch(`${gatewayUrlFor(base, "openai")}/v1/chat/completions`, {
        method: "POST",
        headers: gatewayHeaders("openai", KEY),
        body: "{}",
      });
      expect(response.status).toBe(402);
    } finally {
      ceilingExceeded = false;
    }
  });
});

describe("hub builder key (Ray 2026-12-06: Sticks improve Sticks on a hub-only key)", () => {
  it("the builder engine spends builder_gateway_key and never gateway_key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sticks-gw-"));
    try {
      await writeFile(join(dir, "gateway_key"), "platform\n");
      await writeFile(join(dir, "builder_gateway_key"), "builder\n");
      expect(readGatewayKey(dir, { STICKS_BUILDER: "1" })).toBe("builder");
      expect(readGatewayKey(dir, {})).toBe("platform");
      await rm(join(dir, "builder_gateway_key"));
      expect(() => readGatewayKey(dir, { STICKS_BUILDER: "1" })).toThrow("builder_gateway_key");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a builder engine with no key does not start; other engines refuse the key", () => {
    expect(gatewayKeyName({ STICKS_BUILDER: "1" })).toBe("builder_gateway_key");
    expect(gatewayKeyName({})).toBe("gateway_key");
    expect(() => checkBuilderKey({ STICKS_BUILDER: "1" }, () => false)).toThrow("building is off");
    expect(() => checkBuilderKey({ STICKS_BUILDER: "1" }, (n) => n === "builder_gateway_key")).not.toThrow();
    expect(() => checkBuilderKey({}, (n) => n === "builder_gateway_key")).toThrow("only for the hub builder");
    expect(() => checkBuilderKey({}, () => false)).not.toThrow();
  });
});
