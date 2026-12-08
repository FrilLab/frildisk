import { loadSettings } from "../../core/persistence/settings";
import { sha256HexSync } from "../../core/security/sha256";
import { revalidateRestoreExecution } from "../../core/snapshot/restore";
import {
  type ExportedCacheEntryPayload,
  pageCachePutEntry,
} from "../../core/storage/adapters/cache-storage";
import {
  type ExpectedIdbIndexSchema,
  pageIdbClearStagedBinaries,
  pageIdbMutate,
  pageIdbStageBinaryChunk,
} from "../../core/storage/adapters/indexeddb-mutate";
import { pageOpfsWriteFile } from "../../core/storage/adapters/opfs";
import { pageWebStorageMutate } from "../../core/storage/adapters/web-storage";
import {
  type BackupBinaryRef,
  validateBackupValueStrict,
} from "../../core/storage/structured-clone";
import type { RestoreResult, StorageError } from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { handleRestoreStagingMessage } from "../services/restore-staging";
import {
  type BackgroundContext,
  bytesToBase64,
  ok,
  toStorageError,
} from "../types";

const IDB_STAGE_CHUNK_BYTES = 256 * 1024;

interface DecodedIdbStorePayload {
  codecVersion?: number;
  dbName: string;
  version?: number;
  storeName: string;
  keyPath?: string | readonly string[] | null;
  autoIncrement?: boolean;
  indexes?: readonly ExpectedIdbIndexSchema[];
  records: { encodedKey: unknown; encodedValue: unknown }[];
}

function makeBlockedResult(
  planId: string,
  snapshotId: string,
  origin: string,
  startedAt: number,
  error: StorageError,
): RestoreResult {
  return {
    planId,
    snapshotId,
    origin,
    startedAt,
    finishedAt: Date.now(),
    status: "blocked",
    restoredCount: 0,
    restoredFiles: 0,
    restoredRecords: 0,
    restoredWebStorage: 0,
    restoredCacheEntries: 0,
    skippedCount: 0,
    failedCount: 0,
    unsupportedCount: 0,
    partialStores: [],
    errors: [error],
  };
}

