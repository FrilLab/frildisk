import { detectDuplicateContent } from "../../core/inspection/duplicates";
import { IncrementalSha256 } from "../../core/security/sha256";
import {
  pageCacheDelete,
  pageCacheEntries,
  pageCachePreview,
  pageCachesList,
} from "../../core/storage/adapters/cache-storage";
import {
  pageIdbListDatabases,
  pageIdbMutate,
  pageIdbReadRecords,
} from "../../core/storage/adapters/indexeddb";
import {
  pageOpfsDeleteEntry,
  pageOpfsListAllFiles,
  pageOpfsListDirectory,
  pageOpfsPreviewFile,
  pageOpfsReadChunk,
} from "../../core/storage/adapters/opfs";
import {
  pageInspectAiArtifacts,
  pageInspectPwa,
  pageInspectStorageBuckets,
} from "../../core/storage/adapters/pwa-ai-buckets";
import {
  pageWebStorageList,
  pageWebStorageMutate,
} from "../../core/storage/adapters/web-storage";
import type {
  ExecutionContextRef,
  OpfsEntry,
  OpfsTraversalResult,
  SnapshotOmittedEntry,
  StorageError,
  StoragePartitionState,
} from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import type { VerifiedDocumentContext } from "../services/execution-context";
import { type BackgroundContext, base64ToBytes, fail, ok } from "../types";

/**
 * Compute SHA-256 of an OPFS file incrementally via bounded 256 KiB chunks with
 * pinned documentId and file consistency checks (size + lastModified).
 */
async function streamHashOpfsFile(
  ctx: BackgroundContext,
  verified: VerifiedDocumentContext,
  filePath: string,
  expectedBytes?: number | null,
  expectedLastModified?: number | null,
  signal?: AbortSignal,
): Promise<{ path: string; sha256: string; bytes: number }> {
  const hasher = new IncrementalSha256();
  let offset = 0;
  let totalBytes = expectedBytes ?? 0;
  let pinnedBytes = expectedBytes ?? null;
  let pinnedMtime = expectedLastModified ?? null;
  let done = false;

  while (!done) {
    if (signal?.aborted) {
      throw {
        code: "ABORTED",
        message: "File hashing cancelled.",
        recoverable: true,
        origin: verified.origin,
      } satisfies StorageError;
    }
    const chunk = await ctx.execution.execute({
      tabId: verified.context.tabId,
      expectedOrigin: verified.origin,
      operationClass: "read-only",
      pinnedContext: verified.context,
      pinnedPartition: verified.partition,
      requirePinnedDocument: true,
      func: pageOpfsReadChunk,
      args: [
        verified.origin,
        filePath,
        offset,
        256 * 1024,
        pinnedBytes,
        pinnedMtime,
      ],
    });
    if (pinnedBytes === null) pinnedBytes = chunk.totalBytes;
    if (pinnedMtime === null && chunk.lastModified !== undefined) {
      pinnedMtime = chunk.lastModified;
    }
    const bytes = base64ToBytes(chunk.base64);
    hasher.update(bytes);
    offset += bytes.byteLength;
    totalBytes = chunk.totalBytes;
    done = chunk.done || bytes.byteLength === 0;
  }

  return { path: filePath, sha256: hasher.digestHex(), bytes: totalBytes };
}

/**
 * Complete paginated OPFS traversal returning explicit completion state, cursor,
 * cancellation state, and budget exhaustion details (P0-5: NEVER silently truncates!).
 */
