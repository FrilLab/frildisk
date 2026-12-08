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
        const res = await cache.match(req);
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
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const slice = keys.slice(offset, offset + safeLimit);
    const entries: CacheEntryInfo[] = [];

    for (const req of slice) {
      const res = await cache.match(req);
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
  status: number;
  statusText: string;
  headers: [string, string][];
  bodyBase64: string;
  bytes: number;
  opaque: boolean;
}

/**
 * Read a single Cache Storage entry for full snapshot export, preserving
 * non-sensitive response headers, status, method, and body bytes.
 * Explicitly returns `opaque: true` without attempting to read unreadable bodies.
 */
export async function pageCacheReadEntryForExport(
  expectedOrigin: string,
  cacheName: string,
  url: string,
  method: string,
  maxBytes: number,
  includeSensitiveHeaders: boolean,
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
    const cache = await caches.open(cacheName);
    const req = new Request(url, { method: method || "GET" });
    const res = await cache.match(req);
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
          cacheName,
          url,
          method: req.method,
          status: res.status,
          statusText: res.statusText,
          headers: [],
          bodyBase64: "",
          bytes: 0,
          opaque: true,
        },
      };
    }

    const blob = await res.blob();
    if (blob.size > maxBytes) {
      return {
        ok: false,
        errorCode: "RESOURCE_BUDGET_EXCEEDED",
        errorMessage: `Cache entry (${blob.size} B) exceeds per-entry export limit (${maxBytes} B).`,
      };
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    const headers: [string, string][] = [];
    res.headers.forEach((value, name) => {
      if (!includeSensitiveHeaders && sensitiveHeaderRe.test(name)) {
        return;
      }
      headers.push([name, value]);
    });

    return {
      ok: true,
      data: {
        cacheName,
        url,
        method: req.method,
        status: res.status,
        statusText: res.statusText,
        headers,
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
    const req = new Request(entryUrl, { method });
    const deleted = await cache.delete(req, { ignoreMethod: false });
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
 * Restore a Cache Storage entry preserving request method, response status,
 * statusText, headers, and live conflict check (`skip`/`rename`/`replace`).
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

    let targetCacheName = cacheName;
    const req = new Request(entryUrl, { method: method || "GET" });
    const initialCache = await caches.open(targetCacheName);
    const existing = await initialCache.match(req);

    if (existing) {
      if (conflictPolicy === "skip") {
        return {
          ok: true,
          data: { stored: false, skipped: true, targetCache: targetCacheName },
        };
      }
      if (conflictPolicy === "rename") {
        let found = false;
        for (let n = 1; n <= 99; n += 1) {
          const candidate = `${cacheName}-restored-${n}`;
          const c = await caches.open(candidate);
          if (!(await c.match(req))) {
            targetCacheName = candidate;
            found = true;
            break;
          }
        }
        if (!found) {
          return {
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: "Unable to find a collision-free cache name.",
          };
        }
      }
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
    const targetCache = await caches.open(targetCacheName);
    const safeStatus = status >= 200 && status <= 599 ? status : 200;
    await targetCache.put(
      req,
      new Response(bytes, {
        status: safeStatus,
        statusText: statusText || "OK",
        headers: resHeaders,
      }),
    );
    return { ok: true, data: { stored: true, targetCache: targetCacheName } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
