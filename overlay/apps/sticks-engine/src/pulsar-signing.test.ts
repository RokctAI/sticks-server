import { describe, expect, it } from "vitest";
import {
  requesterHeaders,
  requesterSignature,
  requesterValue,
  signSiteCall,
  siteSignature,
  siteSigningKey,
  stickUserName,
} from "./pulsar-signing.js";

// Vectors computed with Pulsar's own Python code (core pulsar/stick_accounts.requester_signature,
// pulsar/engine_socket.site_key and engine_socket.sign) for the secret "testsecret".
const SECRET = "testsecret";

describe("requester signature (X-Requested-By-Signature)", () => {
  it("matches Pulsar's vector, lower-casing and trimming the requester", () => {
    expect(requesterSignature(SECRET, "abc@sticks.local", "Ann.Smith@Example.com ", 1767000000)).toBe(
      "t=1767000000,v1=80e542ce11b3c0e9bdab20bdb73bb7681bbcccae6988f7ec6fe96a6b1e480278",
    );
  });

  it("names the Stick by its Pulsar user name", () => {
    expect(stickUserName("abc")).toBe("abc@sticks.local");
  });

  it("sends the requester and its signature together, trimmed and at most 140 characters", () => {
    const long = `${"a".repeat(150)}`;
    const headers = requesterHeaders(SECRET, "abc", `  Ann.Smith@Example.com  `, 1767000000_000);
    expect(headers).toEqual({
      "x-requested-by": "Ann.Smith@Example.com",
      "x-requested-by-signature": requesterSignature(SECRET, "abc@sticks.local", "Ann.Smith@Example.com", 1767000000),
    });
    expect(requesterValue(long)).toHaveLength(140);
  });

  it("sends nothing when nobody asked, so Pulsar treats the Stick as acting on its own", () => {
    expect(requesterHeaders(SECRET, "abc", undefined)).toEqual({});
    expect(requesterHeaders(SECRET, "abc", "   ")).toEqual({});
  });

  it("changes with the secret, the Stick and the requester", () => {
    const base = requesterSignature(SECRET, "abc@sticks.local", "ann@x.com", 1767000000);
    expect(requesterSignature("other", "abc@sticks.local", "ann@x.com", 1767000000)).not.toBe(base);
    expect(requesterSignature(SECRET, "xyz@sticks.local", "ann@x.com", 1767000000)).not.toBe(base);
    expect(requesterSignature(SECRET, "abc@sticks.local", "bob@x.com", 1767000000)).not.toBe(base);
  });
});

describe("site signature (X-Sticks-Signature)", () => {
  it("derives the per-site key exactly as Pulsar does", () => {
    expect(siteSigningKey(SECRET, "acme-site")).toBe("ec9a46661ce9441f179c47a6a268af76330b8f922464c758d1895f06768b64c7");
  });

  it("matches Pulsar's vector for a fixed body, time and nonce", () => {
    expect(siteSignature(SECRET, "acme-site", "/engram/remember", '{"a":1}', 1767000000, "abcdef012345")).toBe(
      "t=1767000000,n=abcdef012345,v1=c1d8e6e25a741aea99e04b25e999fae5b294aba408caf4fdac25e946a949e9af",
    );
  });

  it("signs the exact body bytes, the path and the site (lower case)", () => {
    const base = siteSignature(SECRET, "acme-site", "/engram/remember", '{"a":1}', 1767000000, "abcdef012345");
    expect(siteSignature(SECRET, "acme-site", "/credits/balance", '{"a":1}', 1767000000, "abcdef012345")).not.toBe(base);
    expect(siteSignature(SECRET, "acme-site", "/engram/remember", '{"a": 1}', 1767000000, "abcdef012345")).not.toBe(base);
    expect(siteSignature(SECRET, "other-site", "/engram/remember", '{"a":1}', 1767000000, "abcdef012345")).not.toBe(base);
    expect(siteSignature(SECRET, "ACME-site", "/engram/remember", '{"a":1}', 1767000000, "abcdef012345")).toBe(base);
  });

  it("gives a fresh nonce and the current time on each call", () => {
    const a = signSiteCall(SECRET, "acme-site", "/storage/quota", "{}", 1767000000_000);
    const b = signSiteCall(SECRET, "acme-site", "/storage/quota", "{}", 1767000000_000);
    expect(a).toMatch(/^t=1767000000,n=[0-9a-f]{24},v1=[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});
