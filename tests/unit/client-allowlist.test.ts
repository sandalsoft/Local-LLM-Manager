/**
 * CONST-PRIV-001: loopback + 10.0.0.0/8 client allowlist and Host checks
 */
import { describe, expect, it } from "vitest";
import type { LocalModelSystem } from "../../contracts/index.js";
import { createHttpApp } from "../../src/server/app.js";
import {
  DEFAULT_ALLOWED_CIDRS,
  hostnameFromHostHeader,
  isAllowedHostHeader,
  isIpInCidr,
  isRemoteAddressAllowed,
  normalizeRemoteAddress,
  parseAllowedCidrs,
  parseAllowedHosts,
} from "../../src/server/security/client-allowlist.js";

const defaultCidrs = [...DEFAULT_ALLOWED_CIDRS];

describe("client allowlist CIDR matching", () => {
  it("parses ALLOWED_CIDRS with the documented default", () => {
    expect(parseAllowedCidrs(undefined)).toEqual(["127.0.0.0/8", "::1", "10.0.0.0/8"]);
    expect(parseAllowedCidrs("  ")).toEqual(["127.0.0.0/8", "::1", "10.0.0.0/8"]);
    expect(parseAllowedCidrs("10.0.0.0/8, 192.168.0.0/16")).toEqual([
      "10.0.0.0/8",
      "192.168.0.0/16",
    ]);
  });

  it("always keeps localhost in ALLOWED_HOSTS", () => {
    expect(parseAllowedHosts(undefined)).toEqual(["localhost"]);
    expect(parseAllowedHosts("thor.local")).toEqual(["thor.local", "localhost"]);
  });

  it("unwraps IPv4-mapped IPv6 and zone identifiers", () => {
    expect(normalizeRemoteAddress("::ffff:10.0.10.69")).toBe("10.0.10.69");
    expect(normalizeRemoteAddress("::FFFF:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeRemoteAddress("[::1]")).toBe("::1");
    expect(normalizeRemoteAddress("fe80::1%lo0")).toBe("fe80::1");
  });

  it("allows loopback and 10.0.0.0/8, including IPv4-mapped forms", () => {
    const allowed = [
      "127.0.0.1",
      "127.255.0.2",
      "::1",
      "10.0.0.1",
      "10.0.10.69",
      "10.255.255.255",
      "::ffff:10.1.2.3",
      "::ffff:127.0.0.1",
    ];
    for (const address of allowed) {
      expect(isRemoteAddressAllowed(address, defaultCidrs), address).toBe(true);
    }
  });

  it("rejects other RFC1918, public, and missing addresses", () => {
    const denied = [
      undefined,
      "",
      "192.168.1.1",
      "172.16.0.1",
      "8.8.8.8",
      "11.0.0.1",
      "0.0.0.0",
      "169.254.1.1",
      "::2",
      "2001:db8::1",
      "::ffff:8.8.8.8",
    ];
    for (const address of denied) {
      expect(isRemoteAddressAllowed(address, defaultCidrs), String(address)).toBe(false);
    }
  });

  it("supports exact IPv4 and IPv6 CIDR prefixes", () => {
    expect(isIpInCidr("10.0.10.69", "10.0.10.69")).toBe(true);
    expect(isIpInCidr("10.0.10.70", "10.0.10.69/32")).toBe(false);
    expect(isIpInCidr("10.0.10.69", "0.0.0.0/0")).toBe(true);
    expect(isIpInCidr("::1", "::1/128")).toBe(true);
    expect(isIpInCidr("::2", "::1/128")).toBe(false);
  });
});

describe("Host header allowlist (DNS rebinding)", () => {
  it("parses IPv4, IPv6, and port-qualified Host values", () => {
    expect(hostnameFromHostHeader("10.0.10.69:8420")).toBe("10.0.10.69");
    expect(hostnameFromHostHeader("localhost:5173")).toBe("localhost");
    expect(hostnameFromHostHeader("[::1]:8420")).toBe("::1");
    expect(hostnameFromHostHeader("thor.local")).toBe("thor.local");
  });

  it("allows localhost and allowlisted IP hosts, rejects public and unknown names", () => {
    expect(isAllowedHostHeader("localhost:8420", defaultCidrs)).toBe(true);
    expect(isAllowedHostHeader("127.0.0.1:8420", defaultCidrs)).toBe(true);
    expect(isAllowedHostHeader("10.0.10.69:8420", defaultCidrs)).toBe(true);
    expect(isAllowedHostHeader("[::1]:8420", defaultCidrs)).toBe(true);
    expect(isAllowedHostHeader("8.8.8.8:8420", defaultCidrs)).toBe(false);
    expect(isAllowedHostHeader("evil.example:8420", defaultCidrs)).toBe(false);
    expect(isAllowedHostHeader(undefined, defaultCidrs)).toBe(false);
    expect(isAllowedHostHeader("thor.local", defaultCidrs, ["thor.local"])).toBe(true);
  });
});

describe("HTTP middleware uses the socket address, not X-Forwarded-For", () => {
  const stubSystem = {} as LocalModelSystem;
  const missingStatic = "/tmp/localwebui-missing-static";

  async function request(
    remote: string | undefined,
    host: string,
    forwardedFor = "10.0.10.1",
  ) {
    const app = createHttpApp(stubSystem, missingStatic, {
      getRemoteAddress: () => remote,
    });
    return app.request("http://127.0.0.1:8420/", {
      headers: {
        host,
        "x-forwarded-for": forwardedFor,
      },
    });
  }

  it("allows a 10.0.0.0/8 client with a matching Host", async () => {
    const res = await request("10.0.10.50", "10.0.10.69:8420");
    expect(res.status).toBe(200);
  });

  it("allows loopback", async () => {
    const res = await request("127.0.0.1", "127.0.0.1:8420");
    expect(res.status).toBe(200);
  });

  it("rejects a public client even if X-Forwarded-For claims a 10.x address", async () => {
    const res = await request("8.8.8.8", "10.0.10.69:8420", "10.0.10.50");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FORBIDDEN_CLIENT");
  });

  it("rejects an allowlisted client that presents a public Host header", async () => {
    const res = await request("10.0.10.50", "evil.example:8420");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FORBIDDEN_HOST");
  });

  it("rejects requests with no socket address", async () => {
    const res = await request(undefined, "127.0.0.1:8420");
    expect(res.status).toBe(403);
  });
});
