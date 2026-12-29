import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

export type PublicWebRejectionReason =
  | "invalid_url"
  | "non_https_scheme"
  | "port_blocked"
  | "ip_literal_private"
  | "dns_empty"
  | "private_ip";

export type PublicWebDiagnosis = { ok: true } | { ok: false; reason: PublicWebRejectionReason };

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface DnsCacheEntry {
  addresses: ResolvedAddress[];
  expiresAt: number;
}

export interface PublicWebOptions {
  proxyFakeIp?: boolean;
  lookupHost?: (host: string) => Promise<ResolvedAddress[]>;
  now?: () => number;
  retryDelayMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  cache?: Map<string, DnsCacheEntry>;
}

const DEFAULT_DNS_CACHE_TTL_MS = 60_000;
const DEFAULT_DNS_CACHE_MAX_ENTRIES = 512;
const DEFAULT_DNS_RETRY_DELAY_MS = 75;

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  privateAddresses.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  privateAddresses.addSubnet(address, prefix, "ipv6");

// Clash / Mihomo fake-IP pools: RFC 2544 IPv4 (198.18.0.0/15) and IPv6 (fc00::/18).
// Strictly limited to DNS-resolved hostnames when proxyFakeIp is enabled; direct
// IP literals and all other ULA/link-local/loopback ranges remain blocked.
const proxyFakeIpAddresses = new BlockList();
proxyFakeIpAddresses.addSubnet("198.18.0.0", 15, "ipv4");
proxyFakeIpAddresses.addSubnet("fc00::", 18, "ipv6");

const defaultDnsCache = new Map<string, DnsCacheEntry>();

export function clearPublicWebDnsCache(): void {
  defaultDnsCache.clear();
}

function defaultLookupHost(host: string): Promise<ResolvedAddress[]> {
  return lookup(host, { all: true }).catch(() => []);
}

function isAddressAllowed(
  { address, family }: ResolvedAddress,
  proxyFakeIp: boolean,
  isIpLiteral: boolean,
): boolean {
  const type = family === 6 ? "ipv6" : "ipv4";
  if (proxyFakeIp && !isIpLiteral && proxyFakeIpAddresses.check(address, type)) return true;
  return !privateAddresses.check(address, type);
}

function readPositiveCache(
  cache: Map<string, DnsCacheEntry>,
  host: string,
  now: number,
): ResolvedAddress[] | null {
  const entry = cache.get(host);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    cache.delete(host);
    return null;
  }
  return entry.addresses;
}

function writePositiveCache(
  cache: Map<string, DnsCacheEntry>,
  host: string,
  addresses: ResolvedAddress[],
  expiresAt: number,
  maxEntries: number,
): void {
  if (cache.has(host)) cache.delete(host);
  else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(host, { addresses, expiresAt });
}

export async function diagnosePublicWebUrl(
  value: string,
  options: PublicWebOptions = {},
): Promise<PublicWebDiagnosis> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "non_https_scheme" };
  if (url.username || url.password) return { ok: false, reason: "invalid_url" };
  if (url.port && url.port !== "443") return { ok: false, reason: "port_blocked" };

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return { ok: false, reason: "invalid_url" };
  if (host === "localhost" || /\.(localhost|local|internal)$/.test(host)) {
    return { ok: false, reason: "private_ip" };
  }

  const proxyFakeIp = options.proxyFakeIp ?? false;
  const family = isIP(host);
  if (family !== 0) {
    return isAddressAllowed({ address: host, family }, proxyFakeIp, true)
      ? { ok: true }
      : { ok: false, reason: "ip_literal_private" };
  }

  const cache = options.cache ?? defaultDnsCache;
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const cached = readPositiveCache(cache, host, now);
  if (cached) {
    if (cached.every((entry) => isAddressAllowed(entry, proxyFakeIp, false))) {
      return { ok: true };
    }
    // Cached entries might be fake-IPs from an earlier proxyFakeIp=true call;
    // do not trust them when proxyFakeIp is disabled — fall through to live check.
  }

  const lookupHost = options.lookupHost ?? defaultLookupHost;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_DNS_RETRY_DELAY_MS;
  let addresses = await lookupHost(host).catch(() => []);
  if (addresses.length === 0) {
    if (retryDelayMs > 0) await delay(retryDelayMs);
    addresses = await lookupHost(host).catch(() => []);
  }
  if (addresses.length === 0) return { ok: false, reason: "dns_empty" };

  if (!addresses.every((entry) => isAddressAllowed(entry, proxyFakeIp, false))) {
    return { ok: false, reason: "private_ip" };
  }

  const ttlMs = options.cacheTtlMs ?? DEFAULT_DNS_CACHE_TTL_MS;
  const maxEntries = options.maxCacheEntries ?? DEFAULT_DNS_CACHE_MAX_ENTRIES;
  if (ttlMs > 0 && maxEntries > 0) {
    writePositiveCache(cache, host, addresses, nowFn() + ttlMs, maxEntries);
  }
  return { ok: true };
}

export async function publicWebUrl(value: string, proxyFakeIp = false): Promise<boolean> {
  return (await diagnosePublicWebUrl(value, { proxyFakeIp })).ok;
}