export async function traverseOpfsFiles(
  ctx: BackgroundContext,
  verified: VerifiedDocumentContext,
  options?: {
    maxEntries?: number;
    pageSize?: number;
    signal?: AbortSignal;
  },
): Promise<OpfsTraversalResult> {
  const maxEntries = options?.maxEntries;
  const pageSize = Math.min(Math.max(options?.pageSize ?? 500, 1), 2000);
  const entries: OpfsEntry[] = [];
  const omittedEntries: SnapshotOmittedEntry[] = [];
  let offset = 0;

  while (true) {
    if (options?.signal?.aborted) {
      omittedEntries.push({
        kind: "opfs",
        path: "(traversal-remaining)",
        reason: "aborted",
        detail: `OPFS traversal cancelled after visiting ${entries.length} files.`,
      });
      return {
        entries,
        complete: false,
        nextOffset: offset,
        truncatedReason: "cancelled",
        omittedEntries,
        totalVisited: entries.length,
      };
    }

    const remaining =
      maxEntries !== undefined ? maxEntries - entries.length : pageSize;
    if (maxEntries !== undefined && remaining <= 0) {
      // Probe 1 item at current offset to know honestly whether more entries exist
      const probe = await ctx.execution.execute({
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "read-only",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
        func: pageOpfsListAllFiles,
        args: [verified.origin, offset, 1],
      });
      if (probe.entries.length > 0 || probe.hasMore) {
        omittedEntries.push({
          kind: "opfs",
          path: `(remaining-after-${entries.length})`,
          reason: "traversal-budget-exhausted",
          detail: `OPFS traversal reached configured entry budget (${maxEntries}); additional files exist beyond offset ${offset}.`,
        });
        return {
          entries,
          complete: false,
          nextOffset: offset,
          truncatedReason: "budget-exhausted",
          omittedEntries,
          totalVisited: entries.length,
        };
      }
      return {
        entries,
        complete: true,
        nextOffset: null,
        truncatedReason: null,
        omittedEntries,
        totalVisited: entries.length,
      };
    }

    const fetchLimit = Math.min(pageSize, remaining);
    const page = await ctx.execution.execute({
      tabId: verified.context.tabId,
      expectedOrigin: verified.origin,
      operationClass: "read-only",
      pinnedContext: verified.context,
      pinnedPartition: verified.partition,
      requirePinnedDocument: true,
      func: pageOpfsListAllFiles,
      args: [verified.origin, offset, fetchLimit],
    });
    entries.push(...page.entries);
    offset += page.entries.length;
    if (!page.hasMore || page.entries.length === 0) {
      return {
        entries,
        complete: true,
        nextOffset: null,
        truncatedReason: null,
        omittedEntries,
        totalVisited: entries.length,
      };
    }
  }
}

/** Resolve inspector mutation target: honors caller-supplied pinnedContext without silent re-resolution! */
async function resolveMutationTarget(
  ctx: BackgroundContext,
  tabId: number,
  origin: string,
  pinnedContext?: ExecutionContextRef,
  pinnedPartition?: StoragePartitionState,
): Promise<VerifiedDocumentContext> {
  if (pinnedContext) {
    return {
      origin,
      context: pinnedContext,
      partition: pinnedPartition ?? "first-party",
    };
  }
  return await ctx.execution.resolveDocumentContext(tabId, origin);
}

