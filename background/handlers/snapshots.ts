import { sanitizeRelativePath } from "../../core/security/guard";
import { IncrementalSha256, sha256HexSync } from "../../core/security/sha256";
import { createSnapshotManifest } from "../../core/snapshot/manifest";
import {
  pageCacheEntries,
  pageCacheReadEntryForExport,
  pageCachesList,
} from "../../core/storage/adapters/cache-storage";
import {
  pageIdbListDatabases,
  pageIdbReadRecords,
} from "../../core/storage/adapters/indexeddb";
import { pageOpfsReadChunk } from "../../core/storage/adapters/opfs";
import { pageWebStorageList } from "../../core/storage/adapters/web-storage";
import type {
  SnapshotManifestEntry,
  SnapshotOmittedEntry,
} from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
  FullSnapshotExportBundle,
} from "../../core/transport/protocol";
import {
  type BackgroundContext,
  base64ToBytes,
  bytesToBase64,
  EXTENSION_VERSION,
  ok,
} from "../types";
import { listAllOpfsFilesPaginated } from "./inspection";

const MAX_FULL_BUNDLE_BYTES = 64 * 1024 * 1024; // Explicit 64 MiB transport bundle ceiling; anything over is reported in omittedEntries, never silently dropped.

export async function handleSnapshotsMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "LIST_SNAPSHOTS":
      return ok(await ctx.store.getSnapshots());

    case "DELETE_SNAPSHOT":
      await ctx.store.deleteSnapshot(request.snapshotId);
      return ok({ deleted: true });

    case "CREATE_METADATA_SNAPSHOT": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const entries: SnapshotManifestEntry[] = [];
      const omittedEntries: SnapshotOmittedEntry[] = [];

      for (const kind of request.kinds) {
        if (kind === "opfs") {
          const files = await listAllOpfsFilesPaginated(
            ctx,
            request.tabId,
            verified.origin,
            10_000,
          );
          for (const f of files) {
            entries.push({
              id: `opfs:${f.path}`,
              kind: "opfs",
              path: f.path,
              bytes: f.bytes,
              lastModified: f.lastModified,
              mimeType: f.mimeType,
            });
          }
        } else if (kind === "local-storage" || kind === "session-storage") {
          const area = kind === "local-storage" ? "local" : "session";
          const items = await ctx.execution.execute({
            tabId: request.tabId,
            expectedOrigin: verified.origin,
            operationClass: "read-only",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            func: pageWebStorageList,
            args: [verified.origin, area, false],
          });
          for (const item of items) {
            entries.push({
              id: `${kind}:${item.key}`,
              kind,
              path: item.key,
              bytes: item.logicalBytes,
              metadata: { isSensitive: item.isSensitive },
            });
          }
        } else if (kind === "cache-storage") {
          const list = await ctx.execution.execute({
            tabId: request.tabId,
            expectedOrigin: verified.origin,
            operationClass: "read-only",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            func: pageCachesList,
            args: [verified.origin],
          });
          for (const c of list) {
            let offset = 0;
            let hasMore = true;
            while (hasMore) {
              const page = await ctx.execution.execute({
                tabId: request.tabId,
                expectedOrigin: verified.origin,
                operationClass: "read-only",
                pinnedContext: verified.context,
                pinnedPartition: verified.partition,
                func: pageCacheEntries,
                args: [verified.origin, c.name, offset, 200],
              });
              for (const ce of page.entries) {
                entries.push({
                  id: `cache:${c.name}:${ce.method}:${ce.url}`,
                  kind: "cache-storage",
                  path: `${c.name}/${ce.url}`,
                  bytes: ce.contentLength,
                  mimeType: ce.contentType,
                  metadata: {
                    opaque: ce.opaque,
                    status: ce.status,
                    method: ce.method,
                  },
                });
              }
              hasMore = page.hasMore;
              offset += page.entries.length;
              if (page.entries.length === 0) break;
            }
          }
        } else if (kind === "indexeddb") {
          const dbs = await ctx.execution.execute({
            tabId: request.tabId,
            expectedOrigin: verified.origin,
            operationClass: "read-only",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            func: pageIdbListDatabases,
            args: [verified.origin],
          });
          for (const db of dbs) {
            for (const s of db.objectStores) {
              entries.push({
                id: `idb:${db.name}:${s.name}`,
                kind: "indexeddb",
                path: `${db.name}/${s.name}`,
                bytes: null,
                metadata: {
                  version: db.version,
                  recordCount: s.recordCount,
                  autoIncrement: s.autoIncrement,
                },
              });
            }
          }
        }
      }

      const manifest = createSnapshotManifest({
        mode: "metadata",
        origin: verified.origin,
        partition: verified.partition,
        includedKinds: request.kinds,
        entries,
        omittedEntries,
        extensionVersion: EXTENSION_VERSION,
      });
      await ctx.store.putSnapshot(manifest);
      return ok(manifest);
    }

    case "EXPORT_FULL_SNAPSHOT_DATA": {
      const reqId = request.requestId ?? `snap-exp-${Date.now()}`;
      const ctrl = ctx.operations.registerAbort(reqId);
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const includeSensitive = Boolean(request.includeSensitive);
      const selectedSet = request.selectedPaths
        ? new Set(request.selectedPaths)
        : null;

      const entries: SnapshotManifestEntry[] = [];
      const omittedEntries: SnapshotOmittedEntry[] = [];
      const filesBase64: Record<string, string> = {};
      let selectedBytes = 0;
      let exportedBytes = 0;

      try {
        for (const kind of request.kinds) {
          if (ctrl.signal.aborted) {
            omittedEntries.push({
              kind,
              path: "*",
              reason: "aborted",
              detail: "Export cancelled by user.",
            });
            break;
          }

          if (kind === "opfs") {
            const files = await listAllOpfsFilesPaginated(
              ctx,
              request.tabId,
              verified.origin,
              10_000,
            );
            for (const f of files) {
              if (ctrl.signal.aborted) {
                omittedEntries.push({
                  kind: "opfs",
                  path: f.path,
                  reason: "aborted",
                  detail: "Export cancelled by user.",
                });
                continue;
              }
              if (selectedSet && !selectedSet.has(f.path)) continue;
              const safeRel = sanitizeRelativePath(f.path);
              if (!safeRel) {
                omittedEntries.push({
                  kind: "opfs",
                  path: f.path,
                  reason: "unsupported-value",
                  detail: "OPFS file path failed relative path safety check.",
                });
                continue;
              }
              if (f.bytes === null) {
                omittedEntries.push({
                  kind: "opfs",
                  path: f.path,
                  reason: "locked-file",
                  detail:
                    "File could not be read (possibly locked by an active worker).",
                });
                continue;
              }
              selectedBytes += f.bytes;
              if (exportedBytes + f.bytes > MAX_FULL_BUNDLE_BYTES) {
                omittedEntries.push({
                  kind: "opfs",
                  path: f.path,
                  reason: "budget-exceeded",
                  detail: `Exceeds in-extension snapshot bundle ceiling (${MAX_FULL_BUNDLE_BYTES} B). Export directly via OPFS streaming ZIP.`,
                });
                continue;
              }

              try {
                const hasher = new IncrementalSha256();
                const chunks: Uint8Array[] = [];
                let offset = 0;
                let done = false;
                while (!done) {
                  if (ctrl.signal.aborted) break;
                  const chunk = await ctx.execution.execute({
                    tabId: request.tabId,
                    expectedOrigin: verified.origin,
                    operationClass: "export",
                    pinnedContext: verified.context,
                    pinnedPartition: verified.partition,
                    func: pageOpfsReadChunk,
                    args: [verified.origin, f.path, offset, 256 * 1024],
                  });
                  const bytes = base64ToBytes(chunk.base64);
                  hasher.update(bytes);
                  chunks.push(bytes);
                  offset += bytes.byteLength;
                  done = chunk.done || bytes.byteLength === 0;
                }
                if (ctrl.signal.aborted) {
                  omittedEntries.push({
                    kind: "opfs",
                    path: f.path,
                    reason: "aborted",
                    detail: "Export cancelled during chunk read.",
                  });
                  continue;
                }
                const full = new Uint8Array(offset);
                let pos = 0;
                for (const c of chunks) {
                  full.set(c, pos);
                  pos += c.byteLength;
                }
                const hash = hasher.digestHex();
                const archivePath = `opfs/${safeRel}`;
                filesBase64[archivePath] = bytesToBase64(full);
                exportedBytes += full.byteLength;
                entries.push({
                  id: `opfs:${f.path}`,
                  kind: "opfs",
                  path: f.path,
                  bytes: full.byteLength,
                  sha256: hash,
                  lastModified: f.lastModified,
                  mimeType: f.mimeType,
                  archivePath,
                });
              } catch (err) {
                omittedEntries.push({
                  kind: "opfs",
                  path: f.path,
                  reason: "read-failed",
                  detail: err instanceof Error ? err.message : String(err),
                });
              }
            }
          } else if (kind === "local-storage" || kind === "session-storage") {
            const area = kind === "local-storage" ? "local" : "session";
            const items = await ctx.execution.execute({
              tabId: request.tabId,
              expectedOrigin: verified.origin,
              operationClass: "export",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              func: pageWebStorageList,
              args: [verified.origin, area, includeSensitive],
            });
            for (let i = 0; i < items.length; i += 1) {
              const item = items[i];
              if (!item) continue;
              selectedBytes += item.logicalBytes;
              if (item.isSensitive && !includeSensitive) {
                omittedEntries.push({
                  kind,
                  path: item.key,
                  reason: "sensitive-excluded-by-default",
                  detail:
                    "Sensitive key excluded from snapshot by default. Enable explicit opt-in to include.",
                });
                continue;
              }
              const payloadBytes = new TextEncoder().encode(
                JSON.stringify({ key: item.key, value: item.value ?? "" }),
              );
              const hash = sha256HexSync(payloadBytes);
              const archivePath = `${kind}/entry-${i}.json`;
              filesBase64[archivePath] = bytesToBase64(payloadBytes);
              exportedBytes += payloadBytes.byteLength;
              entries.push({
                id: `${kind}:${item.key}`,
                kind,
                path: item.key,
                bytes: payloadBytes.byteLength,
                sha256: hash,
                archivePath,
              });
            }
          } else if (kind === "indexeddb") {
            const dbs = await ctx.execution.execute({
              tabId: request.tabId,
              expectedOrigin: verified.origin,
              operationClass: "export",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              func: pageIdbListDatabases,
              args: [verified.origin],
            });
            let storeIndex = 0;
            for (const db of dbs) {
              for (const s of db.objectStores) {
                // Full pagination across ALL records (no 100-record truncation!)
                const allRecords: {
                  encodedKey: unknown;
                  encodedValue: unknown;
                }[] = [];
                let offset = 0;
                let hasMore = true;
                while (hasMore && !ctrl.signal.aborted) {
                  const page = await ctx.execution.execute({
                    tabId: request.tabId,
                    expectedOrigin: verified.origin,
                    operationClass: "export",
                    pinnedContext: verified.context,
                    pinnedPartition: verified.partition,
                    func: pageIdbReadRecords,
                    args: [
                      verified.origin,
                      db.name,
                      s.name,
                      offset,
                      200,
                      "",
                      256 * 1024,
                    ],
                  });
                  for (const r of page.records) {
                    if (r.containsSensitiveKeys && !includeSensitive) {
                      omittedEntries.push({
                        kind: "indexeddb",
                        path: `${db.name}/${s.name}#${JSON.stringify(r.encodedKey)}`,
                        reason: "sensitive-excluded-by-default",
                        detail:
                          "IndexedDB record containing sensitive key name excluded by default.",
                      });
                      continue;
                    }
                    allRecords.push({
                      encodedKey: r.encodedKey,
                      encodedValue: r.encodedValue,
                    });
                  }
                  hasMore = page.hasMore;
                  offset += page.records.length;
                  if (page.records.length === 0) break;
                }

                const payloadBytes = new TextEncoder().encode(
                  JSON.stringify({
                    dbName: db.name,
                    version: db.version,
                    storeName: s.name,
                    keyPath: s.keyPath,
                    autoIncrement: s.autoIncrement,
                    indexes: s.indexes,
                    records: allRecords,
                  }),
                );
                selectedBytes += payloadBytes.byteLength;
                if (
                  exportedBytes + payloadBytes.byteLength >
                  MAX_FULL_BUNDLE_BYTES
                ) {
                  omittedEntries.push({
                    kind: "indexeddb",
                    path: `${db.name}/${s.name}`,
                    reason: "budget-exceeded",
                    detail:
                      "IndexedDB store exceeds snapshot bundle size ceiling.",
                  });
                  continue;
                }
                const hash = sha256HexSync(payloadBytes);
                const archivePath = `indexeddb/store-${storeIndex}.json`;
                storeIndex += 1;
                filesBase64[archivePath] = bytesToBase64(payloadBytes);
                exportedBytes += payloadBytes.byteLength;
                entries.push({
                  id: `idb:${db.name}:${s.name}`,
                  kind: "indexeddb",
                  path: `${db.name}/${s.name}`,
                  bytes: payloadBytes.byteLength,
                  sha256: hash,
                  archivePath,
                  metadata: {
                    dbName: db.name,
                    version: db.version,
                    storeName: s.name,
                    recordCount: allRecords.length,
                  },
                });
              }
            }
          } else if (kind === "cache-storage") {
            const list = await ctx.execution.execute({
              tabId: request.tabId,
              expectedOrigin: verified.origin,
              operationClass: "export",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              func: pageCachesList,
              args: [verified.origin],
            });
            let cacheIdx = 0;
            for (const c of list) {
              let offset = 0;
              let hasMore = true;
              while (hasMore && !ctrl.signal.aborted) {
                const page = await ctx.execution.execute({
                  tabId: request.tabId,
                  expectedOrigin: verified.origin,
                  operationClass: "export",
                  pinnedContext: verified.context,
                  pinnedPartition: verified.partition,
                  func: pageCacheEntries,
                  args: [verified.origin, c.name, offset, 100],
                });
                for (const ce of page.entries) {
                  if (ce.opaque) {
                    omittedEntries.push({
                      kind: "cache-storage",
                      path: `${c.name}/${ce.url}`,
                      reason: "opaque-response-unreadable",
                      detail:
                        "Opaque cross-origin cache responses cannot be read or backed up by browser security rules.",
                    });
                    continue;
                  }
                  const entryLen = ce.contentLength ?? 0;
                  selectedBytes += entryLen;
                  if (exportedBytes + entryLen > MAX_FULL_BUNDLE_BYTES) {
                    omittedEntries.push({
                      kind: "cache-storage",
                      path: `${c.name}/${ce.url}`,
                      reason: "budget-exceeded",
                      detail:
                        "Cache entry exceeds snapshot bundle size ceiling.",
                    });
                    continue;
                  }
                  try {
                    const exported = await ctx.execution.execute({
                      tabId: request.tabId,
                      expectedOrigin: verified.origin,
                      operationClass: "export",
                      pinnedContext: verified.context,
                      pinnedPartition: verified.partition,
                      func: pageCacheReadEntryForExport,
                      args: [
                        verified.origin,
                        c.name,
                        ce.url,
                        ce.method,
                        16 * 1024 * 1024,
                        includeSensitive,
                      ],
                    });
                    if (exported.opaque) {
                      omittedEntries.push({
                        kind: "cache-storage",
                        path: `${c.name}/${ce.url}`,
                        reason: "opaque-response-unreadable",
                        detail: "Opaque cross-origin cache response excluded.",
                      });
                      continue;
                    }
                    const payloadBytes = new TextEncoder().encode(
                      JSON.stringify(exported),
                    );
                    const hash = sha256HexSync(payloadBytes);
                    const archivePath = `cache-storage/entry-${cacheIdx}.json`;
                    cacheIdx += 1;
                    filesBase64[archivePath] = bytesToBase64(payloadBytes);
                    exportedBytes += payloadBytes.byteLength;
                    entries.push({
                      id: `cache:${c.name}:${ce.method}:${ce.url}`,
                      kind: "cache-storage",
                      path: `${c.name}/${ce.url}`,
                      bytes: payloadBytes.byteLength,
                      sha256: hash,
                      mimeType: ce.contentType,
                      archivePath,
                      metadata: {
                        cacheName: c.name,
                        method: ce.method,
                        status: ce.status,
                      },
                    });
                  } catch (err) {
                    omittedEntries.push({
                      kind: "cache-storage",
                      path: `${c.name}/${ce.url}`,
                      reason: "read-failed",
                      detail: err instanceof Error ? err.message : String(err),
                    });
                  }
                }
                hasMore = page.hasMore;
                offset += page.entries.length;
                if (page.entries.length === 0) break;
              }
            }
          }
        }

        const manifest = createSnapshotManifest({
          mode: "full",
          origin: verified.origin,
          partition: verified.partition,
          includedKinds: request.kinds,
          entries,
          omittedEntries,
          selectedBytes,
          exportedBytes,
          sensitiveIncluded: includeSensitive,
          extensionVersion: EXTENSION_VERSION,
        });
        await ctx.store.putSnapshot(manifest);
        return ok<FullSnapshotExportBundle>({ manifest, filesBase64 });
      } finally {
        ctx.operations.clearAbort(reqId);
      }
    }

    default:
      return null;
  }
}
