import { loadSettings } from "../../core/persistence/settings";
import { sha256HexSync } from "../../core/security/sha256";
import { validateSnapshotManifest } from "../../core/snapshot/manifest";
import {
  buildRestorePlan,
  revalidateRestoreExecution,
} from "../../core/snapshot/restore";
import {
  type ExportedCacheEntryPayload,
  pageCacheEntries,
  pageCachePutEntry,
  pageCachesList,
} from "../../core/storage/adapters/cache-storage";
import { pageIdbMutate } from "../../core/storage/adapters/indexeddb";
import { pageOpfsWriteFile } from "../../core/storage/adapters/opfs";
import {
  pageWebStorageList,
  pageWebStorageMutate,
} from "../../core/storage/adapters/web-storage";
import type {
  CleanableStorageKind,
  RestoreResult,
  StorageError,
} from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import {
  type BackgroundContext,
  base64ToBytes,
  fail,
  ok,
  toStorageError,
} from "../types";
import { listAllOpfsFilesPaginated } from "./inspection";

export async function handleRestoreMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "PREPARE_RESTORE_PLAN": {
      const validation = validateSnapshotManifest(request.manifest);
      if (!validation.valid || !validation.manifest) {
        return fail({
          code: "MALFORMED_DATA",
          message: `Invalid snapshot manifest: ${validation.errors.join("; ")}`,
          recoverable: false,
        });
      }
      const manifest = validation.manifest;

      // Verify EVERY restorable entry's staged payload SHA-256 right now in background!
      const verifiedPayloads: Record<string, string> = {};
      const expectedHashes: Record<string, string> = {};
      for (const entry of manifest.entries) {
        if (!entry.archivePath) continue;
        const b64 = request.payloads[entry.archivePath];
        if (typeof b64 !== "string") {
          return fail({
            code: "MALFORMED_DATA",
            message: `Missing staged payload for "${entry.archivePath}".`,
            recoverable: false,
          });
        }
        if (!entry.sha256) {
          return fail({
            code: "ARCHIVE_UNSAFE",
            message: `Entry "${entry.path}" is missing required SHA-256 digest.`,
            recoverable: false,
          });
        }
        const actualHash = sha256HexSync(base64ToBytes(b64));
        if (actualHash.toLowerCase() !== entry.sha256.toLowerCase()) {
          return fail({
            code: "ARCHIVE_UNSAFE",
            message: `Payload integrity check failed for "${entry.archivePath}" (hash mismatch).`,
            recoverable: false,
          });
        }
        verifiedPayloads[entry.archivePath] = b64;
        expectedHashes[entry.archivePath] = entry.sha256.toLowerCase();
      }

      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const settings = await loadSettings();
      const existingPaths = new Set<string>();

      try {
        const opfsFiles = await listAllOpfsFilesPaginated(
          ctx,
          request.tabId,
          verified.origin,
          5000,
        );
        for (const f of opfsFiles) existingPaths.add(`opfs:${f.path}`);
      } catch {
        // OPFS unavailable
      }
      for (const area of ["local", "session"] as const) {
        try {
          const items = await ctx.execution.execute({
            tabId: request.tabId,
            expectedOrigin: verified.origin,
            operationClass: "read-only",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            func: pageWebStorageList,
            args: [verified.origin, area, false],
          });
          const k: CleanableStorageKind =
            area === "local" ? "local-storage" : "session-storage";
          for (const item of items) existingPaths.add(`${k}:${item.key}`);
        } catch {
          // WebStorage unavailable
        }
      }
      try {
        const cachesList = await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: verified.origin,
          operationClass: "read-only",
          pinnedContext: verified.context,
          pinnedPartition: verified.partition,
          func: pageCachesList,
          args: [verified.origin],
        });
        for (const c of cachesList) {
          const page = await ctx.execution.execute({
            tabId: request.tabId,
            expectedOrigin: verified.origin,
            operationClass: "read-only",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            func: pageCacheEntries,
            args: [verified.origin, c.name, 0, 200],
          });
          for (const ce of page.entries) {
            existingPaths.add(`cache-storage:${c.name}/${ce.url}`);
          }
        }
      } catch {
        // Cache Storage unavailable
      }

      const plan = buildRestorePlan({
        manifest,
        targetOrigin: verified.origin,
        context: verified.context,
        partition: verified.partition,
        existingPaths,
        conflictPolicy: request.conflictPolicy,
        protectedOrigins: settings.protectedOrigins,
      });

      if (plan.valid) {
        ctx.operations.saveRestorePlan({
          plan,
          manifest,
          payloads: verifiedPayloads,
          expectedHashes,
          consumed: false,
        });
      }
      return ok(plan);
    }

    case "EXECUTE_RESTORE_PLAN": {
      const startedAt = Date.now();
      const staged = ctx.operations.consumeRestorePlan(request.planId);
      if (!staged) {
        return ok<RestoreResult>({
          planId: request.planId,
          snapshotId: "unknown",
          origin: "unknown",
          startedAt,
          finishedAt: Date.now(),
          status: "blocked",
          restoredCount: 0,
          skippedCount: 0,
          failedCount: 0,
          errors: [
            {
              code: "NOT_FOUND",
              message:
                "Restore plan not found, expired, invalidated, or already executed (single-use). Run Dry Run Plan again.",
              recoverable: true,
            },
          ],
        });
      }

      const { plan, payloads, expectedHashes } = staged;
      const lockKey = `restore:${plan.targetOrigin}`;
      if (!ctx.operations.acquireLock(lockKey)) {
        return ok<RestoreResult>({
          planId: plan.id,
          snapshotId: plan.snapshotId,
          origin: plan.targetOrigin,
          startedAt,
          finishedAt: Date.now(),
          status: "blocked",
          restoredCount: 0,
          skippedCount: 0,
          failedCount: 0,
          errors: [
            {
              code: "EXECUTION_FAILED",
              message: `Another restore is already in progress for ${plan.targetOrigin}.`,
              recoverable: true,
              origin: plan.targetOrigin,
            },
          ],
        });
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
          return ok<RestoreResult>({
            planId: plan.id,
            snapshotId: plan.snapshotId,
            origin: plan.targetOrigin,
            startedAt,
            finishedAt: Date.now(),
            status: "blocked",
            restoredCount: 0,
            skippedCount: 0,
            failedCount: 0,
            errors: [
              reval.ok
                ? {
                    code: "STALE_DOCUMENT",
                    message:
                      "Restore plan is missing verified document context.",
                    recoverable: true,
                  }
                : reval.error,
            ],
          });
        }

        let restoredCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        const errors: StorageError[] = [];

        for (const item of plan.items) {
          if (item.action === "skip") {
            skippedCount += 1;
            continue;
          }
          const archivePath = item.entry.archivePath;
          const b64 = archivePath ? payloads[archivePath] : undefined;
          const expectedHash = archivePath
            ? expectedHashes[archivePath]
            : undefined;
          if (!b64 || !expectedHash) {
            failedCount += 1;
            errors.push({
              code: "ARCHIVE_UNSAFE",
              message: `Missing verified payload/hash for ${item.entry.path}.`,
              recoverable: false,
            });
            continue;
          }

          // Re-verify payload hash right before writing
          const liveHash = sha256HexSync(base64ToBytes(b64));
          if (liveHash !== expectedHash) {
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
              // Pass original path + immutable plan.conflictPolicy so live races are caught right at write!
              const writeRes = await ctx.execution.execute({
                tabId,
                expectedOrigin: plan.targetOrigin,
                operationClass: "destructive",
                pinnedContext: plan.context,
                pinnedPartition: plan.partition,
                func: pageOpfsWriteFile,
                args: [
                  plan.targetOrigin,
                  item.entry.path,
                  b64,
                  plan.conflictPolicy,
                ],
              });
              if (writeRes.skipped) skippedCount += 1;
              else restoredCount += 1;
            } else if (
              item.entry.kind === "local-storage" ||
              item.entry.kind === "session-storage"
            ) {
              const area =
                item.entry.kind === "local-storage" ? "local" : "session";
              const decoded = JSON.parse(
                new TextDecoder("utf-8").decode(base64ToBytes(b64)),
              ) as { key: string; value: string };
              const writeRes = await ctx.execution.execute({
                tabId,
                expectedOrigin: plan.targetOrigin,
                operationClass: "destructive",
                pinnedContext: plan.context,
                pinnedPartition: plan.partition,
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
              else restoredCount += 1;
            } else if (item.entry.kind === "cache-storage") {
              const decoded = JSON.parse(
                new TextDecoder("utf-8").decode(base64ToBytes(b64)),
              ) as ExportedCacheEntryPayload;
              if (decoded.opaque) {
                skippedCount += 1;
                continue;
              }
              const writeRes = await ctx.execution.execute({
                tabId,
                expectedOrigin: plan.targetOrigin,
                operationClass: "destructive",
                pinnedContext: plan.context,
                pinnedPartition: plan.partition,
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
                ],
              });
              if (writeRes.skipped) skippedCount += 1;
              else restoredCount += 1;
            } else if (item.entry.kind === "indexeddb") {
              const decoded = JSON.parse(
                new TextDecoder("utf-8").decode(base64ToBytes(b64)),
              ) as {
                dbName: string;
                version?: number;
                storeName: string;
                keyPath?: string | readonly string[] | null;
                records: { encodedKey: unknown; encodedValue: unknown }[];
              };
              let storeRestored = 0;
              let storeSkipped = 0;
              for (const rec of decoded.records) {
                const mutRes = await ctx.execution.execute({
                  tabId,
                  expectedOrigin: plan.targetOrigin,
                  operationClass: "destructive",
                  pinnedContext: plan.context,
                  pinnedPartition: plan.partition,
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
                    },
                  ],
                });
                if (mutRes.skipped) storeSkipped += 1;
                else storeRestored += 1;
              }
              if (storeRestored > 0) restoredCount += storeRestored;
              if (storeSkipped > 0) skippedCount += storeSkipped;
            }
          } catch (err) {
            failedCount += 1;
            errors.push(toStorageError(err, plan.targetOrigin));
          }
        }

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
          skippedCount,
          failedCount,
          errors,
        });
      } finally {
        ctx.operations.releaseLock(lockKey);
      }
    }

    default:
      return null;
  }
}
