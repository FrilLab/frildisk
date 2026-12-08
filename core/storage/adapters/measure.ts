import type { RawPageMeasurement } from "../../measurement/normalize";
import type { PageOpResult } from "./types";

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
            const res = await cache.match(req, { ignoreVary: false });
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

    // 6. OPFS (bounded traversal for logical size)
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
        const maxNodes = 1000;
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

    // 8. Storage Buckets (feature-detected, reported separately without double-counting default bucket)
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
