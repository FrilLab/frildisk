import { sanitizeRelativePath } from "../../core/security/guard";
import { IncrementalSha256, sha256HexSync } from "../../core/security/sha256";
import { createSnapshotManifest } from "../../core/snapshot/manifest";
import { RESOURCE_LIMITS } from "../../core/snapshot/zip-writer";
import {
  pageCacheEntries,
  pageCacheReadEntryForExport,
  pageCachesList,
} from "../../core/storage/adapters/cache-storage";
import { pageIdbListDatabases } from "../../core/storage/adapters/indexeddb";
import {
  pageIdbExportRecordsBatch,
  pageIdbReadBinaryChunk,
} from "../../core/storage/adapters/indexeddb-backup";
import { pageOpfsReadChunk } from "../../core/storage/adapters/opfs";
import { pageWebStorageList } from "../../core/storage/adapters/web-storage";
import {
  DEFAULT_BACKUP_INLINE_BINARY_BYTES,
  SC_TAG,
} from "../../core/storage/structured-clone";
import type {
  CleanableStorageKind,
  SnapshotManifest,
  SnapshotManifestEntry,
  SnapshotOmittedEntry,
} from "../../core/storage/types";
import type { SnapshotExportChunkEvent } from "../../core/transport/protocol";
import { traverseOpfsFiles } from "../handlers/inspection";
import {
  type BackgroundContext,
  base64ToBytes,
  bytesToBase64,
  EXTENSION_VERSION,
} from "../types";
import type { VerifiedDocumentContext } from "./execution-context";

const CHUNK_SIZE = 256 * 1024;

export interface StreamSnapshotExportParams {
  kinds: readonly CleanableStorageKind[];
  includeSensitive: boolean;
  maxOpfsEntries?: number;
  maxTotalBytes?: number;
  signal: AbortSignal;
}

/** Patch a `binary-ref` node matching `targetBinaryIndex` with its verified binaryId & sha256. */
function patchBinaryRefInTree(
  node: unknown,
  targetBinaryIndex: number,
  binaryId: string,
  sha256: string,
): boolean {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (patchBinaryRefInTree(item, targetBinaryIndex, binaryId, sha256)) {
        return true;
      }
    }
    return false;
  }
  const obj = node as Record<string, unknown>;
  if (
    obj[SC_TAG] === "binary-ref" &&
    obj.binaryIndex === targetBinaryIndex &&
    obj.binaryId === "pending"
  ) {
    obj.binaryId = binaryId;
    obj.sha256 = sha256;
    delete obj.binaryIndex;
    return true;
  }
  for (const val of Object.values(obj)) {
    if (patchBinaryRefInTree(val, targetBinaryIndex, binaryId, sha256)) {
      return true;
    }
  }
  return false;
}

/**
 * True end-to-end bounded-memory streaming snapshot exporter (P0-1, P0-4, P0-5, P0-7).
 *
 * Yields 256 KiB `entry-chunk` events with backpressure (the next chunk is never read
 * until the consumer pulls it), enforces live actual exported byte budgets BEFORE and
 * DURING each entry/record/binary, uses lossless IndexedDB serialization with chunked
 * external binary sidecars, preserves Cache Storage variant identity (`Vary` + request
 * headers), and emits the finalized `manifest.json` as the final event.
 */
