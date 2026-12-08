import type {
  AiArtifactCandidate,
  CacheStorageInfo,
  PwaStorageSummary,
  StorageBucketInfo,
} from "../types";
import type { PageOpResult } from "./types";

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
      if (lower.endsWith(".onnx")) {
        const ir = header[1];
        const hasProtobufIr =
          header.length >= 2 &&
          header[0] === 0x08 &&
          ir !== undefined &&
          ir >= 1 &&
          ir <= 20;
        return {
          format: "onnx",
          verification: hasProtobufIr
            ? "header-verified"
            : "filename-candidate",
          ...(hasProtobufIr ? { headerInfo: `ONNX protobuf IR v${ir}` } : {}),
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
          if (visited > 500) return;
          const iter = (
            dir as FileSystemDirectoryHandle & {
              entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
            }
          ).entries();
          for await (const [name, handle] of iter) {
            if (visited > 500) return;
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
