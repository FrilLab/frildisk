import type { RawPageMeasurement } from "../../measurement/normalize";
import type {
  CacheBodyPreview,
  CacheEntriesPage,
  IdBRecordsPage,
  OpfsChunkResponse,
} from "../../transport/protocol";
import type {
  AiArtifactCandidate,
  CacheEntryInfo,
  CacheStorageInfo,
  CleanableStorageKind,
  CleanupTargetResult,
  IndexedDbInfo,
  IndexedDbRecordItem,
  OpfsEntry,
  OpfsPreviewResult,
  PwaStorageSummary,
  StorageBucketInfo,
  WebStorageItem,
} from "../types";

export interface PageOpResult<T> {
  ok: boolean;
  data?: T;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Measure all storage categories inside the target top-level document.
 * Self-contained function serialized by chrome.scripting.executeScript.
 */
export async function pageMeasureStorage(
  expectedOrigin: string,
): Promise<PageOpResult<RawPageMeasurement>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Document origin changed before measurement.",
      };
    }

    const isTopLevel = window.top === window;
    const partition = isTopLevel ? "first-party" : "third-party-partitioned";
    const observedAt = Date.now();

    // 1. navigator.storage.estimate()
    const estimateResult: RawPageMeasurement["estimate"] = {
      supported: false,
      usage: null,
      quota: null,
      usageDetails: null,
    };
    let persisted: boolean | null = null;
    if (navigator.storage) {
      if (typeof navigator.storage.estimate === "function") {
        estimateResult.supported = true;
        try {
          const est =
            (await navigator.storage.estimate()) as StorageEstimate & {
              usageDetails?: Record<string, number>;
            };
          estimateResult.usage =
            typeof est.usage === "number" && Number.isFinite(est.usage)
              ? est.usage
              : null;
          estimateResult.quota =
            typeof est.quota === "number" && Number.isFinite(est.quota)
              ? est.quota
              : null;
          if (est.usageDetails && typeof est.usageDetails === "object") {
            const clean: Record<string, number> = {};
            for (const [k, v] of Object.entries(est.usageDetails)) {
              if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
                clean[k] = v;
              }
            }
            estimateResult.usageDetails = clean;
          }
        } catch {
          // leave null
        }
      }
      if (typeof navigator.storage.persisted === "function") {
        try {
          persisted = await navigator.storage.persisted();
        } catch {
          persisted = null;
        }
      }
    }

    // 2. Local Storage
    const localResult: RawPageMeasurement["localStorage"] = {
      available: false,
      keyCount: null,
      logicalBytes: null,
    };
    try {
      let bytes = 0;
      const len = window.localStorage.length;
      for (let i = 0; i < len; i += 1) {
        const key = window.localStorage.key(i);
        if (key !== null) {
          const val = window.localStorage.getItem(key) ?? "";
          bytes += (key.length + val.length) * 2;
        }
      }
      localResult.available = true;
      localResult.keyCount = len;
      localResult.logicalBytes = bytes;
    } catch (err) {
      localResult.reason =
        err instanceof Error ? err.message : "Local Storage blocked";
    }

    // 3. Session Storage (tab-scoped)
    const sessionResult: RawPageMeasurement["sessionStorage"] = {
      available: false,
      keyCount: null,
      logicalBytes: null,
    };
    try {
      let bytes = 0;
      const len = window.sessionStorage.length;
      for (let i = 0; i < len; i += 1) {
        const key = window.sessionStorage.key(i);
        if (key !== null) {
          const val = window.sessionStorage.getItem(key) ?? "";
          bytes += (key.length + val.length) * 2;
        }
      }
      sessionResult.available = true;
      sessionResult.keyCount = len;
      sessionResult.logicalBytes = bytes;
    } catch (err) {
      sessionResult.reason =
        err instanceof Error ? err.message : "Session Storage blocked";
    }

    // 4. IndexedDB (discovery only via databases(); never creates a DB)
    const idbResult: RawPageMeasurement["indexedDb"] = {
      available: false,
      dbCount: null,
    };
    try {
      if (
        typeof indexedDB !== "undefined" &&
        typeof indexedDB.databases === "function"
      ) {
        const dbs = await indexedDB.databases();
        idbResult.available = true;
        idbResult.dbCount = dbs.filter((d) => Boolean(d.name)).length;
      } else {
        idbResult.reason = "indexedDB.databases() unsupported";
      }
    } catch (err) {
      idbResult.reason =
        err instanceof Error ? err.message : "IndexedDB unavailable";
    }

    // 5. Cache Storage (bounded measurement; opaque responses stay unknown)
    const cacheResult: RawPageMeasurement["cacheStorage"] = {
      available: false,
      cacheCount: null,
      measuredBytes: null,
      hasOpaque: false,
    };
    try {
      if (typeof caches !== "undefined" && typeof caches.keys === "function") {
        const cacheNames = await caches.keys();
        cacheResult.available = true;
        cacheResult.cacheCount = cacheNames.length;
        let total = 0;
        let inspectedEntries = 0;
        const maxEntriesToMeasure = 200;
        let truncated = false;
        for (const name of cacheNames) {
          const cache = await caches.open(name);
          const keys = await cache.keys();
          for (const req of keys) {
            if (inspectedEntries >= maxEntriesToMeasure) {
              truncated = true;
              break;
            }
            inspectedEntries += 1;
            const res = await cache.match(req);
            if (!res) continue;
            if (res.type === "opaque" || res.type === "opaqueredirect") {
              cacheResult.hasOpaque = true;
              continue;
            }
            const cl = res.headers.get("content-length");
            if (cl !== null && /^\d+$/.test(cl)) {
              total += Number(cl);
            } else {
              try {
                const blob = await res.clone().blob();
                total += blob.size;
              } catch {
                cacheResult.hasOpaque = true;
              }
            }
          }
          if (truncated) break;
        }
        cacheResult.measuredBytes = truncated ? null : total;
        if (truncated) {
          cacheResult.reason =
            "Cache Storage has >200 entries; using browser quota estimate";
        }
      } else {
        cacheResult.reason = "Cache Storage requires secure context";
      }
    } catch (err) {
      cacheResult.reason =
        err instanceof Error ? err.message : "Cache Storage unavailable";
    }

    // 6. OPFS (bounded traversal for logical size; skips without hanging)
    const opfsResult: RawPageMeasurement["opfs"] = {
      available: false,
      fileCount: null,
      logicalBytes: null,
    };
    try {
      if (
        navigator.storage &&
        typeof navigator.storage.getDirectory === "function"
      ) {
        const root = await navigator.storage.getDirectory();
        opfsResult.available = true;
        let fileCount = 0;
        let totalBytes = 0;
        let limitHit = false;
        const maxNodes = 500;
        let visited = 0;

        const walk = async (dir: FileSystemDirectoryHandle): Promise<void> => {
          const iter = (
            dir as FileSystemDirectoryHandle & {
              entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
            }
          ).entries();
          for await (const [, handle] of iter) {
            visited += 1;
            if (visited > maxNodes) {
              limitHit = true;
              return;
            }
            if (handle.kind === "file") {
              fileCount += 1;
              try {
                const file = await (handle as FileSystemFileHandle).getFile();
                totalBytes += file.size;
              } catch {
                limitHit = true;
              }
            } else if (handle.kind === "directory") {
              await walk(handle as FileSystemDirectoryHandle);
              if (limitHit) return;
            }
          }
        };
        await walk(root);
        opfsResult.fileCount = fileCount;
        opfsResult.logicalBytes = limitHit ? null : totalBytes;
        if (limitHit) {
          opfsResult.reason =
            "OPFS tree exceeded bounded scan limit or contained unreadable handles";
        }
      } else {
        opfsResult.reason = "OPFS requires secure context";
      }
    } catch (err) {
      opfsResult.reason =
        err instanceof Error ? err.message : "OPFS unavailable";
    }

    // 7. Service Workers
    const swResult: RawPageMeasurement["serviceWorkers"] = {
      available: false,
      count: null,
    };
    try {
      if ("serviceWorker" in navigator && navigator.serviceWorker) {
        const regs = await navigator.serviceWorker.getRegistrations();
        swResult.available = true;
        swResult.count = regs.length;
      } else {
        swResult.reason = "Service Workers unavailable in this context";
      }
    } catch (err) {
      swResult.reason =
        err instanceof Error ? err.message : "Service Workers blocked";
    }

    // 8. Storage Buckets (feature-detected)
    const bucketsResult: RawPageMeasurement["storageBuckets"] = {
      available: false,
      count: null,
      estimatedBytes: null,
    };
    try {
      const sb = (
        navigator as Navigator & {
          storageBuckets?: {
            keys(): Promise<string[]>;
            open(name: string): Promise<{
              estimate(): Promise<{ usage?: number; quota?: number }>;
            }>;
          };
        }
      ).storageBuckets;
      if (sb && typeof sb.keys === "function") {
        const names = await sb.keys();
        bucketsResult.available = true;
        bucketsResult.count = names.length;
        if (names.length > 0) {
          let sum = 0;
          let anyMeasured = false;
          for (const bName of names.slice(0, 20)) {
            try {
              const bucket = await sb.open(bName);
              const est = await bucket.estimate();
              if (typeof est.usage === "number") {
                sum += est.usage;
                anyMeasured = true;
              }
            } catch {
              // skip unreadable bucket
            }
          }
          bucketsResult.estimatedBytes = anyMeasured ? sum : null;
        } else {
          bucketsResult.estimatedBytes = 0;
        }
      } else {
        bucketsResult.reason = "navigator.storageBuckets not supported";
      }
    } catch (err) {
      bucketsResult.reason =
        err instanceof Error ? err.message : "Storage Buckets unavailable";
    }

    return {
      ok: true,
      data: {
        origin: window.location.origin,
        observedAt,
        partition,
        estimate: estimateResult,
        persisted,
        localStorage: localResult,
        sessionStorage: sessionResult,
        indexedDb: idbResult,
        cacheStorage: cacheResult,
        opfs: opfsResult,
        serviceWorkers: swResult,
        storageBuckets: bucketsResult,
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

/**
 * Document-scoped safe cleanup execution.
 * Revalidates exact origin and top-level first-party partition before mutating.
 * NEVER touches document.cookie or falls back to global deletion.
 */
export async function pageExecuteScopedCleanup(
  expectedOrigin: string,
  targets: CleanableStorageKind[],
): Promise<PageOpResult<CleanupTargetResult[]>> {
  if (window.location.origin !== expectedOrigin) {
    return {
      ok: false,
      errorCode: "NAVIGATION_CHANGED",
      errorMessage: "Origin changed before cleanup execution.",
    };
  }
  if (window.top !== window) {
    return {
      ok: false,
      errorCode: "AMBIGUOUS_PARTITION",
      errorMessage: "Cleanup blocked outside top-level first-party document.",
    };
  }

  const results: CleanupTargetResult[] = [];

  for (const kind of targets) {
    if (kind === "cache-storage") {
      try {
        const names = await caches.keys();
        let removed = 0;
        let failed = 0;
        for (const name of names) {
          const deleted = await caches.delete(name);
          if (deleted) removed += 1;
          else failed += 1;
        }
        results.push({
          kind,
          status: failed > 0 ? "partial" : "deleted",
          itemsRemoved: removed,
        });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          error: {
            code: "EXECUTION_FAILED",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true,
            kind,
          },
        });
      }
    } else if (kind === "local-storage") {
      try {
        const count = window.localStorage.length;
        window.localStorage.clear();
        results.push({ kind, status: "deleted", itemsRemoved: count });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          error: {
            code: "EXECUTION_FAILED",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true,
            kind,
          },
        });
      }
    } else if (kind === "session-storage") {
      try {
        const count = window.sessionStorage.length;
        window.sessionStorage.clear();
        results.push({ kind, status: "deleted", itemsRemoved: count });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          error: {
            code: "EXECUTION_FAILED",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true,
            kind,
          },
        });
      }
    } else if (kind === "indexeddb") {
      try {
        if (typeof indexedDB.databases !== "function") {
          results.push({
            kind,
            status: "unsupported",
            itemsRemoved: null,
            error: {
              code: "UNSUPPORTED_CAPABILITY",
              message: "indexedDB.databases() not supported in this browser.",
              recoverable: false,
              kind,
            },
          });
          continue;
        }
        const dbs = await indexedDB.databases();
        let removed = 0;
        let blockedOrFailed = 0;
        let lastErr = "";
        for (const db of dbs) {
          if (!db.name) continue;
          const dbName = db.name;
          const ok = await new Promise<boolean>((resolve) => {
            const req = indexedDB.deleteDatabase(dbName);
            const timer = setTimeout(() => {
              lastErr = `Database "${dbName}" deletion timed out (active connection).`;
              resolve(false);
            }, 3500);
            req.onsuccess = () => {
              clearTimeout(timer);
              resolve(true);
            };
            req.onerror = () => {
              clearTimeout(timer);
              lastErr = req.error?.message ?? `Failed to delete "${dbName}"`;
              resolve(false);
            };
            req.onblocked = () => {
              clearTimeout(timer);
              lastErr = `Database "${dbName}" is blocked by an active connection.`;
              resolve(false);
            };
          });
          if (ok) removed += 1;
          else blockedOrFailed += 1;
        }
        results.push({
          kind,
          status:
            blockedOrFailed === 0
              ? "deleted"
              : removed > 0
                ? "partial"
                : "failed",
          itemsRemoved: removed,
          ...(blockedOrFailed > 0
            ? {
                error: {
                  code: "DATABASE_BLOCKED",
                  message:
                    lastErr || "One or more IndexedDB databases were blocked.",
                  recoverable: true,
                  kind,
                },
              }
            : {}),
        });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          error: {
            code: "EXECUTION_FAILED",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true,
            kind,
          },
        });
      }
    } else if (kind === "opfs") {
      try {
        const root = await navigator.storage.getDirectory();
        let removed = 0;
        let locked = 0;
        let lastErr = "";
        const iter = (
          root as FileSystemDirectoryHandle & {
            entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
          }
        ).entries();
        const names: string[] = [];
        for await (const [name] of iter) {
          names.push(name);
        }
        for (const name of names) {
          try {
            await root.removeEntry(name, { recursive: true });
            removed += 1;
          } catch (err) {
            locked += 1;
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        results.push({
          kind,
          status: locked === 0 ? "deleted" : removed > 0 ? "partial" : "failed",
          itemsRemoved: removed,
          ...(locked > 0
            ? {
                error: {
                  code: "LOCKED_FILE",
                  message:
                    lastErr ||
                    "One or more OPFS entries are locked by an active worker.",
                  recoverable: true,
                  kind,
                },
              }
            : {}),
        });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          error: {
            code: "EXECUTION_FAILED",
            message: err instanceof Error ? err.message : String(err),
            recoverable: true,
            kind,
          },
        });
      }
    }
  }

  return { ok: true, data: results };
}