export async function* streamSnapshotExport(
  ctx: BackgroundContext,
  verified: VerifiedDocumentContext,
  params: StreamSnapshotExportParams,
): AsyncGenerator<SnapshotExportChunkEvent, SnapshotManifest> {
  const maxTotalBytes =
    params.maxTotalBytes ?? RESOURCE_LIMITS.MAX_ZIP_IMPORT_TOTAL_BYTES;
  const maxEntryBytes = RESOURCE_LIMITS.MAX_ZIP_IMPORT_ENTRY_BYTES;

  const entries: SnapshotManifestEntry[] = [];
  const omittedEntries: SnapshotOmittedEntry[] = [];
  let selectedBytes = 0;
  let exportedBytes = 0;
  let entriesCompleted = 0;

  const emitSingleBytesEntry = async function* (
    archivePath: string,
    bytes: Uint8Array,
  ): AsyncGenerator<SnapshotExportChunkEvent> {
    if (bytes.byteLength === 0) {
      yield {
        event: "entry-chunk",
        archivePath,
        base64: "",
        entryDone: true,
        bytesExported: exportedBytes,
        entriesCompleted: entriesCompleted + 1,
      };
      return;
    }
    for (let pos = 0; pos < bytes.byteLength; pos += CHUNK_SIZE) {
      const end = Math.min(pos + CHUNK_SIZE, bytes.byteLength);
      const slice = bytes.subarray(pos, end);
      const entryDone = end >= bytes.byteLength;
      yield {
        event: "entry-chunk",
        archivePath,
        base64: bytesToBase64(slice),
        entryDone,
        bytesExported: exportedBytes + end,
        entriesCompleted: entryDone ? entriesCompleted + 1 : entriesCompleted,
      };
    }
  };

  for (const kind of params.kinds) {
    if (params.signal.aborted) break;

    if (kind === "opfs") {
      const traversal = await traverseOpfsFiles(ctx, verified, {
        ...(params.maxOpfsEntries !== undefined
          ? { maxEntries: params.maxOpfsEntries }
          : {}),
        signal: params.signal,
      });
      omittedEntries.push(...traversal.omittedEntries);

      for (const f of traversal.entries) {
        if (params.signal.aborted) {
          omittedEntries.push({
            kind: "opfs",
            path: f.path,
            reason: "aborted",
            detail: "Export cancelled by user.",
          });
          continue;
        }
        const safeRel = sanitizeRelativePath(f.path);
        if (!safeRel) {
          omittedEntries.push({
            kind: "opfs",
            path: f.path,
            reason: "unsupported-value",
            detail: "OPFS path failed relative path safety check.",
          });
          continue;
        }
        const declaredSize = f.bytes ?? 0;
        selectedBytes += declaredSize;
        if (
          declaredSize > maxEntryBytes ||
          exportedBytes + declaredSize > maxTotalBytes
        ) {
          omittedEntries.push({
            kind: "opfs",
            path: f.path,
            reason: "budget-exceeded",
            detail: `OPFS file (${declaredSize} B) exceeds snapshot export budget.`,
          });
          continue;
        }

        const archivePath = `opfs/${safeRel}`;
        const hasher = new IncrementalSha256();
        let offset = 0;
        let done = false;
        let fileFailed:
          | "aborted"
          | "file-changed-during-export"
          | "read-failed"
          | null = null;
        let budgetHit = false;

        try {
          while (!done) {
            if (params.signal.aborted) {
              fileFailed = "aborted";
              break;
            }
            const chunk = await ctx.execution.execute({
              tabId: verified.context.tabId,
              expectedOrigin: verified.origin,
              operationClass: "export",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              requirePinnedDocument: true,
              func: pageOpfsReadChunk,
              args: [
                verified.origin,
                f.path,
                offset,
                CHUNK_SIZE,
                f.bytes,
                f.lastModified,
              ],
            });
            const bytes = base64ToBytes(chunk.base64);
            // Live actual byte check (never trust declared size blindly!)
            if (
              offset + bytes.byteLength > maxEntryBytes ||
              exportedBytes + offset + bytes.byteLength > maxTotalBytes
            ) {
              budgetHit = true;
              break;
            }
            hasher.update(bytes);
            offset += bytes.byteLength;
            done = chunk.done || bytes.byteLength === 0;
            yield {
              event: "entry-chunk",
              archivePath,
              base64: chunk.base64,
              entryDone: done,
              bytesExported: exportedBytes + offset,
              entriesCompleted: done ? entriesCompleted + 1 : entriesCompleted,
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          fileFailed =
            msg.includes("changed") || msg.includes("modified")
              ? "file-changed-during-export"
              : "read-failed";
          omittedEntries.push({
            kind: "opfs",
            path: f.path,
            reason: fileFailed,
            detail: msg,
          });
          continue;
        }

        if (budgetHit) {
          omittedEntries.push({
            kind: "opfs",
            path: f.path,
            reason: "budget-exceeded",
            detail:
              "OPFS file exceeded live byte budget during streaming read.",
          });
          continue;
        }
        if (fileFailed === "aborted") {
          omittedEntries.push({
            kind: "opfs",
            path: f.path,
            reason: "aborted",
            detail: "Export cancelled during OPFS chunk read.",
          });
          continue;
        }

        exportedBytes += offset;
        entriesCompleted += 1;
        entries.push({
          id: `opfs:${f.path}`,
          kind: "opfs",
          path: f.path,
          bytes: offset,
          sha256: hasher.digestHex(),
          lastModified: f.lastModified,
          mimeType: f.mimeType,
          archivePath,
        });
      }
    } else if (kind === "local-storage" || kind === "session-storage") {
      const area = kind === "local-storage" ? "local" : "session";
      const items = await ctx.execution.execute({
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "export",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
        func: pageWebStorageList,
        args: [verified.origin, area, params.includeSensitive],
      });
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item) continue;
        selectedBytes += item.logicalBytes;
        if (item.isSensitive && !params.includeSensitive) {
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
        if (exportedBytes + payloadBytes.byteLength > maxTotalBytes) {
          omittedEntries.push({
            kind,
            path: item.key,
            reason: "budget-exceeded",
            detail: "Web Storage entry exceeds snapshot export budget.",
          });
          continue;
        }
        const hash = sha256HexSync(payloadBytes);
        const archivePath = `${kind}/entry-${i}.json`;
        yield* emitSingleBytesEntry(archivePath, payloadBytes);
        exportedBytes += payloadBytes.byteLength;
        entriesCompleted += 1;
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
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "export",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
        func: pageIdbListDatabases,
        args: [verified.origin],
      });
      let storeIndex = 0;

      for (const db of dbs) {
        for (const s of db.objectStores) {
          if (params.signal.aborted) break;
          const currentStoreIdx = storeIndex;
          storeIndex += 1;

          const exportedRecords: {
            encodedKey: unknown;
            encodedValue: unknown;
          }[] = [];
          let storeJsonBytesEstimate = 512;
          let offset = 0;
          let hasMore = true;
          let binSeq = 0;

          while (hasMore && !params.signal.aborted) {
            const batch = await ctx.execution.execute({
              tabId: verified.context.tabId,
              expectedOrigin: verified.origin,
              operationClass: "export",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              requirePinnedDocument: true,
              func: pageIdbExportRecordsBatch,
              args: [
                verified.origin,
                db.name,
                s.name,
                offset,
                50,
                DEFAULT_BACKUP_INLINE_BINARY_BYTES,
                params.includeSensitive,
              ],
            });

            for (const om of batch.omittedRecords) {
              omittedEntries.push({
                kind: "indexeddb",
                path: `${db.name}/${s.name}#${om.keySummary}`,
                reason: om.reason,
                detail: om.detail,
              });
            }

            for (const rec of batch.records) {
              if (params.signal.aborted) {
                omittedEntries.push({
                  kind: "indexeddb",
                  path: `${db.name}/${s.name}#${rec.keySummary}`,
                  reason: "aborted",
                  detail: "Export cancelled during IndexedDB traversal.",
                });
                continue;
              }
              selectedBytes += rec.estimatedBytes;

              // Stream each external binary (>64 KiB) directly into its own binary archive entry!
              let binaryFailed = false;
              for (const binMeta of rec.externalBinaries) {
                if (
                  binMeta.byteLength > maxEntryBytes ||
                  exportedBytes + storeJsonBytesEstimate + binMeta.byteLength >
                    maxTotalBytes
                ) {
                  omittedEntries.push({
                    kind: "indexeddb",
                    path: `${db.name}/${s.name}#${rec.keySummary}`,
                    reason: "budget-exceeded",
                    detail: `IndexedDB binary (${binMeta.byteLength} B) exceeds snapshot export budget.`,
                  });
                  binaryFailed = true;
                  break;
                }

                const binaryId = `idb-s${currentStoreIdx}-b${binSeq}`;
                binSeq += 1;
                const binArchivePath = `indexeddb-blobs/store-${currentStoreIdx}/${binaryId}.bin`;
                const hasher = new IncrementalSha256();
                let binOffset = 0;
                let binDone = false;

                try {
                  while (!binDone) {
                    if (params.signal.aborted) {
                      throw new Error("Export cancelled during binary read.");
                    }
                    const chunk = await ctx.execution.execute({
                      tabId: verified.context.tabId,
                      expectedOrigin: verified.origin,
                      operationClass: "export",
                      pinnedContext: verified.context,
                      pinnedPartition: verified.partition,
                      requirePinnedDocument: true,
                      func: pageIdbReadBinaryChunk,
                      args: [
                        verified.origin,
                        db.name,
                        s.name,
                        rec.encodedKey,
                        binMeta.binaryIndex,
                        binOffset,
                        CHUNK_SIZE,
                        DEFAULT_BACKUP_INLINE_BINARY_BYTES,
                      ],
                    });
                    const bytes = base64ToBytes(chunk.base64);
                    if (
                      binOffset + bytes.byteLength > maxEntryBytes ||
                      exportedBytes + binOffset + bytes.byteLength >
                        maxTotalBytes
                    ) {
                      throw new Error(
                        "Live byte budget exceeded during IDB binary read.",
                      );
                    }
                    hasher.update(bytes);
                    binOffset += bytes.byteLength;
                    binDone = chunk.done || bytes.byteLength === 0;
                    yield {
                      event: "entry-chunk",
                      archivePath: binArchivePath,
                      base64: chunk.base64,
                      entryDone: binDone,
                      bytesExported: exportedBytes + binOffset,
                      entriesCompleted: binDone
                        ? entriesCompleted + 1
                        : entriesCompleted,
                    };
                  }
                } catch (err) {
                  omittedEntries.push({
                    kind: "indexeddb",
                    path: `${db.name}/${s.name}#${rec.keySummary}`,
                    reason: params.signal.aborted ? "aborted" : "read-failed",
                    detail: err instanceof Error ? err.message : String(err),
                  });
                  binaryFailed = true;
                  break;
                }

                const binSha256 = hasher.digestHex();
                if (
                  !patchBinaryRefInTree(
                    rec.encodedValue,
                    binMeta.binaryIndex,
                    binaryId,
                    binSha256,
                  )
                ) {
                  omittedEntries.push({
                    kind: "indexeddb",
                    path: `${db.name}/${s.name}#${rec.keySummary}`,
                    reason: "read-failed",
                    detail:
                      "Failed to bind binary-ref descriptor during export.",
                  });
                  binaryFailed = true;
                  break;
                }

                exportedBytes += binOffset;
                entriesCompleted += 1;
                entries.push({
                  id: `idb-blob:${currentStoreIdx}:${binaryId}`,
                  kind: "indexeddb",
                  path: `${db.name}/${s.name}#blob/${binaryId}`,
                  bytes: binOffset,
                  sha256: binSha256,
                  archivePath: binArchivePath,
                  metadata: {
                    binarySidecar: true,
                    binaryId,
                    dbName: db.name,
                    storeName: s.name,
                    binaryKind: binMeta.kind,
                  },
                });
              }

              if (binaryFailed) continue;

              // Check actual record JSON budget BEFORE appending (never accumulate unbounded stores!)
              const recJsonSize = new TextEncoder().encode(
                JSON.stringify({
                  encodedKey: rec.encodedKey,
                  encodedValue: rec.encodedValue,
                }),
              ).byteLength;
              if (
                storeJsonBytesEstimate + recJsonSize > maxEntryBytes ||
                exportedBytes + storeJsonBytesEstimate + recJsonSize >
                  maxTotalBytes
              ) {
                omittedEntries.push({
                  kind: "indexeddb",
                  path: `${db.name}/${s.name}#${rec.keySummary}`,
                  reason: "budget-exceeded",
                  detail: "IndexedDB record exceeds live snapshot byte budget.",
                });
                continue;
              }
              storeJsonBytesEstimate += recJsonSize + 2;
              exportedRecords.push({
                encodedKey: rec.encodedKey,
                encodedValue: rec.encodedValue,
              });
            }

            hasMore = batch.hasMore;
            offset = batch.nextOffset;
            if (
              batch.records.length === 0 &&
              batch.omittedRecords.length === 0
            ) {
              break;
            }
          }

          const payloadBytes = new TextEncoder().encode(
            JSON.stringify({
              codecVersion: 2,
              dbName: db.name,
              version: db.version,
              storeName: s.name,
              keyPath: s.keyPath,
              autoIncrement: s.autoIncrement,
              indexes: s.indexes,
              records: exportedRecords,
            }),
          );
          if (exportedBytes + payloadBytes.byteLength > maxTotalBytes) {
            omittedEntries.push({
              kind: "indexeddb",
              path: `${db.name}/${s.name}`,
              reason: "budget-exceeded",
              detail: "IndexedDB store payload exceeds snapshot export budget.",
            });
            continue;
          }
          const hash = sha256HexSync(payloadBytes);
          const archivePath = `indexeddb/store-${currentStoreIdx}.json`;
          yield* emitSingleBytesEntry(archivePath, payloadBytes);
          exportedBytes += payloadBytes.byteLength;
          entriesCompleted += 1;
          entries.push({
            id: `idb:${db.name}:${s.name}`,
            kind: "indexeddb",
            path: `${db.name}/${s.name}`,
            bytes: payloadBytes.byteLength,
            sha256: hash,
            archivePath,
            metadata: {
              codecVersion: 2,
              dbName: db.name,
              version: db.version,
              storeName: s.name,
              recordCount: exportedRecords.length,
            },
          });
        }
      }
    } else if (kind === "cache-storage") {
      const list = await ctx.execution.execute({
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "export",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
        func: pageCachesList,
        args: [verified.origin],
      });
      let cacheIdx = 0;
      const seenCachePaths = new Set<string>();

      for (const c of list) {
        let offset = 0;
        let hasMore = true;
        while (hasMore && !params.signal.aborted) {
          const page = await ctx.execution.execute({
            tabId: verified.context.tabId,
            expectedOrigin: verified.origin,
            operationClass: "export",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            requirePinnedDocument: true,
            func: pageCacheEntries,
            args: [verified.origin, c.name, offset, 100],
          });

          for (const ce of page.entries) {
            if (params.signal.aborted) break;
            const entryIndex = ce.entryIndex ?? offset;
            const remainingBudget = Math.max(
              0,
              Math.min(maxEntryBytes, maxTotalBytes - exportedBytes),
            );
            try {
              const exported = await ctx.execution.execute({
                tabId: verified.context.tabId,
                expectedOrigin: verified.origin,
                operationClass: "export",
                pinnedContext: verified.context,
                pinnedPartition: verified.partition,
                requirePinnedDocument: true,
                func: pageCacheReadEntryForExport,
                args: [
                  verified.origin,
                  c.name,
                  entryIndex,
                  ce.url,
                  ce.method,
                  remainingBudget,
                  params.includeSensitive,
                ],
              });

              if (exported.omitReason) {
                omittedEntries.push({
                  kind: "cache-storage",
                  path: `${c.name}/${ce.url}`,
                  reason: exported.omitReason,
                  detail:
                    exported.omitDetail ??
                    "Cache entry cannot be faithfully exported.",
                });
                continue;
              }

              selectedBytes += exported.bytes;
              const payloadBytes = new TextEncoder().encode(
                JSON.stringify(exported),
              );
              if (exportedBytes + payloadBytes.byteLength > maxTotalBytes) {
                omittedEntries.push({
                  kind: "cache-storage",
                  path: `${c.name}/${ce.url}`,
                  reason: "budget-exceeded",
                  detail: "Cache entry exceeds snapshot export budget.",
                });
                continue;
              }

              // Disambiguate multiple Vary variants of the same URL deterministically!
              const baseLogicalPath = `${c.name}/${ce.url}`;
              const logicalPath = seenCachePaths.has(baseLogicalPath)
                ? `${baseLogicalPath}#variant-${entryIndex}`
                : baseLogicalPath;
              seenCachePaths.add(logicalPath);

              const hash = sha256HexSync(payloadBytes);
              const archivePath = `cache-storage/entry-${cacheIdx}.json`;
              cacheIdx += 1;
              yield* emitSingleBytesEntry(archivePath, payloadBytes);
              exportedBytes += payloadBytes.byteLength;
              entriesCompleted += 1;
              entries.push({
                id: `cache:${c.name}:${ce.method}:${entryIndex}:${ce.url}`,
                kind: "cache-storage",
                path: logicalPath,
                bytes: payloadBytes.byteLength,
                sha256: hash,
                mimeType: ce.contentType,
                archivePath,
                metadata: {
                  cacheName: c.name,
                  method: ce.method,
                  status: exported.status,
                  vary: exported.vary,
                  variantIndex: entryIndex,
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
    includedKinds: params.kinds,
    entries,
    omittedEntries,
    selectedBytes,
    exportedBytes,
    sensitiveIncluded: params.includeSensitive,
    extensionVersion: EXTENSION_VERSION,
  });

  // P1: Never persist incognito snapshot metadata to normal IndexedDB history!
  if (!verified.context.incognito) {
    await ctx.store.putSnapshot(manifest);
  }

  yield {
    event: params.signal.aborted ? "cancelled" : "manifest",
    manifest,
    done: true,
  };
  return manifest;
}
