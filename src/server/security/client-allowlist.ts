export const DEFAULT_ALLOWED_CIDRS = ["127.0.0.0/8", "::1", "10.0.0.0/8"] as const;
export const DEFAULT_ALLOWED_HOSTS = ["localhost"] as const;

export function parseCsvList(raw: string | undefined, fallback: readonly string[]): string[] {
  const source = raw?.trim() ? raw : fallback.join(",");
  return source
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function parseAllowedCidrs(raw: string | undefined): string[] {
  return parseCsvList(raw, DEFAULT_ALLOWED_CIDRS);
}

export function parseAllowedHosts(raw: string | undefined): string[] {
  const hosts = parseCsvList(raw, DEFAULT_ALLOWED_HOSTS).map((host) => host.toLowerCase());
  if (!hosts.includes("localhost")) hosts.push("localhost");
  return hosts;
}

/** Unwrap IPv4-mapped IPv6 and zone IDs so 10.x and loopback checks stay consistent. */
export function normalizeRemoteAddress(address: string | undefined): string | undefined {
  if (!address) return undefined;
  let addr = address.trim();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  if (addr.toLowerCase().startsWith("::ffff:")) {
    addr = addr.slice(7);
  }
  const zone = addr.indexOf("%");
  if (zone !== -1) addr = addr.slice(0, zone);
  return addr.length > 0 ? addr : undefined;
}

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = (value << 8) + octet;
  }
  return value >>> 0;
}

function ipv6ToBigInt(ip: string): bigint | undefined {
  if (ip.includes(".")) return undefined;
  const sides = ip.split("::");
  if (sides.length > 2) return undefined;
  const parseGroups = (side: string | undefined): string[] =>
    side && side.length > 0 ? side.split(":") : [];
  const head = parseGroups(sides[0]);
  const tail = sides.length === 2 ? parseGroups(sides[1]) : [];
  if (sides.length === 1 && head.length !== 8) return undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (sides.length === 2 && missing === 0 && ip !== "::")) return undefined;
  const groups = sides.length === 2 ? [...head, ...Array(missing).fill("0"), ...tail] : head;
  if (groups.length !== 8) return undefined;
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
    value = (value << 16n) + BigInt(parseInt(group, 16));
  }
  return value;
}

function parseCidr(cidr: string): { network: string; prefix: number } | undefined {
  const trimmed = cidr.trim();
  if (!trimmed) return undefined;
  if (!trimmed.includes("/")) {
    const isV6 = trimmed.includes(":");
    return { network: trimmed, prefix: isV6 ? 128 : 32 };
  }
  const slash = trimmed.lastIndexOf("/");
  const network = trimmed.slice(0, slash);
  const prefix = Number(trimmed.slice(slash + 1));
  if (!Number.isInteger(prefix) || prefix < 0) return undefined;
  return { network, prefix };
}

export function isIpInCidr(ip: string, cidr: string): boolean {
  const parsed = parseCidr(cidr);
  if (!parsed) return false;

  const ipv4 = ipv4ToInt(ip);
  const net4 = ipv4ToInt(parsed.network);
  if (ipv4 !== undefined && net4 !== undefined) {
    if (parsed.prefix > 32) return false;
    if (parsed.prefix === 0) return true;
    const shift = 32 - parsed.prefix;
    const mask = shift === 0 ? 0xffffffff : (0xffffffff << shift) >>> 0;
    return (ipv4 & mask) === (net4 & mask);
  }

  const ipv6 = ipv6ToBigInt(ip);
  const net6 = ipv6ToBigInt(parsed.network);
  if (ipv6 !== undefined && net6 !== undefined) {
    if (parsed.prefix > 128) return false;
    if (parsed.prefix === 0) return true;
    const shift = 128n - BigInt(parsed.prefix);
    const mask = shift === 0n ? (1n << 128n) - 1n : ((1n << 128n) - 1n) ^ ((1n << shift) - 1n);
    return (ipv6 & mask) === (net6 & mask);
  }

  return false;
}

export function isRemoteAddressAllowed(
  address: string | undefined,
  cidrs: readonly string[],
): boolean {
  const ip = normalizeRemoteAddress(address);
  if (!ip) return false;
  return cidrs.some((cidr) => isIpInCidr(ip, cidr));
}

export function hostnameFromHostHeader(hostHeader: string): string | undefined {
  const trimmed = hostHeader.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) return undefined;
    return trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon !== -1 && /^\d+$/.test(trimmed.slice(colon + 1))) {
    return trimmed.slice(0, colon);
  }
  return trimmed;
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  cidrs: readonly string[],
  extraHosts: readonly string[] = DEFAULT_ALLOWED_HOSTS,
): boolean {
  if (!hostHeader) return false;
  const hostname = hostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  const lower = hostname.toLowerCase();
  if (extraHosts.some((host) => host.toLowerCase() === lower)) return true;
  return isRemoteAddressAllowed(hostname, cidrs);
}