// ============================================================================
// Phase 2: OPFS Inspector Page Functions
// ============================================================================

export async function pageOpfsListDirectory(
  expectedOrigin: string,
  dirPath: string,
): Promise<PageOpResult<OpfsEntry[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const root = await navigator.storage.getDirectory();
    let target: FileSystemDirectoryHandle = root;
    const segments = dirPath.split("/").filter(Boolean);
    for (const seg of segments) {
      if (seg === "." || seg === "..") {
        return {
          ok: false,
          errorCode: "ARCHIVE_UNSAFE",
          errorMessage: "Invalid path.",
        };
      }
      target = await target.getDirectoryHandle(seg);
    }

    const entries: OpfsEntry[] = [];
    const iter = (
      target as FileSystemDirectoryHandle & {
        entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
      }
    ).entries();
    for await (const [name, handle] of iter) {
      const fullPath =
        segments.length > 0 ? `${segments.join("/")}/${name}` : name;
      if (handle.kind === "directory") {
        entries.push({
          name,
          path: fullPath,
          kind: "directory",
          bytes: null,
          lastModified: null,
          mimeType: null,
        });
      } else {
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          entries.push({
            name,
            path: fullPath,
            kind: "file",
            bytes: file.size,
            lastModified: file.lastModified || null,
            mimeType: file.type || null,
          });
        } catch {
          entries.push({
            name,
            path: fullPath,
            kind: "file",
            bytes: null,
            lastModified: null,
            mimeType: null,
          });
        }
      }
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return { ok: true, data: entries };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageOpfsListAllFiles(
  expectedOrigin: string,
  maxEntries: number,
): Promise<PageOpResult<OpfsEntry[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const root = await navigator.storage.getDirectory();
    const out: OpfsEntry[] = [];
    const walk = async (
      dir: FileSystemDirectoryHandle,
      prefix: string,
    ): Promise<void> => {
      if (out.length >= maxEntries) return;
      const iter = (
        dir as FileSystemDirectoryHandle & {
          entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
        }
      ).entries();
      for await (const [name, handle] of iter) {
        if (out.length >= maxEntries) return;
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "directory") {
          await walk(handle as FileSystemDirectoryHandle, path);
        } else {
          try {
            const file = await (handle as FileSystemFileHandle).getFile();
            out.push({
              name,
              path,
              kind: "file",
              bytes: file.size,
              lastModified: file.lastModified || null,
              mimeType: file.type || null,
            });
          } catch {
            out.push({
              name,
              path,
              kind: "file",
              bytes: null,
              lastModified: null,
              mimeType: null,
            });
          }
        }
      }
    };
    await walk(root, "");
    return { ok: true, data: out };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageOpfsPreviewFile(
  expectedOrigin: string,
  filePath: string,
  maxBytes: number,
): Promise<PageOpResult<OpfsPreviewResult>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const segments = filePath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid file path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      dir = await dir.getDirectoryHandle(segments[i]!);
    }
    const fh = await dir.getFileHandle(segments[segments.length - 1]!);
    const file = await fh.getFile();

    const lower = file.name.toLowerCase();
    const isRasterImage = /\.(png|jpe?g|gif|webp|bmp|ico)$/.test(lower);
    const isJson = lower.endsWith(".json") || file.type === "application/json";
    // Note: SVG is explicitly previewed as inert text, NEVER as an active image/DOM document!
    const isText =
      isJson ||
      /\.(txt|md|csv|tsv|xml|html?|css|js|ts|tsx|jsx|svg|log|yaml|yml|ini|toml|sql)$/.test(
        lower,
      ) ||
      file.type.startsWith("text/");

    const cap = Math.min(
      Math.max(maxBytes, 1024),
      isRasterImage ? 2 * 1024 * 1024 : 128 * 1024,
    );
    const slice = file.slice(0, Math.min(file.size, cap));
    const buf = new Uint8Array(await slice.arrayBuffer());
    const truncated = file.size > buf.byteLength;

    let mode: OpfsPreviewResult["mode"] = "hex";
    let textContent: string | undefined;
    let hexDump: string | undefined;
    let base64Data: string | undefined;

    if (isRasterImage && !truncated) {
      mode = "image";
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        binary += String.fromCharCode(...buf.subarray(i, i + chunk));
      }
      base64Data = btoa(binary);
    } else if (isText) {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(buf);
      if (isJson && !truncated) {
        try {
          textContent = JSON.stringify(JSON.parse(decoded), null, 2);
          mode = "json";
        } catch {
          textContent = decoded;
          mode = "text";
        }
      } else {
        textContent = decoded;
        mode = "text";
      }
    } else {
      mode = "hex";
      const hexBytes = buf.subarray(0, Math.min(buf.length, 4096));
      const lines: string[] = [];
      for (let offset = 0; offset < hexBytes.length; offset += 16) {
        const row = hexBytes.subarray(offset, offset + 16);
        const addr = offset.toString(16).padStart(8, "0");
        const hex = Array.from(row, (b) => b.toString(16).padStart(2, "0"))
          .join(" ")
          .padEnd(47, " ");
        const ascii = Array.from(row, (b) =>
          b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".",
        ).join("");
        lines.push(`${addr}  ${hex}  |${ascii}|`);
      }
      hexDump = lines.join("\n");
    }

    return {
      ok: true,
      data: {
        path: filePath,
        bytes: file.size,
        previewBytes: buf.byteLength,
        truncated,
        mimeType:
          file.type ||
          (isRasterImage
            ? `image/${lower.split(".").pop()}`
            : isText
              ? "text/plain"
              : "application/octet-stream"),
        mode,
        ...(textContent !== undefined ? { textContent } : {}),
        ...(hexDump !== undefined ? { hexDump } : {}),
        ...(base64Data !== undefined ? { base64Data } : {}),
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

export async function pageOpfsReadChunk(
  expectedOrigin: string,
  filePath: string,
  offset: number,
  length: number,
): Promise<PageOpResult<OpfsChunkResponse>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const segments = filePath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid file path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      dir = await dir.getDirectoryHandle(segments[i]!);
    }
    const fh = await dir.getFileHandle(segments[segments.length - 1]!);
    const file = await fh.getFile();

    const safeOffset = Math.max(0, Math.min(offset, file.size));
    const safeLen = Math.min(Math.max(length, 1), 512 * 1024); // Bounded 512 KiB chunk per message
    const end = Math.min(safeOffset + safeLen, file.size);
    const bytes = new Uint8Array(
      await file.slice(safeOffset, end).arrayBuffer(),
    );
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return {
      ok: true,
      data: {
        path: filePath,
        offset: safeOffset,
        totalBytes: file.size,
        base64: btoa(binary),
        done: end >= file.size,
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

export async function pageOpfsHashFile(
  expectedOrigin: string,
  filePath: string,
  maxHashBytes: number,
): Promise<PageOpResult<{ path: string; sha256: string; bytes: number }>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const segments = filePath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      dir = await dir.getDirectoryHandle(segments[i]!);
    }
    const fh = await dir.getFileHandle(segments[segments.length - 1]!);
    const file = await fh.getFile();
    if (file.size > maxHashBytes) {
      return {
        ok: false,
        errorCode: "RESOURCE_BUDGET_EXCEEDED",
        errorMessage: `File exceeds single-pass WebCrypto hash budget (${maxHashBytes} bytes).`,
      };
    }
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    const hex = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    return {
      ok: true,
      data: { path: filePath, sha256: hex, bytes: file.size },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageOpfsDeleteEntry(
  expectedOrigin: string,
  entryPath: string,
  recursive: boolean,
): Promise<PageOpResult<{ deleted: true; path: string }>> {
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
    const segments = entryPath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      dir = await dir.getDirectoryHandle(segments[i]!);
    }
    await dir.removeEntry(segments[segments.length - 1]!, { recursive });
    return { ok: true, data: { deleted: true, path: entryPath } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isLocked =
      msg.includes("NoModificationAllowedError") ||
      msg.toLowerCase().includes("modification") ||
      msg.toLowerCase().includes("lock");
    return {
      ok: false,
      errorCode: isLocked ? "LOCKED_FILE" : "EXECUTION_FAILED",
      errorMessage: msg,
    };
  }
}

export async function pageOpfsWriteFile(
  expectedOrigin: string,
  entryPath: string,
  base64Content: string,
  append: boolean,
): Promise<PageOpResult<{ writtenBytes: number }>> {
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
    const segments = entryPath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      dir = await dir.getDirectoryHandle(segments[i]!, { create: true });
    }
    const fh = await dir.getFileHandle(segments[segments.length - 1]!, {
      create: true,
    });
    const binary = atob(base64Content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const writable = await fh.createWritable({ keepExistingData: append });
    if (append) {
      const existing = await fh.getFile();
      await writable.seek(existing.size);
    }
    await writable.write(bytes);
    await writable.close();
    return { ok: true, data: { writtenBytes: bytes.byteLength } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// Phase 2: IndexedDB Inspector Page Functions (NEVER auto-creates a DB)
// ============================================================================

export async function pageIdbListDatabases(
  expectedOrigin: string,
): Promise<PageOpResult<IndexedDbInfo[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    if (typeof indexedDB.databases !== "function") {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_CAPABILITY",
        errorMessage: "indexedDB.databases() is not supported in this browser.",
      };
    }
    const dbs = await indexedDB.databases();
    const out: IndexedDbInfo[] = [];

    for (const dbMeta of dbs) {
      if (!dbMeta.name) continue;
      const dbName = dbMeta.name;
      const info = await new Promise<IndexedDbInfo | null>((resolve) => {
        let abortedUpgrade = false;
        const req = indexedDB.open(dbName);
        const timer = setTimeout(() => resolve(null), 3000);
        req.onupgradeneeded = () => {
          // Critical invariant: NEVER accidentally create a database during inspection!
          abortedUpgrade = true;
          req.transaction?.abort();
        };
        req.onerror = () => {
          clearTimeout(timer);
          resolve(null);
        };
        req.onblocked = () => {
          clearTimeout(timer);
          resolve({
            name: dbName,
            version: dbMeta.version ?? 0,
            objectStores: [],
          });
        };
        req.onsuccess = async () => {
          clearTimeout(timer);
          if (abortedUpgrade) {
            resolve(null);
            return;
          }
          const db = req.result;
          try {
            const storeNames = Array.from(db.objectStoreNames);
            const objectStores: IndexedDbInfo["objectStores"][number][] = [];
            if (storeNames.length > 0) {
              const tx = db.transaction(storeNames, "readonly");
              for (const sName of storeNames) {
                const store = tx.objectStore(sName);
                const indexes = Array.from(store.indexNames).map((idxName) => {
                  const idx = store.index(idxName);
                  return {
                    name: idx.name,
                    keyPath: idx.keyPath,
                    unique: idx.unique,
                    multiEntry: idx.multiEntry,
                  };
                });
                const count = await new Promise<number | null>((resCount) => {
                  const cr = store.count();
                  cr.onsuccess = () => resCount(cr.result);
                  cr.onerror = () => resCount(null);
                });
                objectStores.push({
                  name: store.name,
                  keyPath: store.keyPath,
                  autoIncrement: store.autoIncrement,
                  recordCount: count,
                  indexes,
                });
              }
            }
            const version = db.version;
            db.close();
            resolve({ name: dbName, version, objectStores });
          } catch {
            db.close();
            resolve({
              name: dbName,
              version: dbMeta.version ?? 0,
              objectStores: [],
            });
          }
        };
      });
      if (info) out.push(info);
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

export async function pageIdbReadRecords(
  expectedOrigin: string,
  dbName: string,
  storeName: string,
  offset: number,
  limit: number,
  query: string,
): Promise<PageOpResult<IdBRecordsPage>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const existingDbs = await indexedDB.databases();
    if (!existingDbs.some((d) => d.name === dbName)) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: `Database "${dbName}" does not exist.`,
      };
    }

    const TAG = "__frildisk_sc__";
    const sensitiveRe =
      /(token|auth|session|secret|password|passwd|pwd|jwt|bearer|api[_-]?key|credential|cookie|csrf)/i;

    const toB64 = (bytes: Uint8Array): string => {
      let bin = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return btoa(bin);
    };

    const encode = async (
      val: unknown,
      seen: WeakSet<object>,
      depth: number,
    ): Promise<{ encoded: unknown; bytes: number; sensitive: boolean }> => {
      if (depth > 12)
        return {
          encoded: { [TAG]: "truncated-depth" },
          bytes: 0,
          sensitive: false,
        };
      if (val === undefined)
        return { encoded: { [TAG]: "undefined" }, bytes: 0, sensitive: false };
      if (val === null) return { encoded: null, bytes: 0, sensitive: false };
      if (typeof val === "string")
        return { encoded: val, bytes: val.length * 2, sensitive: false };
      if (typeof val === "boolean")
        return { encoded: val, bytes: 4, sensitive: false };
      if (typeof val === "number") {
        if (Number.isNaN(val))
          return {
            encoded: { [TAG]: "number", v: "NaN" },
            bytes: 8,
            sensitive: false,
          };
        if (!Number.isFinite(val))
          return {
            encoded: { [TAG]: "number", v: String(val) },
            bytes: 8,
            sensitive: false,
          };
        return { encoded: val, bytes: 8, sensitive: false };
      }
      if (typeof val === "bigint") {
        return {
          encoded: { [TAG]: "bigint", v: val.toString() },
          bytes: val.toString().length * 2,
          sensitive: false,
        };
      }
      if (typeof val !== "object")
        return { encoded: String(val), bytes: 8, sensitive: false };
      if (seen.has(val))
        return { encoded: { [TAG]: "circular" }, bytes: 0, sensitive: false };
      seen.add(val);
      if (val instanceof Date)
        return {
          encoded: { [TAG]: "date", v: val.getTime() },
          bytes: 8,
          sensitive: false,
        };
      if (val instanceof RegExp) {
        return {
          encoded: { [TAG]: "regexp", source: val.source, flags: val.flags },
          bytes: val.source.length * 2,
          sensitive: false,
        };
      }
      if (val instanceof ArrayBuffer) {
        const u8 = new Uint8Array(val);
        const cap = 64 * 1024;
        if (u8.byteLength > cap) {
          return {
            encoded: {
              [TAG]: "arraybuffer-truncated",
              byteLength: u8.byteLength,
              previewBase64: toB64(u8.subarray(0, 128)),
            },
            bytes: u8.byteLength,
            sensitive: false,
          };
        }
        return {
          encoded: {
            [TAG]: "arraybuffer",
            byteLength: u8.byteLength,
            base64: toB64(u8),
          },
          bytes: u8.byteLength,
          sensitive: false,
        };
      }
      if (ArrayBuffer.isView(val)) {
        const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        const cap = 64 * 1024;
        if (u8.byteLength > cap) {
          return {
            encoded: {
              [TAG]: "typedarray-truncated",
              ctor: val.constructor.name,
              byteLength: u8.byteLength,
              previewBase64: toB64(u8.subarray(0, 128)),
            },
            bytes: u8.byteLength,
            sensitive: false,
          };
        }
        return {
          encoded: {
            [TAG]: "typedarray",
            ctor: val.constructor.name,
            byteLength: u8.byteLength,
            base64: toB64(u8),
          },
          bytes: u8.byteLength,
          sensitive: false,
        };
      }
      if (val instanceof Blob) {
        const cap = 64 * 1024;
        if (val.size > cap) {
          const head = new Uint8Array(await val.slice(0, 128).arrayBuffer());
          return {
            encoded: {
              [TAG]: "blob-truncated",
              size: val.size,
              type: val.type || "application/octet-stream",
              previewBase64: toB64(head),
            },
            bytes: val.size,
            sensitive: false,
          };
        }
        const u8 = new Uint8Array(await val.arrayBuffer());
        return {
          encoded: {
            [TAG]: "blob",
            size: val.size,
            type: val.type || "application/octet-stream",
            base64: toB64(u8),
          },
          bytes: val.size,
          sensitive: false,
        };
      }
      if (val instanceof Map) {
        const entries: [unknown, unknown][] = [];
        let bytes = 0;
        let sensitive = false;
        for (const [k, v] of val.entries()) {
          const ek = await encode(k, seen, depth + 1);
          const ev = await encode(v, seen, depth + 1);
          entries.push([ek.encoded, ev.encoded]);
          bytes += ek.bytes + ev.bytes;
          sensitive = sensitive || ek.sensitive || ev.sensitive;
        }
        return { encoded: { [TAG]: "map", entries }, bytes, sensitive };
      }
      if (val instanceof Set) {
        const values: unknown[] = [];
        let bytes = 0;
        let sensitive = false;
        for (const v of val.values()) {
          const ev = await encode(v, seen, depth + 1);
          values.push(ev.encoded);
          bytes += ev.bytes;
          sensitive = sensitive || ev.sensitive;
        }
        return { encoded: { [TAG]: "set", values }, bytes, sensitive };
      }
      if (Array.isArray(val)) {
        const items: unknown[] = [];
        let bytes = 0;
        let sensitive = false;
        for (const item of val) {
          const ei = await encode(item, seen, depth + 1);
          items.push(ei.encoded);
          bytes += ei.bytes;
          sensitive = sensitive || ei.sensitive;
        }
        return { encoded: items, bytes, sensitive };
      }
      const obj: Record<string, unknown> = {};
      let bytes = 0;
      let sensitive = false;
      for (const [k, v] of Object.entries(val)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype")
          continue;
        if (sensitiveRe.test(k)) sensitive = true;
        const ev = await encode(v, seen, depth + 1);
        obj[k] = ev.encoded;
        bytes += k.length * 2 + ev.bytes;
        sensitive = sensitive || ev.sensitive;
      }
      return { encoded: obj, bytes, sensitive };
    };

    const page = await new Promise<PageOpResult<IdBRecordsPage>>((resolve) => {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => {
        req.transaction?.abort();
      };
      req.onerror = () =>
        resolve({
          ok: false,
          errorCode: "EXECUTION_FAILED",
          errorMessage: req.error?.message ?? "Failed to open database.",
        });
      req.onblocked = () =>
        resolve({
          ok: false,
          errorCode: "DATABASE_BLOCKED",
          errorMessage: "Database connection is blocked.",
        });
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve({
            ok: false,
            errorCode: "NOT_FOUND",
            errorMessage: `Object store "${storeName}" not found.`,
          });
          return;
        }
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        let totalCount: number | null = null;
        const countReq = store.count();
        countReq.onsuccess = () => {
          totalCount = countReq.result;
        };

        const rawItems: { key: unknown; value: unknown }[] = [];
        let skipped = 0;
        let hasMore = false;
        const lowerQuery = query.trim().toLowerCase();
        const safeLimit = Math.min(Math.max(limit, 1), 100);
        const maxScan = 2000;
        let scanned = 0;

        const cursorReq = store.openCursor();
        cursorReq.onerror = () => {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: cursorReq.error?.message ?? "Cursor error.",
          });
        };
        cursorReq.onsuccess = async () => {
          const cursor = cursorReq.result;
          if (!cursor || scanned >= maxScan) {
            db.close();
            const records: IndexedDbRecordItem[] = [];
            for (const item of rawItems) {
              const ek = await encode(item.key, new WeakSet(), 0);
              const ev = await encode(item.value, new WeakSet(), 0);
              records.push({
                key: ek.encoded,
                encodedKey: ek.encoded,
                value: ev.encoded,
                encodedValue: ev.encoded,
                estimatedBytes: ek.bytes + ev.bytes,
                containsSensitiveKeys:
                  ev.sensitive ||
                  (typeof item.key === "string" && sensitiveRe.test(item.key)),
              });
            }
            resolve({
              ok: true,
              data: {
                dbName,
                storeName,
                totalCount,
                offset,
                limit: safeLimit,
                hasMore,
                records,
              },
            });
            return;
          }
          scanned += 1;
          let matched = true;
          if (lowerQuery) {
            const keyStr = String(cursor.key).toLowerCase();
            let valStr = "";
            try {
              valStr = JSON.stringify(cursor.value)?.toLowerCase() ?? "";
            } catch {
              valStr = String(cursor.value).toLowerCase();
            }
            matched =
              keyStr.includes(lowerQuery) || valStr.includes(lowerQuery);
          }
          if (matched) {
            if (skipped < offset) {
              skipped += 1;
            } else if (rawItems.length < safeLimit) {
              rawItems.push({ key: cursor.key, value: cursor.value });
            } else {
              hasMore = true;
              db.close();
              const records: IndexedDbRecordItem[] = [];
              for (const item of rawItems) {
                const ek = await encode(item.key, new WeakSet(), 0);
                const ev = await encode(item.value, new WeakSet(), 0);
                records.push({
                  key: ek.encoded,
                  encodedKey: ek.encoded,
                  value: ev.encoded,
                  encodedValue: ev.encoded,
                  estimatedBytes: ek.bytes + ev.bytes,
                  containsSensitiveKeys:
                    ev.sensitive ||
                    (typeof item.key === "string" &&
                      sensitiveRe.test(item.key)),
                });
              }
              resolve({
                ok: true,
                data: {
                  dbName,
                  storeName,
                  totalCount,
                  offset,
                  limit: safeLimit,
                  hasMore,
                  records,
                },
              });
              return;
            }
          }
          cursor.continue();
        };
      };
    });
    return page;
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageIdbMutate(
  expectedOrigin: string,
  action: "put" | "delete-record" | "clear-store" | "delete-db",
  dbName: string,
  storeName: string,
  encodedKey: unknown,
  encodedValue: unknown,
): Promise<PageOpResult<{ ok: true }>> {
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

    if (action === "delete-db") {
      return await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase(dbName);
        req.onsuccess = () => resolve({ ok: true, data: { ok: true } });
        req.onerror = () =>
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: req.error?.message ?? "Failed to delete database.",
          });
        req.onblocked = () =>
          resolve({
            ok: false,
            errorCode: "DATABASE_BLOCKED",
            errorMessage: "Database deletion blocked by an active connection.",
          });
      });
    }

    const TAG = "__frildisk_sc__";
    const fromB64 = (b64: string): Uint8Array => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
      return u8;
    };
    const decode = (val: unknown): unknown => {
      if (val === null || typeof val !== "object") return val;
      if (Array.isArray(val)) return val.map(decode);
      const o = val as Record<string, unknown>;
      if (typeof o[TAG] === "string") {
        switch (o[TAG]) {
          case "undefined":
            return undefined;
          case "bigint":
            return BigInt(String(o.v));
          case "date":
            return new Date(Number(o.v));
          case "regexp":
            return new RegExp(String(o.source ?? ""), String(o.flags ?? ""));
          case "arraybuffer": {
            const u8 = fromB64(String(o.base64 ?? ""));
            return u8.buffer.slice(
              u8.byteOffset,
              u8.byteOffset + u8.byteLength,
            );
          }
          case "typedarray": {
            const u8 = fromB64(String(o.base64 ?? ""));
            return u8;
          }
          case "blob": {
            const u8 = fromB64(String(o.base64 ?? ""));
            const buf = u8.buffer.slice(
              u8.byteOffset,
              u8.byteOffset + u8.byteLength,
            ) as ArrayBuffer;
            return new Blob([buf], {
              type: String(o.type ?? "application/octet-stream"),
            });
          }
          case "map": {
            const m = new Map();
            if (Array.isArray(o.entries)) {
              for (const [k, v] of o.entries) m.set(decode(k), decode(v));
            }
            return m;
          }
          case "set": {
            const s = new Set();
            if (Array.isArray(o.values)) {
              for (const v of o.values) s.add(decode(v));
            }
            return s;
          }
          default:
            return val;
        }
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(o)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype")
          continue;
        out[k] = decode(v);
      }
      return out;
    };

    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === dbName)) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: `Database "${dbName}" not found.`,
      };
    }

    return await new Promise((resolve) => {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => req.transaction?.abort();
      req.onerror = () =>
        resolve({
          ok: false,
          errorCode: "EXECUTION_FAILED",
          errorMessage: req.error?.message ?? "Open failed.",
        });
      req.onblocked = () =>
        resolve({
          ok: false,
          errorCode: "DATABASE_BLOCKED",
          errorMessage: "Database blocked.",
        });
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve({
            ok: false,
            errorCode: "NOT_FOUND",
            errorMessage: `Store "${storeName}" not found.`,
          });
          return;
        }
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        try {
          if (action === "clear-store") {
            store.clear();
          } else if (action === "delete-record") {
            store.delete(decode(encodedKey) as IDBValidKey);
          } else if (action === "put") {
            const decodedVal = decode(encodedValue);
            if (store.keyPath !== null) {
              store.put(decodedVal);
            } else {
              store.put(decodedVal, decode(encodedKey) as IDBValidKey);
            }
          }
        } catch (err) {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        tx.oncomplete = () => {
          db.close();
          resolve({ ok: true, data: { ok: true } });
        };
        tx.onabort = () => {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: tx.error?.message ?? "Transaction aborted.",
          });
        };
      };
    });
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// Phase 2: Cache Storage Inspector Page Functions
// ============================================================================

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
    const safeLimit = Math.min(Math.max(limit, 1), 100);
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
    const deleted = await cache.delete(entryUrl);
    return { ok: true, data: { deleted } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageCachePutEntry(
  expectedOrigin: string,
  cacheName: string,
  entryUrl: string,
  contentType: string,
  base64Body: string,
): Promise<PageOpResult<{ stored: true }>> {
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
    const binary = atob(base64Body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const cache = await caches.open(cacheName);
    await cache.put(
      entryUrl,
      new Response(bytes, {
        status: 200,
        headers: { "Content-Type": contentType || "application/octet-stream" },
      }),
    );
    return { ok: true, data: { stored: true } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// Phase 2: Web Storage (Local / Session) Page Functions
// ============================================================================

export async function pageWebStorageList(
  expectedOrigin: string,
  area: "local" | "session",
): Promise<PageOpResult<WebStorageItem[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const store =
      area === "local" ? window.localStorage : window.sessionStorage;
    const sensitiveRe =
      /(token|auth|session|secret|password|passwd|pwd|jwt|bearer|api[_-]?key|credential|cookie|csrf)/i;
    const jwtRe =
      /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
    const items: WebStorageItem[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key === null) continue;
      const value = store.getItem(key) ?? "";
      const isSensitive =
        sensitiveRe.test(key) ||
        jwtRe.test(value.trim()) ||
        /^Bearer\s+[A-Za-z0-9._~+/-]{12,}=*$/i.test(value.trim());
      items.push({
        key,
        value,
        redactedValue: isSensitive
          ? `[REDACTED • ${value.length} chars]`
          : value,
        isSensitive,
        logicalBytes: (key.length + value.length) * 2,
      });
    }
    items.sort((a, b) => a.key.localeCompare(b.key));
    return { ok: true, data: items };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageWebStorageMutate(
  expectedOrigin: string,
  area: "local" | "session",
  action: "set" | "delete",
  key: string,
  value: string,
): Promise<PageOpResult<{ ok: true }>> {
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
    const store =
      area === "local" ? window.localStorage : window.sessionStorage;
    if (action === "set") {
      store.setItem(key, value);
    } else {
      store.removeItem(key);
    }
    return { ok: true, data: { ok: true } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// Phase 2: PWA, Local AI Artifacts & Phase 3: Storage Buckets
// ============================================================================

export async function pageInspectPwa(
  expectedOrigin: string,
): Promise<PageOpResult<PwaStorageSummary>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    let persisted: boolean | null = null;
    let estimatedTotalBytes: number | null = null;
    let quotaBytes: number | null = null;
    if (navigator.storage) {
      try {
        persisted = await navigator.storage.persisted();
      } catch {
        persisted = null;
      }
      try {
        const est = await navigator.storage.estimate();
        estimatedTotalBytes = typeof est.usage === "number" ? est.usage : null;
        quotaBytes = typeof est.quota === "number" ? est.quota : null;
      } catch {
        // leave null
      }
    }

    const serviceWorkers: PwaStorageSummary["serviceWorkers"][number][] = [];
    if ("serviceWorker" in navigator && navigator.serviceWorker) {
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        for (const reg of regs) {
          const worker = reg.active ?? reg.waiting ?? reg.installing;
          let scriptOrigin = expectedOrigin;
          try {
            if (worker?.scriptURL)
              scriptOrigin = new URL(worker.scriptURL).origin;
          } catch {
            // keep expected
          }
          serviceWorkers.push({
            scope: reg.scope,
            state: worker?.state ?? "unknown",
            scriptOrigin,
            updateViaCache: reg.updateViaCache,
          });
        }
      } catch {
        // ignore
      }
    }

    const cacheInfos: CacheStorageInfo[] = [];
    if (typeof caches !== "undefined") {
      try {
        const names = await caches.keys();
        for (const name of names) {
          const cache = await caches.open(name);
          const keys = await cache.keys();
          cacheInfos.push({
            name,
            entryCount: keys.length,
            measuredBytes: null,
            opaqueCount: 0,
          });
        }
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      data: {
        origin: window.location.origin,
        persisted,
        serviceWorkers,
        caches: cacheInfos,
        estimatedTotalBytes,
        quotaBytes,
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

export async function pageInspectAiArtifacts(
  expectedOrigin: string,
): Promise<PageOpResult<AiArtifactCandidate[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const candidates: AiArtifactCandidate[] = [];

    const classifyHeader = (
      name: string,
      header: Uint8Array,
      size: number,
    ): {
      format: AiArtifactCandidate["detectedFormat"];
      verification: AiArtifactCandidate["verification"];
      headerInfo?: string;
    } | null => {
      const lower = name.toLowerCase();
      // 1. GGUF magic: 0x47 0x47 0x55 0x46 ("GGUF")
      if (
        header.length >= 8 &&
        header[0] === 0x47 &&
        header[1] === 0x47 &&
        header[2] === 0x55 &&
        header[3] === 0x46
      ) {
        const version = new DataView(
          header.buffer,
          header.byteOffset,
          8,
        ).getUint32(4, true);
        return {
          format: "gguf",
          verification: "header-verified",
          headerInfo: `GGUF v${version}`,
        };
      }
      // 2. WASM magic: 0x00 0x61 0x73 0x6D ("\0asm")
      if (
        header.length >= 8 &&
        header[0] === 0x00 &&
        header[1] === 0x61 &&
        header[2] === 0x73 &&
        header[3] === 0x6d
      ) {
        const version = new DataView(
          header.buffer,
          header.byteOffset,
          8,
        ).getUint32(4, true);
        return {
          format: "wasm",
          verification: "header-verified",
          headerInfo: `WebAssembly binary v${version}`,
        };
      }
      // 3. SafeTensors: 8-byte little-endian header length followed by JSON starting with '{'
      if (header.length >= 16 && lower.endsWith(".safetensors")) {
        const headerLen = Number(
          new DataView(header.buffer, header.byteOffset, 8).getBigUint64(
            0,
            true,
          ),
        );
        if (headerLen > 2 && headerLen < size && header[8] === 0x7b) {
          return {
            format: "safetensors",
            verification: "header-verified",
            headerInfo: `SafeTensors header (${headerLen} B)`,
          };
        }
      }
      // 4. ONNX: protobuf ModelProto typically starts with field 1 varint (0x08 ir_version)
      if (lower.endsWith(".onnx")) {
        const hasProtobufIr =
          header.length >= 2 &&
          header[0] === 0x08 &&
          header[1]! >= 1 &&
          header[1]! <= 20;
        return {
          format: "onnx",
          verification: hasProtobufIr
            ? "header-verified"
            : "filename-candidate",
          ...(hasProtobufIr
            ? { headerInfo: `ONNX protobuf IR v${header[1]}` }
            : {}),
        };
      }
      if (lower.endsWith(".gguf")) {
        return { format: "gguf", verification: "filename-candidate" };
      }
      if (lower.endsWith(".wasm")) {
        return { format: "wasm", verification: "filename-candidate" };
      }
      if (lower.endsWith(".safetensors")) {
        return { format: "safetensors", verification: "filename-candidate" };
      }
      if (
        /\.(bin|weights|pt|pth|tflite|mlmodel|ort|shard)$/.test(lower) ||
        size >= 5 * 1024 * 1024
      ) {
        return {
          format: "binary-candidate",
          verification: "filename-candidate",
        };
      }
      return null;
    };

    // Inspect OPFS
    if (
      navigator.storage &&
      typeof navigator.storage.getDirectory === "function"
    ) {
      try {
        const root = await navigator.storage.getDirectory();
        let visited = 0;
        const walk = async (
          dir: FileSystemDirectoryHandle,
          prefix: string,
        ): Promise<void> => {
          if (visited > 400) return;
          const iter = (
            dir as FileSystemDirectoryHandle & {
              entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
            }
          ).entries();
          for await (const [name, handle] of iter) {
            if (visited > 400) return;
            visited += 1;
            const path = prefix ? `${prefix}/${name}` : name;
            if (handle.kind === "directory") {
              await walk(handle as FileSystemDirectoryHandle, path);
            } else {
              try {
                const file = await (handle as FileSystemFileHandle).getFile();
                const head = new Uint8Array(
                  await file.slice(0, Math.min(file.size, 64)).arrayBuffer(),
                );
                const match = classifyHeader(name, head, file.size);
                if (match) {
                  candidates.push({
                    id: `opfs:${path}`,
                    name,
                    path,
                    storageKind: "opfs",
                    bytes: file.size,
                    detectedFormat: match.format,
                    verification: match.verification,
                    ...(match.headerInfo
                      ? { headerInfo: match.headerInfo }
                      : {}),
                  });
                }
              } catch {
                // skip locked
              }
            }
          }
        };
        await walk(root, "");
      } catch {
        // OPFS unavailable
      }
    }

    // Inspect Cache Storage
    if (typeof caches !== "undefined") {
      try {
        const names = await caches.keys();
        for (const cName of names) {
          const cache = await caches.open(cName);
          const keys = await cache.keys();
          for (const req of keys.slice(0, 150)) {
            const urlObj = new URL(req.url);
            const fileName = urlObj.pathname.split("/").pop() || req.url;
            const res = await cache.match(req);
            if (!res || res.type === "opaque" || res.type === "opaqueredirect")
              continue;
            const clHeader = res.headers.get("content-length");
            const knownLen =
              clHeader && /^\d+$/.test(clHeader) ? Number(clHeader) : null;
            const looksInteresting =
              /\.(onnx|gguf|wasm|safetensors|bin|weights|ort|tflite)$/i.test(
                fileName,
              ) ||
              (knownLen !== null && knownLen >= 5 * 1024 * 1024);
            if (!looksInteresting) continue;
            try {
              const blob = await res.clone().blob();
              const head = new Uint8Array(
                await blob.slice(0, Math.min(blob.size, 64)).arrayBuffer(),
              );
              const match = classifyHeader(fileName, head, blob.size);
              if (match) {
                candidates.push({
                  id: `cache:${cName}:${req.url}`,
                  name: fileName,
                  path: `${cName} → ${urlObj.pathname}`,
                  storageKind: "cache-storage",
                  bytes: blob.size,
                  detectedFormat: match.format,
                  verification: match.verification,
                  ...(match.headerInfo ? { headerInfo: match.headerInfo } : {}),
                });
              }
            } catch {
              // ignore unreadable cache body
            }
          }
        }
      } catch {
        // Cache API unavailable
      }
    }

    candidates.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
    return { ok: true, data: candidates };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageInspectStorageBuckets(
  expectedOrigin: string,
): Promise<PageOpResult<StorageBucketInfo[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const partition =
      window.top === window ? "first-party" : "third-party-partitioned";
    const out: StorageBucketInfo[] = [];

    // Default bucket summary
    let defUsage: number | null = null;
    let defQuota: number | null = null;
    let defPersisted: boolean | null = null;
    if (navigator.storage) {
      try {
        const est = await navigator.storage.estimate();
        defUsage = typeof est.usage === "number" ? est.usage : null;
        defQuota = typeof est.quota === "number" ? est.quota : null;
      } catch {
        // leave null
      }
      try {
        defPersisted = await navigator.storage.persisted();
      } catch {
        defPersisted = null;
      }
    }

    out.push({
      name: "default",
      isDefault: true,
      partition,
      persisted: defPersisted,
      expires: null,
      estimatedUsageBytes: defUsage,
      quotaBytes: defQuota,
      supported: true,
      notes: "Default origin storage bucket managed by navigator.storage.",
    });

    const sb = (
      navigator as Navigator & {
        storageBuckets?: {
          keys(): Promise<string[]>;
          open(name: string): Promise<{
            persisted(): Promise<boolean>;
            expires(): Promise<number | null>;
            estimate(): Promise<{ usage?: number; quota?: number }>;
          }>;
        };
      }
    ).storageBuckets;

    if (!sb || typeof sb.keys !== "function") {
      out.push({
        name: "(named buckets unsupported)",
        isDefault: false,
        partition,
        persisted: null,
        expires: null,
        estimatedUsageBytes: null,
        quotaBytes: null,
        supported: false,
        notes:
          "navigator.storageBuckets is not available in this browser or context. Named bucket enumeration is disabled.",
      });
      return { ok: true, data: out };
    }

    const keys = await sb.keys();
    for (const name of keys) {
      try {
        const bucket = await sb.open(name);
        const [persisted, expires, est] = await Promise.all([
          bucket.persisted().catch(() => null),
          bucket.expires().catch(() => null),
          bucket
            .estimate()
            .catch((): { usage?: number; quota?: number } => ({})),
        ]);
        out.push({
          name,
          isDefault: false,
          partition,
          persisted,
          expires,
          estimatedUsageBytes: typeof est.usage === "number" ? est.usage : null,
          quotaBytes: typeof est.quota === "number" ? est.quota : null,
          supported: true,
          notes: "Named Storage Bucket (read-only metadata inspection).",
        });
      } catch {
        out.push({
          name,
          isDefault: false,
          partition,
          persisted: null,
          expires: null,
          estimatedUsageBytes: null,
          quotaBytes: null,
          supported: false,
          notes: "Unable to open bucket metadata.",
        });
      }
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
