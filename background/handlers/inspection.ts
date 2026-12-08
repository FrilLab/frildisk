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
import type { OpfsEntry, StorageError } from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { type BackgroundContext, base64ToBytes, fail, ok } from "../types";

/**
 * Compute SHA-256 of an OPFS file incrementally via bounded 256 KiB chunks so
 * large files are NEVER loaded entirely into RAM just to hash them.
 */
async function streamHashOpfsFile(
  ctx: BackgroundContext,
  tabId: number,
  origin: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<{ path: string; sha256: string; bytes: number }> {
  const verified = await ctx.execution.resolveDocumentContext(tabId, origin);
  const hasher = new IncrementalSha256();
  let offset = 0;
  let totalBytes = 0;
  let done = false;

  while (!done) {
    if (signal?.aborted) {
      throw {
        code: "ABORTED",
        message: "File hashing cancelled.",
        recoverable: true,
        origin,
      } satisfies StorageError;
    }
    const chunk = await ctx.execution.execute({
      tabId,
      expectedOrigin: origin,
      operationClass: "read-only",
      pinnedContext: verified.context,
      pinnedPartition: verified.partition,
      func: pageOpfsReadChunk,
      args: [origin, filePath, offset, 256 * 1024],
    });
    const bytes = base64ToBytes(chunk.base64);
    hasher.update(bytes);
    offset += bytes.byteLength;
    totalBytes = chunk.totalBytes;
    done = chunk.done || bytes.byteLength === 0;
  }

  return { path: filePath, sha256: hasher.digestHex(), bytes: totalBytes };
}

/** Collect all OPFS files across paginated calls (no 500-file truncation). */
export async function listAllOpfsFilesPaginated(
  ctx: BackgroundContext,
  tabId: number,
  origin: string,
  maxTotal = 10_000,
): Promise<OpfsEntry[]> {
  const verified = await ctx.execution.resolveDocumentContext(tabId, origin);
  const all: OpfsEntry[] = [];
  let offset = 0;
  const pageSize = 500;
  while (all.length < maxTotal) {
    const page = await ctx.execution.execute({
      tabId,
      expectedOrigin: origin,
      operationClass: "read-only",
      pinnedContext: verified.context,
      pinnedPartition: verified.partition,
      func: pageOpfsListAllFiles,
      args: [origin, offset, Math.min(pageSize, maxTotal - all.length)],
    });
    all.push(...page.entries);
    if (!page.hasMore || page.entries.length === 0) break;
    offset += page.entries.length;
  }
  return all;
}

export async function handleInspectionMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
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

    case "INSPECT_OPFS_LIST_ALL":
      return ok(
        await listAllOpfsFilesPaginated(
          ctx,
          request.tabId,
          request.origin,
          request.maxEntries ?? 10_000,
        ),
      );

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

    case "INSPECT_OPFS_READ_CHUNK":
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "export",
          func: pageOpfsReadChunk,
          args: [request.origin, request.path, request.offset, request.length],
        }),
      );

    case "INSPECT_OPFS_HASH":
      return ok(
        await streamHashOpfsFile(
          ctx,
          request.tabId,
          request.origin,
          request.path,
        ),
      );

    case "INSPECT_OPFS_DELETE": {
      if (!request.confirmed) {
        return fail({
          code: "UNSUPPORTED_SCOPE",
          message: "Explicit confirmation required to delete OPFS entry.",
          recoverable: true,
        });
      }
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "destructive",
          pinnedContext: verified.context,
          pinnedPartition: verified.partition,
          func: pageOpfsDeleteEntry,
          args: [request.origin, request.path, Boolean(request.recursive)],
        }),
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
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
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
      await ctx.execution.execute({
        tabId: request.tabId,
        expectedOrigin: request.origin,
        operationClass: "destructive",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        func: pageIdbMutate,
        args: [
          request.origin,
          action,
          request.dbName,
          storeName,
          encodedKey,
          encodedValue,
          { conflictPolicy: "replace" },
        ],
      });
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
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      return ok(
        await ctx.execution.execute({
          tabId: request.tabId,
          expectedOrigin: request.origin,
          operationClass: "destructive",
          pinnedContext: verified.context,
          pinnedPartition: verified.partition,
          func: pageCacheDelete,
          args: [
            request.origin,
            request.cacheName,
            request.type === "INSPECT_CACHE_DELETE_ENTRY" ? request.url : null,
            "GET",
          ],
        }),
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
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      await ctx.execution.execute({
        tabId: request.tabId,
        expectedOrigin: request.origin,
        operationClass: "destructive",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        func: pageWebStorageMutate,
        args: [
          request.origin,
          request.area,
          request.type === "INSPECT_WEB_STORAGE_SET" ? "set" : "delete",
          request.key,
          request.type === "INSPECT_WEB_STORAGE_SET" ? request.value : "",
          "replace",
        ],
      });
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
        const files = await listAllOpfsFilesPaginated(
          ctx,
          request.tabId,
          request.origin,
          5000,
        );
        const candidates = files
          .filter(
            (f): f is OpfsEntry & { bytes: number } =>
              f.kind === "file" && f.bytes !== null && f.bytes > 0,
          )
          .map((f) => ({
            path: f.path,
            name: f.name,
            kind: "opfs" as const,
            bytes: f.bytes,
          }));

        const result = await detectDuplicateContent(
          candidates,
          async (candidate, signal) => {
            if (signal?.aborted) return null;
            const hashed = await streamHashOpfsFile(
              ctx,
              request.tabId,
              request.origin,
              candidate.path,
              signal,
            );
            return hashed.sha256;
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
