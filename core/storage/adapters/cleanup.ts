import type { CleanableStorageKind, CleanupTargetResult } from "../types";
import type { PageOpResult } from "./types";

/**
 * Document-scoped safe cleanup execution.
 * Revalidates exact origin and top-level first-party partition before mutating.
 * NEVER touches document.cookie or falls back to global deletion.
 * Reports blocked IndexedDB deletions honestly as `pending` (`pendingBrowserDeletion: true`)
 * since the browser queues deleteDatabase() until active connections close.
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
        let logicalBytes = 0;
        let bytesKnown = true;
        for (const name of names) {
          try {
            const c = await caches.open(name);
            const keys = await c.keys();
            for (const req of keys.slice(0, 200)) {
              const res = await c.match(req);
              if (
                !res ||
                res.type === "opaque" ||
                res.type === "opaqueredirect"
              ) {
                bytesKnown = false;
                continue;
              }
              const cl = res.headers.get("content-length");
              if (cl && /^\d+$/.test(cl)) logicalBytes += Number(cl);
              else bytesKnown = false;
            }
          } catch {
            bytesKnown = false;
          }
          const deleted = await caches.delete(name);
          if (deleted) removed += 1;
          else failed += 1;
        }
        results.push({
          kind,
          status: failed > 0 ? "partial" : "deleted",
          itemsRemoved: removed,
          logicalRemovedBytes: bytesKnown ? logicalBytes : null,
        });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          logicalRemovedBytes: null,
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
        let logicalBytes = 0;
        for (let i = 0; i < count; i += 1) {
          const k = window.localStorage.key(i);
          if (k !== null) {
            logicalBytes +=
              (k.length + (window.localStorage.getItem(k) ?? "").length) * 2;
          }
        }
        window.localStorage.clear();
        results.push({
          kind,
          status: "deleted",
          itemsRemoved: count,
          logicalRemovedBytes: logicalBytes,
        });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          logicalRemovedBytes: null,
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
        let logicalBytes = 0;
        for (let i = 0; i < count; i += 1) {
          const k = window.sessionStorage.key(i);
          if (k !== null) {
            logicalBytes +=
              (k.length + (window.sessionStorage.getItem(k) ?? "").length) * 2;
          }
        }
        window.sessionStorage.clear();
        results.push({
          kind,
          status: "deleted",
          itemsRemoved: count,
          logicalRemovedBytes: logicalBytes,
        });
      } catch (err) {
        results.push({
          kind,
          status: "failed",
          itemsRemoved: null,
          logicalRemovedBytes: null,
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
            logicalRemovedBytes: null,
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
        let pendingCount = 0;
        let failedCount = 0;
        let lastErr = "";

        for (const db of dbs) {
          if (!db.name) continue;
          const dbName = db.name;
          const outcome = await new Promise<"deleted" | "pending" | "failed">(
            (resolve) => {
              let settled = false;
              const req = indexedDB.deleteDatabase(dbName);
              const timer = setTimeout(() => {
                if (!settled) {
                  settled = true;
                  lastErr = `Database "${dbName}" deletion is pending in the browser because an active connection has not closed; it will complete once connections close.`;
                  resolve("pending");
                }
              }, 3000);
              req.onsuccess = () => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolve("deleted");
                }
              };
              req.onerror = () => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  lastErr =
                    req.error?.message ?? `Failed to delete "${dbName}"`;
                  resolve("failed");
                }
              };
              req.onblocked = () => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  lastErr = `Database "${dbName}" deletion is blocked by an active connection and remains queued by the browser until that connection closes.`;
                  resolve("pending");
                }
              };
            },
          );
          if (outcome === "deleted") removed += 1;
          else if (outcome === "pending") pendingCount += 1;
          else failedCount += 1;
        }

        const status: CleanupTargetResult["status"] =
          pendingCount > 0 && removed === 0 && failedCount === 0
            ? "pending"
            : pendingCount > 0 || (failedCount > 0 && removed > 0)
              ? "partial"
              : failedCount > 0
                ? "failed"
                : "deleted";

        results.push({
          kind,
          status,
          itemsRemoved: removed,
          logicalRemovedBytes: null,
          ...(pendingCount > 0 ? { pendingBrowserDeletion: true } : {}),
          ...(pendingCount > 0 || failedCount > 0
            ? {
                error: {
                  code: "DATABASE_BLOCKED",
                  message:
                    lastErr ||
                    "One or more IndexedDB databases are blocked or pending deletion.",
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
          logicalRemovedBytes: null,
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
        let logicalBytes = 0;
        let bytesKnown = true;
        let lastErr = "";

        const measureDir = async (
          dir: FileSystemDirectoryHandle,
        ): Promise<number> => {
          let sum = 0;
          const iter = (
            dir as FileSystemDirectoryHandle & {
              entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
            }
          ).entries();
          for await (const [, h] of iter) {
            if (h.kind === "file") {
              try {
                sum += (await (h as FileSystemFileHandle).getFile()).size;
              } catch {
                bytesKnown = false;
              }
            } else {
              sum += await measureDir(h as FileSystemDirectoryHandle);
            }
          }
          return sum;
        };

        const iter = (
          root as FileSystemDirectoryHandle & {
            entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
          }
        ).entries();
        const entries: [string, FileSystemHandle][] = [];
        for await (const pair of iter) {
          entries.push(pair);
        }
        for (const [name, handle] of entries) {
          let entrySize = 0;
          try {
            entrySize =
              handle.kind === "file"
                ? (await (handle as FileSystemFileHandle).getFile()).size
                : await measureDir(handle as FileSystemDirectoryHandle);
          } catch {
            bytesKnown = false;
          }
          try {
            await root.removeEntry(name, { recursive: true });
            removed += 1;
            logicalBytes += entrySize;
          } catch (err) {
            locked += 1;
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        results.push({
          kind,
          status: locked === 0 ? "deleted" : removed > 0 ? "partial" : "failed",
          itemsRemoved: removed,
          logicalRemovedBytes: bytesKnown ? logicalBytes : null,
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
          logicalRemovedBytes: null,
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
