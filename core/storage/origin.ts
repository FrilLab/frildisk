import type { OriginIdentity } from "./types";

const RESTRICTED_HOSTS = new Set([
  "chrome.google.com",
  "chromewebstore.google.com",
  "microsoftedge.microsoft.com",
]);

/** Accept only HTTP(S) web origins; never retain paths, query params, fragments, or credentials. */
export function canonicalOrigin(input: string): string | null {
  try {
    const url = new URL(input);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

/** Parse a URL or origin into a structured OriginIdentity, or null if invalid/non-web. */
export function parseOriginIdentity(input: string): OriginIdentity | null {
  try {
    const url = new URL(input);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    ) {
      return null;
    }
    const scheme = url.protocol;
    const hostname = url.hostname.toLowerCase();
    const port = url.port;
    const origin = url.origin;
    const siteGroup = extractSiteGroup(hostname);
    return { origin, scheme, hostname, port, siteGroup };
  } catch {
    return null;
  }
}

/**
 * Derive a deterministic site group from a hostname for UI grouping.
 * Preserves localhost and IP literals cleanly without external PSL dependencies.
 */
export function extractSiteGroup(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(lower) ||
    lower.startsWith("[") ||
    lower.includes(":")
  ) {
    return lower;
  }
  const parts = lower.split(".").filter(Boolean);
  if (parts.length <= 2) {
    return lower;
  }
  const lastTwo = parts.slice(-2).join(".");
  const multiPartTlds = new Set([
    "co.uk",
    "org.uk",
    "ac.uk",
    "co.jp",
    "ne.jp",
    "or.jp",
    "co.kr",
    "or.kr",
    "go.kr",
    "com.au",
    "net.au",
    "com.br",
    "com.cn",
    "com.tw",
  ]);
  if (multiPartTlds.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

/** Check whether a tab URL can be scanned via chrome.scripting. */
export function isInspectableUrl(input: string | undefined): boolean {
  if (!input) return false;
  const parsed = parseOriginIdentity(input);
  if (!parsed) return false;
  if (RESTRICTED_HOSTS.has(parsed.hostname)) {
    return false;
  }
  return true;
}

/** Format an origin for compact display (omitting default ports while preserving non-default ports). */
export function formatOriginLabel(origin: string): string {
  const parsed = parseOriginIdentity(origin);
  if (!parsed) return origin;
  return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
}

/** Compare two origins strictly after canonicalization. */
export function originsEqual(a: string, b: string): boolean {
  const ca = canonicalOrigin(a);
  const cb = canonicalOrigin(b);
  return ca !== null && ca === cb;
}

/** Strip path/query/hash from any URL before logging or display. */
export function redactUrlToOrigin(input: string): string {
  const origin = canonicalOrigin(input);
  return origin ?? "[non-web-url]";
}
