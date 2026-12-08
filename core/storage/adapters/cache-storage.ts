import type {
  CacheBodyPreview,
  CacheEntriesPage,
} from "../../transport/protocol";
import type { CacheEntryInfo, CacheStorageInfo } from "../types";
import type { PageOpResult } from "./types";

export async function pageCachesList(
  expectedOrigin: string,
): Promise<PageOpResult<CacheStorageInfo[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const names = await caches.keys();
    const out: CacheStorageInfo[] = [];
    for (const name of names) {
      const cache = await caches.open(name);
      const keys = await cache.keys();
      let measuredBytes = 0;
      let opaqueCount = 0;
      let anyUnknown = false;
      for (const req of keys.slice(0, 150)) {
        const res = await cache.match(req, { ignoreVary: false });
        if (!res) continue;
        if (res.type === "opaque" || res.type === "opaqueredirect") {
          opaqueCount += 1;
          anyUnknown = true;
          continue;
        }
        const cl = res.headers.get("content-length");
        if (cl && /^\d+$/.test(cl)) {
          measuredBytes += Number(cl);
        } else {
          try {
            const blob = await res.clone().blob();
            measuredBytes += blob.size;
          } catch {
            anyUnknown = true;
          }
        }
      }
      out.push({
        name,
        entryCount: keys.length,
        measuredBytes: anyUnknown || keys.length > 150 ? null : measuredBytes,
        opaqueCount,
      });
    }
    return { ok: true, data: out };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageCacheEntries(
  expectedOrigin: string,
  cacheName: string,
  offset: number,
  limit: number,
): Promise<PageOpResult<CacheEntriesPage>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const sensitiveHeaderRe =
      /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
    const sensitiveParamRe =
      /^(token|access_token|id_token|refresh_token|api[_-]?key|apikey|secret|auth|password|passwd|pwd|sig|signature|session|session_id|jwt|bearer|code)$/i;

    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const slice = keys.slice(offset, offset + safeLimit);
    const entries: CacheEntryInfo[] = [];

    for (let idx = 0; idx < slice.length; idx += 1) {
      const req = slice[idx];
      if (!req) continue;
      const res = await cache.match(req, { ignoreVary: false });
      if (!res) continue;
      const opaque = res.type === "opaque" || res.type === "opaqueredirect";
      const headers: CacheEntryInfo["headers"][number][] = [];
      res.headers.forEach((value, name) => {
        const redacted = sensitiveHeaderRe.test(name);
        headers.push({
          name,
          value: redacted ? `[REDACTED • ${value.length} chars]` : value,
          redacted,
        });
      });
      const requestHeaders: {
        name: string;
        value: string;
        redacted: boolean;
      }[] = [];
      req.headers.forEach((value, name) => {
        const redacted = sensitiveHeaderRe.test(name);
        requestHeaders.push({
          name,
          value: redacted ? `[REDACTED • ${value.length} chars]` : value,
          redacted,
        });
      });

      let hasSensitiveQueryParams = false;
      try {
        const u = new URL(req.url);
        for (const key of u.searchParams.keys()) {
          if (sensitiveParamRe.test(key)) {
            hasSensitiveQueryParams = true;
            break;
          }
        }
      } catch {
        // ignore unparseable URL
      }

      let contentLength: number | null = null;
      if (!opaque) {
        const cl = res.headers.get("content-length");
        if (cl && /^\d+$/.test(cl)) {
          contentLength = Number(cl);
        } else {
          try {
            contentLength = (await res.clone().blob()).size;
          } catch {
            contentLength = null;
          }
        }
      }
      entries.push({
        cacheName,
        url: req.url,
        method: req.method,
        status: res.status,
        statusText: res.statusText,
        responseType: res.type,
        opaque,
        contentType: opaque ? null : res.headers.get("content-type"),
        contentLength,
        headers,
        entryIndex: offset + idx,
        vary: opaque ? null : res.headers.get("vary"),
        requestHeaders,
        hasSensitiveQueryParams,
      });
    }

    return {
      ok: true,
      data: {
        cacheName,
        totalCount: keys.length,
        offset,
        limit: safeLimit,
        hasMore: offset + safeLimit < keys.length,
        entries,
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ExportedCacheEntryPayload {
  cacheName: string;
  url: string;
  method: string;
  requestHeaders: [string, string][];
  vary: string | null;
  status: number;
  statusText: string;
  headers: [string, string][];
  bodyBase64: string;
  bytes: number;
  opaque: boolean;
  /** Non-empty when entry cannot be faithfully backed up and MUST be recorded in omittedEntries. */
  omitReason?:
    | "opaque-response-unreadable"
    | "sensitive-excluded-by-default"
    | "vary-wildcard-unsupported"
    | "vary-header-unreconstructable"
    | "budget-exceeded";
  omitDetail?: string;
}

/**
 * Read a specific Cache Storage variant (matched by entryIndex + exact request identity)
 * for faithful snapshot export.
 *
 * P0-7 Guarantees:
 * - Preserves exact Request headers & `Vary` response semantics so multiple variants of
 *   the same URL never clobber one another.
 * - Explicitly flags `Vary: *`, Fetch-forbidden `Vary` request headers, sensitive
 *   request/response headers, and sensitive query parameters via `omitReason` instead
 *   of silently stripping headers or restoring the wrong variant!
 */
export async function pageCacheReadEntryForExport(
  expectedOrigin: string,
  cacheName: string,
  entryIndex: number,
  url: string,
  method: string,
  maxBytes: number,
  includeSensitive: boolean,
): Promise<PageOpResult<ExportedCacheEntryPayload>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const sensitiveHeaderRe =
      /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
    const sensitiveParamRe =
      /^(token|access_token|id_token|refresh_token|api[_-]?key|apikey|secret|auth|password|passwd|pwd|sig|signature|session|session_id|jwt|bearer|code)$/i;

    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    let matchedReq = keys[entryIndex];
    if (!matchedReq || matchedReq.url !== url || matchedReq.method !== method) {
      matchedReq = keys.find((k) => k.url === url && k.method === method);
    }
    if (!matchedReq) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: "Cache entry not found.",
      };
    }

    const res = await cache.match(matchedReq, { ignoreVary: false });
    if (!res) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: "Cache response not found.",
      };
    }

    const makeOmitted = (
      omitReason: NonNullable<ExportedCacheEntryPayload["omitReason"]>,
      omitDetail: string,
      opaque = false,
    ): PageOpResult<ExportedCacheEntryPayload> => ({
      ok: true,
      data: {
        cacheName,
        url: matchedReq.url,
        method: matchedReq.method,
        requestHeaders: [],
        vary: opaque ? null : res.headers.get("vary"),
        status: res.status,
        statusText: res.statusText,
        headers: [],
        bodyBase64: "",
        bytes: 0,
        opaque,
        omitReason,
        omitDetail,
      },
    });

    if (res.type === "opaque" || res.type === "opaqueredirect") {
      return makeOmitted(
        "opaque-response-unreadable",
        "Opaque cross-origin cache responses cannot be read or backed up by browser security rules.",
        true,
      );
    }

    // Check sensitive query params
    if (!includeSensitive) {
      try {
        const parsedUrl = new URL(matchedReq.url);
        for (const k of parsedUrl.searchParams.keys()) {
          if (sensitiveParamRe.test(k)) {
            return makeOmitted(
              "sensitive-excluded-by-default",
              `Cache URL contains sensitive query parameter "${k}"; excluded by default.`,
            );
          }
        }
      } catch {
        // ignore
      }
    }

    const reqHeaders: [string, string][] = [];
    let hasSensitiveHeader = false;
    matchedReq.headers.forEach((value, name) => {
      if (sensitiveHeaderRe.test(name)) hasSensitiveHeader = true;
      reqHeaders.push([name, value]);
    });

    const resHeaders: [string, string][] = [];
    res.headers.forEach((value, name) => {
      if (sensitiveHeaderRe.test(name)) hasSensitiveHeader = true;
      resHeaders.push([name, value]);
    });

    // Do NOT silently strip sensitive headers and pretend the backup is faithful!
    if (!includeSensitive && hasSensitiveHeader) {
      return makeOmitted(
        "sensitive-excluded-by-default",
        "Cache entry contains sensitive request/response headers (e.g., Authorization/Cookie); excluded by default rather than silently stripped.",
      );
    }

    // Validate Vary semantics faithfully
    const vary = res.headers.get("vary");
    if (vary) {
      const varyParts = vary
        .split(",")
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean);
      if (varyParts.includes("*")) {
        return makeOmitted(
          "vary-wildcard-unsupported",
          "Response specifies 'Vary: *', which never matches on Cache.match() and cannot be faithfully restored.",
        );
      }
      // Verify that every Vary-named header present on the original Request can actually be
      // reconstructed on `new Request(url, { headers })` without being dropped by Fetch forbidden-header rules!
      const testHeaders = new Headers();
      for (const [k, v] of reqHeaders) {
        try {
          testHeaders.append(k, v);
        } catch {
          // ignored by Fetch
        }
      }
      const probeReq = new Request(matchedReq.url, {
        method: matchedReq.method,
        headers: testHeaders,
      });
      for (const vName of varyParts) {
        const origVal = matchedReq.headers.get(vName);
        if (origVal !== null && probeReq.headers.get(vName) !== origVal) {
          return makeOmitted(
            "vary-header-unreconstructable",
            `Response varies on Fetch-protected header "${vName}", which browsers prevent reconstructing via new Request().`,
          );
        }
      }
    }

    const blob = await res.blob();
    if (blob.size > maxBytes) {
      return makeOmitted(
        "budget-exceeded",
        `Cache entry (${blob.size} B) exceeds per-entry export budget (${maxBytes} B).`,
      );
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }

    return {
      ok: true,
      data: {
        cacheName,
        url: matchedReq.url,
        method: matchedReq.method,
        requestHeaders: reqHeaders,
        vary,
        status: res.status,
        statusText: res.statusText,
        headers: resHeaders,
        bodyBase64: btoa(bin),
        bytes: bytes.byteLength,
        opaque: false,
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageCachePreview(
  expectedOrigin: string,
  cacheName: string,
  url: string,
  maxBytes: number,
): Promise<PageOpResult<CacheBodyPreview>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const cache = await caches.open(cacheName);
    const res = await cache.match(url);
    if (!res) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: "Cache entry not found.",
      };
    }
    if (res.type === "opaque" || res.type === "opaqueredirect") {
      return {
        ok: true,
        data: {
          url,
          opaque: true,
          contentType: null,
          bytes: null,
          truncated: false,
          mode: "opaque",
        },
      };
    }
    const contentType =
      res.headers.get("content-type") ?? "application/octet-stream";
    const blob = await res.blob();
    const cap = Math.min(Math.max(maxBytes, 1024), 128 * 1024);
    const bytes = new Uint8Array(
      await blob.slice(0, Math.min(blob.size, cap)).arrayBuffer(),
    );
    const truncated = blob.size > bytes.byteLength;
    const isJson = contentType.includes("json");
    const isText =
      isJson ||
      contentType.startsWith("text/") ||
      contentType.includes("javascript") ||
      contentType.includes("xml") ||
      contentType.includes("svg");
    const isRasterImage =
      contentType.startsWith("image/") && !contentType.includes("svg");

    if (isRasterImage && !truncated) {
      let bin = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return {
        ok: true,
        data: {
          url,
          opaque: false,
          contentType,
          bytes: blob.size,
          truncated: false,
          mode: "image",
          base64Data: btoa(bin),
        },
      };
    }
    if (isText) {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      if (isJson && !truncated) {
        try {
          return {
            ok: true,
            data: {
              url,
              opaque: false,
              contentType,
              bytes: blob.size,
              truncated: false,
              mode: "json",
              textContent: JSON.stringify(JSON.parse(decoded), null, 2),
            },
          };
        } catch {
          // fall through to text
        }
      }
      return {
        ok: true,
        data: {
          url,
          opaque: false,
          contentType,
          bytes: blob.size,
          truncated,
          mode: "text",
          textContent: decoded,
        },
      };
    }

    const slice = bytes.subarray(0, Math.min(bytes.length, 4096));
    const lines: string[] = [];
    for (let o = 0; o < slice.length; o += 16) {
      const row = slice.subarray(o, o + 16);
      const addr = o.toString(16).padStart(8, "0");
      const hex = Array.from(row, (b) => b.toString(16).padStart(2, "0"))
        .join(" ")
        .padEnd(47, " ");
      const ascii = Array.from(row, (b) =>
        b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".",
      ).join("");
      lines.push(`${addr}  ${hex}  |${ascii}|`);
    }
    return {
      ok: true,
      data: {
        url,
        opaque: false,
        contentType,
        bytes: blob.size,
        truncated,
        mode: "hex",
        hexDump: lines.join("\n"),
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageCacheDelete(
  expectedOrigin: string,
  cacheName: string,
  entryUrl: string | null,
  method = "GET",
  requestHeaders?: [string, string][],
): Promise<PageOpResult<{ deleted: boolean }>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    if (window.top !== window) {
      return {
        ok: false,
        errorCode: "AMBIGUOUS_PARTITION",
        errorMessage: "Blocked outside top-level document.",
      };
    }
    if (entryUrl === null) {
      const deleted = await caches.delete(cacheName);
      return { ok: true, data: { deleted } };
    }
    const cache = await caches.open(cacheName);
    const hdrs = new Headers();
    if (requestHeaders) {
      for (const [k, v] of requestHeaders) {
        try {
          hdrs.append(k, v);
        } catch {
          // ignore forbidden request header
        }
      }
    }
    const req = new Request(entryUrl, { method, headers: hdrs });
    const deleted = await cache.delete(req, {
      ignoreMethod: false,
      ignoreVary: false,
    });
    return { ok: true, data: { deleted } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Restore a Cache Storage variant preserving exact Request headers (`Vary` identity),
 * method, response status (including null-body statuses 204/205/304), statusText,
 * response headers, and live variant-aware conflict check (`skip`/`replace`).
 */
export async function pageCachePutEntry(
  expectedOrigin: string,
  cacheName: string,
  entryUrl: string,
  method: string,
  status: number,
  statusText: string,
  headers: [string, string][],
  base64Body: string,
  conflictPolicy: "skip" | "replace" | "rename",
  requestHeaders?: [string, string][],
): Promise<
  PageOpResult<{ stored: boolean; skipped?: boolean; targetCache: string }>
> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    if (window.top !== window) {
      return {
        ok: false,
        errorCode: "AMBIGUOUS_PARTITION",
        errorMessage: "Blocked outside top-level document.",
      };
    }
    if (conflictPolicy === "rename") {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_SCOPE",
        errorMessage:
          "Conflict policy 'rename' is unsupported for Cache Storage entries.",
      };
    }

    const reqHdrs = new Headers();
    if (requestHeaders) {
      for (const [k, v] of requestHeaders) {
        try {
          reqHdrs.append(k, v);
        } catch {
          // skip forbidden request header
        }
      }
    }
    const req = new Request(entryUrl, {
      method: method || "GET",
      headers: reqHdrs,
    });
    const cache = await caches.open(cacheName);
    const existing = await cache.match(req, { ignoreVary: false });

    if (existing && conflictPolicy === "skip") {
      return {
        ok: true,
        data: { stored: false, skipped: true, targetCache: cacheName },
      };
    }

    const binary = atob(base64Body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const resHeaders = new Headers();
    for (const [k, v] of headers) {
      try {
        resHeaders.append(k, v);
      } catch {
        // skip forbidden response header names
      }
    }
    const safeStatus = status >= 200 && status <= 599 ? status : 200;
    const isNullBodyStatus =
      safeStatus === 204 || safeStatus === 205 || safeStatus === 304;
    await cache.put(
      req,
      new Response(isNullBodyStatus ? null : bytes, {
        status: safeStatus,
        statusText: statusText || "OK",
        headers: resHeaders,
      }),
    );
    return { ok: true, data: { stored: true, targetCache: cacheName } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