export async function handleRestoreMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  const stagedResp = await handleRestoreStagingMessage(ctx, request);
  if (stagedResp !== null) {
    return stagedResp;
  }

  if (request.type !== "EXECUTE_RESTORE_PLAN") {
    return null;
  }

  const startedAt = Date.now();
  const staged = ctx.operations.consumeRestorePlan(request.planId);
  if (!staged) {
    return ok<RestoreResult>(
      makeBlockedResult(request.planId, "unknown", "unknown", startedAt, {
        code: "NOT_FOUND",
        message:
          "Restore plan not found, expired, invalidated, or already executed (single-use). Run Dry Run Plan again.",
        recoverable: true,
      }),
    );
  }

  const { plan, manifest, payloads, expectedHashes } = staged;
  const lock = ctx.mutations.acquireMutation(
    plan.targetOrigin,
    plan.partition,
    `restore:${plan.id}`,
  );
  if (!lock.ok) {
    return ok<RestoreResult>(
      makeBlockedResult(
        plan.id,
        plan.snapshotId,
        plan.targetOrigin,
        startedAt,
        lock.error,
      ),
    );
  }

  try {
    const settings = await loadSettings();
    const tabId = plan.context?.tabId;
    const tab =
      tabId !== undefined
        ? await chrome.tabs.get(tabId).catch(() => null)
        : null;
    let liveDocumentId: string | undefined;
    let hasPerm = false;
    if (tab?.id !== undefined && tab.url) {
      try {
        const live = await ctx.execution.resolveDocumentContext(
          tab.id,
          plan.targetOrigin,
        );
        liveDocumentId = live.context.documentId;
        hasPerm = true;
      } catch {
        hasPerm = false;
      }
    }

    const reval = revalidateRestoreExecution({
      plan,
      userConfirmed: request.userConfirmed,
      overwriteRiskAcknowledged: request.overwriteRiskAcknowledged,
      protectedOrigins: settings.protectedOrigins,
      hasPermission: hasPerm,
      liveUrl: tab?.url,
      ...(tab?.id !== undefined ? { liveTabId: tab.id } : {}),
      ...(liveDocumentId !== undefined ? { liveDocumentId } : {}),
    });

    if (!reval.ok || tabId === undefined || !plan.context) {
      return ok<RestoreResult>(
        makeBlockedResult(
          plan.id,
          plan.snapshotId,
          plan.targetOrigin,
          startedAt,
          reval.ok
            ? {
                code: "STALE_DOCUMENT",
                message: "Restore plan is missing verified document context.",
                recoverable: true,
              }
            : reval.error,
        ),
      );
    }

    const idbBinaryPayloads = new Map<
      string,
      { bytes: Uint8Array; sha256: string }
    >();
    for (const entry of manifest.entries) {
      if (
        entry.kind === "indexeddb" &&
        entry.metadata?.binarySidecar === true &&
        typeof entry.metadata.binaryId === "string" &&
        entry.archivePath
      ) {
        const bytes = payloads[entry.archivePath];
        const hash = expectedHashes[entry.archivePath];
        if (bytes && hash) {
          idbBinaryPayloads.set(entry.metadata.binaryId, {
            bytes,
            sha256: hash,
          });
        }
      }
    }

    let restoredFiles = 0;
    let restoredRecords = 0;
    let restoredWebStorage = 0;
    let restoredCacheEntries = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let unsupportedCount = 0;
    const partialStores: string[] = [];
    const errors: StorageError[] = [];

    for (const item of plan.items) {
      if (
        item.entry.kind === "indexeddb" &&
        item.entry.metadata?.binarySidecar === true
      ) {
        continue;
      }
      if (item.action === "skip") {
        skippedCount += 1;
        continue;
      }
      const archivePath = item.entry.archivePath;
      const bytes = archivePath ? payloads[archivePath] : undefined;
      const expectedHash = archivePath
        ? expectedHashes[archivePath]
        : undefined;
      if (!bytes || !expectedHash) {
        failedCount += 1;
        errors.push({
          code: "ARCHIVE_UNSAFE",
          message: `Missing verified payload/hash for ${item.entry.path}.`,
          recoverable: false,
        });
        continue;
      }

      if (sha256HexSync(bytes) !== expectedHash) {
        failedCount += 1;
        errors.push({
          code: "ARCHIVE_UNSAFE",
          message: `Payload digest changed before write for ${item.entry.path}.`,
          recoverable: false,
        });
        continue;
      }

      try {
        if (item.entry.kind === "opfs") {
          const writeRes = await ctx.execution.execute({
            tabId,
            expectedOrigin: plan.targetOrigin,
            operationClass: "destructive",
            pinnedContext: plan.context,
            pinnedPartition: plan.partition,
            requirePinnedDocument: true,
            func: pageOpfsWriteFile,
            args: [
              plan.targetOrigin,
              item.entry.path,
              bytesToBase64(bytes),
              plan.conflictPolicy,
            ],
          });
          if (writeRes.skipped) skippedCount += 1;
          else restoredFiles += 1;
        } else if (
          item.entry.kind === "local-storage" ||
          item.entry.kind === "session-storage"
        ) {
          const area =
            item.entry.kind === "local-storage" ? "local" : "session";
          const decoded = JSON.parse(
            new TextDecoder("utf-8").decode(bytes),
          ) as { key: string; value: string };
          if (
            typeof decoded?.key !== "string" ||
            typeof decoded?.value !== "string" ||
            decoded.key !== item.entry.path
          ) {
            throw {
              code: "MALFORMED_DATA",
              message: `Web Storage payload key "${String(decoded?.key)}" does not match manifest path "${item.entry.path}".`,
              recoverable: false,
            } satisfies StorageError;
          }
          const writeRes = await ctx.execution.execute({
            tabId,
            expectedOrigin: plan.targetOrigin,
            operationClass: "destructive",
            pinnedContext: plan.context,
            pinnedPartition: plan.partition,
            requirePinnedDocument: true,
            func: pageWebStorageMutate,
            args: [
              plan.targetOrigin,
              area,
              "set",
              item.entry.path,
              decoded.value,
              plan.conflictPolicy,
            ],
          });
          if (writeRes.skipped) skippedCount += 1;
          else restoredWebStorage += 1;
        } else if (item.entry.kind === "cache-storage") {
          const decoded = JSON.parse(
            new TextDecoder("utf-8").decode(bytes),
          ) as ExportedCacheEntryPayload;
          if (decoded.opaque || decoded.omitReason) {
            unsupportedCount += 1;
            continue;
          }
          const expectedPrefix = `${decoded.cacheName}/${decoded.url}`;
          if (
            item.entry.path !== expectedPrefix &&
            !item.entry.path.startsWith(`${expectedPrefix}#variant-`)
          ) {
            throw {
              code: "MALFORMED_DATA",
              message: `Cache Storage payload destination "${expectedPrefix}" does not match manifest path "${item.entry.path}".`,
              recoverable: false,
            } satisfies StorageError;
          }
          const writeRes = await ctx.execution.execute({
            tabId,
            expectedOrigin: plan.targetOrigin,
            operationClass: "destructive",
            pinnedContext: plan.context,
            pinnedPartition: plan.partition,
            requirePinnedDocument: true,
            func: pageCachePutEntry,
            args: [
              plan.targetOrigin,
              decoded.cacheName,
              decoded.url,
              decoded.method || "GET",
              decoded.status || 200,
              decoded.statusText || "OK",
              decoded.headers ?? [],
              decoded.bodyBase64,
              plan.conflictPolicy,
              decoded.requestHeaders ?? [],
            ],
          });
          if (writeRes.skipped) skippedCount += 1;
          else restoredCacheEntries += 1;
        } else if (item.entry.kind === "indexeddb") {
          const decoded = JSON.parse(
            new TextDecoder("utf-8").decode(bytes),
          ) as DecodedIdbStorePayload;
          const expectedStorePath = `${decoded?.dbName}/${decoded?.storeName}`;
          if (
            !decoded ||
            typeof decoded.dbName !== "string" ||
            typeof decoded.storeName !== "string" ||
            !Array.isArray(decoded.records) ||
            expectedStorePath !== item.entry.path
          ) {
            throw {
              code: "MALFORMED_DATA",
              message: `IndexedDB payload destination "${expectedStorePath}" does not match manifest path "${item.entry.path}".`,
              recoverable: false,
            } satisfies StorageError;
          }

          const binaryRefsPerRecord: BackupBinaryRef[][] = [];
          for (const rec of decoded.records) {
            const kCheck = validateBackupValueStrict(rec.encodedKey);
            if (!kCheck.ok) throw kCheck.error;
            const refs: BackupBinaryRef[] = [];
            const vCheck = validateBackupValueStrict(rec.encodedValue, refs);
            if (!vCheck.ok) throw vCheck.error;
            for (const ref of refs) {
              const stagedBin = idbBinaryPayloads.get(ref.binaryId);
              if (!stagedBin) {
                throw {
                  code: "ARCHIVE_UNSAFE",
                  message: `Missing verified binary sidecar "${ref.binaryId}" for ${expectedStorePath}.`,
                  recoverable: false,
                } satisfies StorageError;
              }
              if (
                stagedBin.bytes.byteLength !== ref.byteLength ||
                sha256HexSync(stagedBin.bytes) !== ref.sha256
              ) {
                throw {
                  code: "ARCHIVE_UNSAFE",
                  message: `Binary sidecar "${ref.binaryId}" failed size/SHA-256 verification.`,
                  recoverable: false,
                } satisfies StorageError;
              }
            }
            binaryRefsPerRecord.push(refs);
          }

          let storeCommitted = 0;
          let storeFailed = 0;
          const transferId = `idb-tx-${plan.id}-${Math.random().toString(36).slice(2, 7)}`;

          for (let rIdx = 0; rIdx < decoded.records.length; rIdx += 1) {
            const rec = decoded.records[rIdx];
            const refs = binaryRefsPerRecord[rIdx] ?? [];
            if (!rec) continue;
            try {
              if (refs.length > 0) {
                for (const ref of refs) {
                  const stagedBin = idbBinaryPayloads.get(ref.binaryId);
                  if (!stagedBin) continue;
                  let off = 0;
                  let first = true;
                  while (off < stagedBin.bytes.byteLength || first) {
                    const end = Math.min(
                      off + IDB_STAGE_CHUNK_BYTES,
                      stagedBin.bytes.byteLength,
                    );
                    await ctx.execution.execute({
                      tabId,
                      expectedOrigin: plan.targetOrigin,
                      operationClass: "destructive",
                      pinnedContext: plan.context,
                      pinnedPartition: plan.partition,
                      requirePinnedDocument: true,
                      func: pageIdbStageBinaryChunk,
                      args: [
                        plan.targetOrigin,
                        transferId,
                        ref.binaryId,
                        bytesToBase64(stagedBin.bytes.subarray(off, end)),
                        first,
                      ],
                    });
                    first = false;
                    off = end;
                  }
                }
              }

              const mutRes = await ctx.execution.execute({
                tabId,
                expectedOrigin: plan.targetOrigin,
                operationClass: "destructive",
                pinnedContext: plan.context,
                pinnedPartition: plan.partition,
                requirePinnedDocument: true,
                func: pageIdbMutate,
                args: [
                  plan.targetOrigin,
                  "put",
                  decoded.dbName,
                  decoded.storeName,
                  rec.encodedKey,
                  rec.encodedValue,
                  {
                    conflictPolicy: plan.conflictPolicy,
                    ...(decoded.version !== undefined
                      ? { expectedVersion: decoded.version }
                      : {}),
                    ...(decoded.keyPath !== undefined
                      ? { expectedKeyPath: decoded.keyPath }
                      : {}),
                    ...(decoded.autoIncrement !== undefined
                      ? { expectedAutoIncrement: decoded.autoIncrement }
                      : {}),
                    ...(decoded.indexes !== undefined
                      ? { expectedIndexes: decoded.indexes }
                      : {}),
                    ...(refs.length > 0
                      ? { binaryTransferId: transferId }
                      : {}),
                  },
                ],
              });

              if (mutRes.skipped) {
                skippedCount += 1;
              } else {
                restoredRecords += 1;
                storeCommitted += 1;
              }
            } catch (recErr) {
              failedCount += 1;
              storeFailed += 1;
              errors.push(toStorageError(recErr, plan.targetOrigin));
            } finally {
              if (refs.length > 0) {
                await ctx.execution
                  .execute({
                    tabId,
                    expectedOrigin: plan.targetOrigin,
                    operationClass: "read-only",
                    pinnedContext: plan.context,
                    pinnedPartition: plan.partition,
                    requirePinnedDocument: true,
                    func: pageIdbClearStagedBinaries,
                    args: [plan.targetOrigin, transferId],
                  })
                  .catch(() => null);
              }
            }
          }

          if (storeCommitted > 0 && storeFailed > 0) {
            partialStores.push(expectedStorePath);
          }
        }
      } catch (err) {
        failedCount += 1;
        errors.push(toStorageError(err, plan.targetOrigin));
      }
    }

    const restoredCount =
      restoredFiles +
      restoredRecords +
      restoredWebStorage +
      restoredCacheEntries;
    const status: RestoreResult["status"] =
      failedCount === 0
        ? "completed"
        : restoredCount > 0 || skippedCount > 0
          ? "partial"
          : "failed";

    return ok<RestoreResult>({
      planId: plan.id,
      snapshotId: plan.snapshotId,
      origin: plan.targetOrigin,
      startedAt,
      finishedAt: Date.now(),
      status,
      restoredCount,
      restoredFiles,
      restoredRecords,
      restoredWebStorage,
      restoredCacheEntries,
      skippedCount,
      failedCount,
      unsupportedCount,
      partialStores,
      errors,
    });
  } finally {
    lock.handle.release();
  }
}
