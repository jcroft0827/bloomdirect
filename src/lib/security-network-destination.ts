import { lookup } from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

function parseIpv4(address: string) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;

  const numbers = parts.map((part) => Number(part));
  if (
    numbers.some(
      (part) => !Number.isInteger(part) || part < 0 || part > 255,
    )
  ) {
    return null;
  }

  return (
    ((numbers[0] << 24) >>> 0) +
    (numbers[1] << 16) +
    (numbers[2] << 8) +
    numbers[3]
  ) >>> 0;
}

function ipv4InCidr(address: string, base: string, prefix: number) {
  const addressNumber = parseIpv4(address);
  const baseNumber = parseIpv4(base);
  if (addressNumber === null || baseNumber === null) return false;

  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (addressNumber & mask) === (baseNumber & mask);
}

function expandIpv6(address: string) {
  let source = address.toLowerCase().split("%")[0];

  if (source.includes(".")) {
    const lastColon = source.lastIndexOf(":");
    const ipv4 = parseIpv4(source.slice(lastColon + 1));
    if (ipv4 === null) return null;
    source = `${source.slice(0, lastColon)}:${((ipv4 >>> 16) & 0xffff).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }

  const halves = source.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right =
    halves.length === 2 && halves[1]
      ? halves[1].split(":").filter(Boolean)
      : [];

  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;

  const parts = [
    ...left,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...right,
  ];

  if (parts.length !== 8) return null;

  let value = BigInt(0);
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    value = (value << BigInt(16)) + BigInt(parseInt(part, 16));
  }

  return value;
}

function ipv6InCidr(address: string, base: string, prefix: number) {
  const addressNumber = expandIpv6(address);
  const baseNumber = expandIpv6(base);
  if (addressNumber === null || baseNumber === null) return false;

  const shift = BigInt(128 - prefix);
  return (addressNumber >> shift) === (baseNumber >> shift);
}

export function isBlockedNetworkAddress(address: string) {
  if (address.includes("%")) return true;
  const family = net.isIP(address);

  if (family === 4) {
    return [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.88.99.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ].some(([base, prefix]) =>
      ipv4InCidr(address, String(base), Number(prefix)),
    );
  }

  if (family === 6) {
    // Only global unicast, excluding reserved/transition/documentation space.
    // This also excludes IPv4-mapped, NAT64, site-local and link-local addresses.
    return (
      !ipv6InCidr(address, "2000::", 3) ||
      ipv6InCidr(address, "2001::", 23) ||
      ipv6InCidr(address, "2001:db8::", 32) ||
      ipv6InCidr(address, "2002::", 16) ||
      ipv6InCidr(address, "3fff::", 20)
    );
  }

  return true;
}

type ResolvedAddress = { address: string; family: number };

type ResolveOptions = {
  label?: string;
  allowPrivateInDevelopment?: boolean;
  timeoutMs?: number;
  // Internal dependency injection for deterministic tests; never request data.
  lookupHost?: (hostname: string) => Promise<ResolvedAddress[]>;
};

export type SafeOutboundDestination = {
  hostname: string;
  address: string;
  family: number;
};

export function isLocalNetworkDevelopment(env: NodeJS.ProcessEnv = process.env) {
  return env.NODE_ENV === "development" &&
    (!env.VERCEL_ENV || env.VERCEL_ENV === "development");
}

function normalizeOutboundHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host.includes("%") && net.isIP(host)) return host;
  if (!host || host.length > 253 ||
      !host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new Error("Destination host is invalid.");
  }
  return host;
}

/**
 * Resolve ONCE for this connection, reject all unsafe answers (including
 * mixed public/private results), and return the exact numeric address to dial.
 * A separate save-time validation is never treated as connection authorization.
 */
export async function resolveSafeOutboundDestination(
  hostname: string,
  options: ResolveOptions = {},
): Promise<SafeOutboundDestination> {
  const label = options.label || "Destination";
  const host = normalizeOutboundHostname(hostname);
  const allowPrivate = options.allowPrivateInDevelopment === true && isLocalNetworkDevelopment();
  const family = net.isIP(host);

  if (!allowPrivate && !family &&
      (!host.includes(".") || /(?:\.localhost|\.local|\.internal|\.home\.arpa|\.onion|\.test|\.invalid|\.example)$/.test(host))) {
    throw new Error(`${label} cannot use a private or local host.`);
  }

  let addresses: ResolvedAddress[];
  if (family) {
    addresses = [{ address: host, family }];
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const resolver = options.lookupHost ?? ((name: string) => lookup(name, { all: true, verbatim: true }));
      addresses = await Promise.race([
        resolver(host),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("DNS lookup timed out.")), options.timeoutMs ?? 5000);
        }),
      ]);
    } catch {
      throw new Error(`${label} host could not be resolved.`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (!addresses.length || addresses.some(entry =>
    ![4, 6].includes(entry.family) ||
    entry.address.includes("%") ||
    net.isIP(entry.address) !== entry.family ||
    (!allowPrivate && isBlockedNetworkAddress(entry.address)))) {
    throw new Error(`${label} cannot resolve to a private or reserved address.`);
  }

  // Prefer IPv4 for deployment compatibility; still support IPv6-only servers.
  // No fallback through an unvalidated hostname, even when this address fails.
  const pinned = addresses.find(entry => entry.family === 4) ?? addresses[0];
  return { hostname: host, address: pinned.address, family: pinned.family };
}

export async function assertSafeOutboundHostname(hostname: string, options: ResolveOptions = {}) {
  await resolveSafeOutboundDestination(hostname, options);
}

function parseWebhookUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Webhook URL is invalid.");
  }
  if (url.username || url.password) {
    throw new Error("Webhook URL cannot contain embedded credentials.");
  }
  if (url.protocol !== "https:" &&
      !(isLocalNetworkDevelopment() && url.protocol === "http:")) {
    throw new Error("Webhook URL must use HTTPS outside local development.");
  }
  return url;
}

async function resolveSafeWebhookDestination(value: string, options: ResolveOptions = {}) {
  const url = parseWebhookUrl(value);
  const destination = await resolveSafeOutboundDestination(url.hostname, {
    ...options,
    label: "Webhook",
    allowPrivateInDevelopment: true,
  });
  return { url, destination };
}

export async function assertSafeWebhookUrl(value: string) {
  const { url } = await resolveSafeWebhookDestination(value);
  return url;
}

/** Preserve the ORIGINAL hostname for TLS SNI and certificate validation
 * while dialing only the checked numeric address. Never disable TLS validation.
 */
export function pinnedTlsOptions(destination: SafeOutboundDestination): tls.ConnectionOptions {
  return {
    rejectUnauthorized: true,
    ...(net.isIP(destination.hostname) ? {} : { servername: destination.hostname }),
    checkServerIdentity: (_hostname, certificate) =>
      tls.checkServerIdentity(destination.hostname, certificate),
  };
}

/** Single-hop webhook delivery. No redirect following, no second DNS lookup,
 * no connection pooling or response body buffering, bounded request lifetime.
 */
export async function postSafeWebhook(
  value: string,
  options: { headers: Record<string, string>; body: string },
  timeoutMs = 10000,
  resolveOptions: ResolveOptions = {},
): Promise<{ ok: boolean; status: number }> {
  const { url, destination } = await resolveSafeWebhookDestination(value, resolveOptions);
  const secure = url.protocol === "https:";
  const headers = Object.fromEntries(
    Object.entries(options.headers).filter(([key]) =>
      !["host", "content-length", "connection", "transfer-encoding"].includes(key.toLowerCase())),
  );
  const requestOptions: https.RequestOptions = {
    hostname: destination.address,
    port: url.port || (secure ? 443 : 80),
    path: url.pathname + url.search,
    method: "POST",
    agent: false,
    headers: {
      ...headers,
      Host: url.host,
      "Content-Length": Buffer.byteLength(options.body),
      Connection: "close",
    },
    ...(secure ? pinnedTlsOptions(destination) : {}),
  };

  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const request = (secure ? https : http).request(requestOptions, response => {
      const status = response.statusCode ?? 0;
      // Only a 2xx acknowledges delivery. 3xx is a failure, not permission to
      // send signed data to a different URL. We don't consume the remote body.
      if (timer) clearTimeout(timer);
      resolve({ status, ok: status >= 200 && status < 300 });
      response.on("error", () => {});
      response.destroy();
    });
    timer = setTimeout(() => {
      request.destroy(new Error("Webhook request timed out."));
    }, timeoutMs);
    request.on("error", error => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    try {
      request.end(options.body);
    } catch (error) {
      if (timer) clearTimeout(timer);
      request.destroy();
      reject(error);
    }
  });
}