export async function handleInspectionMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "RESOLVE_INSPECTOR_CONTEXT": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      return ok({
        origin: verified.origin,
        context: verified.context,
        partition: verified.partition,
      });
    }

    case "START_OPFS_READ_SESSION": {
      const verified = request.pinnedContext
        ? {
            origin: request.origin,
            context: request.pinnedContext,
            partition: "first-party" as StoragePartitionState,
          }
        : await ctx.execution.resolveDocumentContext(
            request.tabId,
            request.origin,
          );
      // Probe file size & lastModified inside pinned document
      const probe = await ctx.execution.execute({
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "export",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
        func: pageOpfsReadChunk,
        args: [verified.origin, request.path, 0, 1],
      });
      const session = ctx.operations.createOpfsReadSession({
        origin: verified.origin,
        context: verified.context,
        partition: verified.partition,
        path: request.path,
        expectedBytes: probe.totalBytes,
        expectedLastModified: probe.lastModified ?? null,
      });
      return ok({
        sessionId: session.id,
        path: session.path,
        totalBytes: session.expectedBytes,
        lastModified: session.expectedLastModified,
        context: session.context,
      });
    }

    case "READ_OPFS_SESSION_CHUNK": {
      const session = ctx.operations.getOpfsReadSession(request.sessionId);
      if (!session) {
        return fail({
          code: "STALE_DOCUMENT",
          message:
            "OPFS download session not found or expired. Start download again.",
          recoverable: true,
        });
      }
      if (session.invalidatedReason) {
        ctx.operations.closeOpfsReadSession(session.id);
        return fail({
          code: "STALE_DOCUMENT",
          message: `OPFS download session invalidated: ${session.invalidatedReason}`,
          recoverable: true,
          origin: session.origin,
        });
      }
      const chunk = await ctx.execution.execute({
        tabId: session.context.tabId,
        expectedOrigin: session.origin,
        operationClass: "export",
        pinnedContext: session.context,
        pinnedPartition: session.partition,
        requirePinnedDocument: true,
        func: pageOpfsReadChunk,
        args: [
          session.origin,
          session.path,
          request.offset,
          request.length,
          session.expectedBytes,
          session.expectedLastModified,
        ],
      });
      if (chunk.done) {
        ctx.operations.closeOpfsReadSession(session.id);
      }
      return ok(chunk);
    }

    case "CLOSE_OPFS_READ_SESSION": {
      ctx.operations.closeOpfsReadSession(request.sessionId);
      return ok({ closed: true });
    }

    case "INSPECT_OPFS_LIST":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageOpfsListDirectory,
          args: [request.origin, request.path],
        }),
      );

    case "INSPECT_OPFS_LIST_ALL": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const traversal = await traverseOpfsFiles(ctx, verified, {
        ...(request.maxEntries !== undefined
          ? { maxEntries: request.maxEntries }
          : {}),
      });
      return ok([...traversal.entries]);
    }

    case "INSPECT_OPFS_TRAVERSE": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      return ok(
        await traverseOpfsFiles(ctx, verified, {
          ...(request.maxEntries !== undefined
            ? { maxEntries: request.maxEntries }
            : {}),
        }),
      );
    }

    case "INSPECT_OPFS_PREVIEW":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageOpfsPreviewFile,
          args: [request.origin, request.path, request.maxBytes ?? 64 * 1024],
        }),
      );

    case "INSPECT_OPFS_READ_CHUNK": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "export",
          pinnedContext: verified.context,
          pinnedPartition: verified.partition,
          requirePinnedDocument: true,
          func: pageOpfsReadChunk,
          args: [request.origin, request.path, request.offset, request.length],
        }),
      );
    }

    case "INSPECT_OPFS_HASH": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      return ok(await streamHashOpfsFile(ctx, verified, request.path));
    }

    case "INSPECT_OPFS_DELETE": {
      if (!request.confirmed) {
        return fail({
          code: "UNSUPPORTED_SCOPE",
          message: "Explicit confirmation required to delete OPFS entry.",
          recoverable: true,
        });
      }
      const verified = await resolveMutationTarget(
        ctx,
        request.tabId,
        request.origin,
        request.pinnedContext,
        request.pinnedPartition,
      );
      return ok(
        await ctx.mutations.withMutationLock(
          verified.origin,
          verified.partition,
          "inspector:opfs-delete",
          () =>
            ctx.execution.execute({
              tabId: verified.context.tabId,
              expectedOrigin: verified.origin,
              operationClass: "destructive",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              requirePinnedDocument: true,
              func: pageOpfsDeleteEntry,
              args: [verified.origin, request.path, Boolean(request.recursive)],
            }),
        ),
      );
    }

    case "INSPECT_IDB_DATABASES":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageIdbListDatabases,
          args: [request.origin],
        }),
      );

    case "INSPECT_IDB_RECORDS":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageIdbReadRecords,
          args: [
            request.origin,
            request.dbName,
            request.storeName,
            request.offset,
            request.limit,
            request.query ?? "",
            256 * 1024,
          ],
        }),
      );

    case "INSPECT_IDB_PUT_RECORD":
    case "INSPECT_IDB_DELETE_RECORD":
    case "INSPECT_IDB_CLEAR_STORE":
    case "INSPECT_IDB_DELETE_DB": {
      if (!request.confirmed) {
        return fail({
          code: "UNSUPPORTED_SCOPE",
          message: "Explicit confirmation required for IndexedDB mutation.",
          recoverable: true,
        });
      }
      const verified = await resolveMutationTarget(
        ctx,
        request.tabId,
        request.origin,
        request.pinnedContext,
        request.pinnedPartition,
      );
      const action =
        request.type === "INSPECT_IDB_PUT_RECORD"
          ? "put"
          : request.type === "INSPECT_IDB_DELETE_RECORD"
            ? "delete-record"
            : request.type === "INSPECT_IDB_CLEAR_STORE"
              ? "clear-store"
              : "delete-db";
      const storeName = "storeName" in request ? request.storeName : "";
      const encodedKey =
        "encodedKey" in request ? request.encodedKey : undefined;
      const encodedValue =
        "encodedValue" in request ? request.encodedValue : undefined;
      await ctx.mutations.withMutationLock(
        verified.origin,
        verified.partition,
        `inspector:idb-${action}`,
        () =>
          ctx.execution.execute({
            tabId: verified.context.tabId,
            expectedOrigin: verified.origin,
            operationClass: "destructive",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            requirePinnedDocument: true,
            func: pageIdbMutate,
            args: [
              verified.origin,
              action,
              request.dbName,
              storeName,
              encodedKey,
              encodedValue,
              { conflictPolicy: "replace" },
            ],
          }),
      );
      return ok(
        action === "put"
          ? { updated: true }
          : action === "clear-store"
            ? { cleared: true }
            : { deleted: true },
      );
    }

    case "INSPECT_CACHES_LIST":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageCachesList,
          args: [request.origin],
        }),
      );

    case "INSPECT_CACHE_ENTRIES":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageCacheEntries,
          args: [
            request.origin,
            request.cacheName,
            request.offset,
            request.limit,
          ],
        }),
      );

    case "INSPECT_CACHE_PREVIEW":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageCachePreview,
          args: [
            request.origin,
            request.cacheName,
            request.url,
            request.maxBytes ?? 64 * 1024,
          ],
        }),
      );

    case "INSPECT_CACHE_DELETE_ENTRY":
    case "INSPECT_CACHE_DELETE_CACHE": {
      if (!request.confirmed) {
        return fail({
          code: "UNSUPPORTED_SCOPE",
          message:
            "Explicit confirmation required to delete Cache Storage data.",
          recoverable: true,
        });
      }
      const verified = await resolveMutationTarget(
        ctx,
        request.tabId,
        request.origin,
        request.pinnedContext,
        request.pinnedPartition,
      );
      return ok(
        await ctx.mutations.withMutationLock(
          verified.origin,
          verified.partition,
          "inspector:cache-delete",
          () =>
            ctx.execution.execute({
              tabId: verified.context.tabId,
              expectedOrigin: verified.origin,
              operationClass: "destructive",
              pinnedContext: verified.context,
              pinnedPartition: verified.partition,
              requirePinnedDocument: true,
              func: pageCacheDelete,
              args: [
                verified.origin,
                request.cacheName,
                request.type === "INSPECT_CACHE_DELETE_ENTRY"
                  ? request.url
                  : null,
                request.type === "INSPECT_CACHE_DELETE_ENTRY"
                  ? (request.method ?? "GET")
                  : "GET",
                request.type === "INSPECT_CACHE_DELETE_ENTRY" &&
                request.requestHeaders
                  ? [...request.requestHeaders]
                  : undefined,
              ],
            }),
        ),
      );
    }

    case "INSPECT_WEB_STORAGE_LIST":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageWebStorageList,
          args: [
            request.origin,
            request.area,
            Boolean(request.revealSensitive),
          ],
        }),
      );

    case "INSPECT_WEB_STORAGE_SET":
    case "INSPECT_WEB_STORAGE_DELETE": {
      if (!request.confirmed) {
        return fail({
          code: "UNSUPPORTED_SCOPE",
          message: "Explicit confirmation required for Web Storage mutation.",
          recoverable: true,
        });
      }
      const verified = await resolveMutationTarget(
        ctx,
        request.tabId,
        request.origin,
        request.pinnedContext,
        request.pinnedPartition,
      );
      await ctx.mutations.withMutationLock(
        verified.origin,
        verified.partition,
        `inspector:web-storage-${request.area}`,
        () =>
          ctx.execution.execute({
            tabId: verified.context.tabId,
            expectedOrigin: verified.origin,
            operationClass: "destructive",
            pinnedContext: verified.context,
            pinnedPartition: verified.partition,
            requirePinnedDocument: true,
            func: pageWebStorageMutate,
            args: [
              verified.origin,
              request.area,
              request.type === "INSPECT_WEB_STORAGE_SET" ? "set" : "delete",
              request.key,
              request.type === "INSPECT_WEB_STORAGE_SET" ? request.value : "",
              "replace",
            ],
          }),
      );
      return ok(
        request.type === "INSPECT_WEB_STORAGE_SET"
          ? { updated: true }
          : { deleted: true },
      );
    }

    case "INSPECT_PWA_SUMMARY":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageInspectPwa,
          args: [request.origin],
        }),
      );

    case "INSPECT_AI_ARTIFACTS":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageInspectAiArtifacts,
          args: [request.origin],
        }),
      );

    case "INSPECT_STORAGE_BUCKETS":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "read-only",
          func: pageInspectStorageBuckets,
          args: [request.origin],
        }),
      );

    case "FIND_DUPLICATES": {
      const reqId = request.requestId ?? `dup-${Date.now()}`;
      const ctrl = ctx.operations.registerAbort(reqId);
      try {
        const verified = await ctx.execution.resolveDocumentContext(
          request.tabId,
          request.origin,
        );
        const traversal = await traverseOpfsFiles(ctx, verified, {
          maxEntries: 5000,
          signal: ctrl.signal,
        });
        const metaByPath = new Map<
          string,
          { bytes: number; lastModified: number | null }
        >();
        const candidates = traversal.entries
          .filter(
            (f): f is OpfsEntry & { bytes: number } =>
              f.kind === "file" && f.bytes !== null && f.bytes > 0,
          )
          .map((f) => {
            metaByPath.set(f.path, {
              bytes: f.bytes,
              lastModified: f.lastModified,
            });
            return {
              path: f.path,
              name: f.name,
              kind: "opfs" as const,
              bytes: f.bytes,
            };
          });

        const result = await detectDuplicateContent(
          candidates,
          async (candidate, signal) => {
            if (signal?.aborted) return null;
            const meta = metaByPath.get(candidate.path);
            try {
              const hashed = await streamHashOpfsFile(
                ctx,
                verified,
                candidate.path,
                meta?.bytes,
                meta?.lastModified,
                signal,
              );
              return hashed.sha256;
            } catch {
              // File modified or removed during duplicate check -> exclude safely rather than emit stale match
              return null;
            }
          },
          { signal: ctrl.signal, maxConcurrency: 2 },
        );
        return ok(result.groups);
      } finally {
        ctx.operations.clearAbort(reqId);
      }
    }

    default:
      return null;
  }
}
