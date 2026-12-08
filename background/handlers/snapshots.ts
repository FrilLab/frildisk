import { createSnapshotManifest } from "../../core/snapshot/manifest";
import { RESOURCE_LIMITS } from "../../core/snapshot/zip-writer";
import {
  pageCacheEntries,
  pageCachesList,
} from "../../core/storage/adapters/cache-storage";
import { pageIdbListDatabases } from "../../core/storage/adapters/indexeddb";
import { pageWebStorageList } from "../../core/storage/adapters/web-storage";
import type {
  SnapshotManifestEntry,
  SnapshotOmittedEntry,
} from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { streamSnapshotExport } from "../services/snapshot-exporter";
import {
  type BackgroundContext,
  base64ToBytes,
  bytesToBase64,
  EXTENSION_VERSION,
  fail,
  ok,
} from "../types";
import { traverseOpfsFiles } from "./inspection";

const SENSITIVE_QUERY_PARAM_RE =
  /^(token|access_token|id_token|refresh_token|api[_-]?key|apikey|secret|auth|password|passwd|pwd|sig|signature|session|session_id|jwt|bearer|code)$/i;

/** P1: Redact sensitive query parameter values before storing URLs in Metadata Snapshots. */
export function redactSensitiveUrlParams(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    let mutated = false;
    for (const k of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        u.searchParams.set(k, "[REDACTED]");
        mutated = true;
      }
    }
    return mutated ? u.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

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
      return await ctx.mutations.withExportLock(
        verified.origin,
        verified.partition,
        "snapshot:metadata",
        async () => {
          const entries: SnapshotManifestEntry[] = [];
          const omittedEntries: SnapshotOmittedEntry[] = [];

          for (const kind of request.kinds) {
            if (kind === "opfs") {
              const traversal = await traverseOpfsFiles(ctx, verified);
              omittedEntries.push(...traversal.omittedEntries);
              for (const f of traversal.entries) {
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
                requirePinnedDocument: true,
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
                requirePinnedDocument: true,
                func: pageCachesList,
                args: [verified.origin],
              });
              const seenCachePaths = new Set<string>();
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
                    requirePinnedDocument: true,
                    func: pageCacheEntries,
                    args: [verified.origin, c.name, offset, 200],
                  });
                  for (const ce of page.entries) {
                    const safeUrl = redactSensitiveUrlParams(ce.url);
                    const base = `${c.name}/${safeUrl}`;
                    const idx = ce.entryIndex ?? offset;
                    const logicalPath = seenCachePaths.has(base)
                      ? `${base}#variant-${idx}`
                      : base;
                    seenCachePaths.add(logicalPath);
                    entries.push({
                      id: `cache:${c.name}:${ce.method}:${idx}:${safeUrl}`,
                      kind: "cache-storage",
                      path: logicalPath,
                      bytes: ce.contentLength,
                      mimeType: ce.contentType,
                      metadata: {
                        opaque: ce.opaque,
                        status: ce.status,
                        method: ce.method,
                        vary: ce.vary ?? null,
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
                requirePinnedDocument: true,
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
          if (!verified.context.incognito) {
            await ctx.store.putSnapshot(manifest);
          }
          return ok(manifest);
        },
      );
    }

    case "START_SNAPSHOT_EXPORT_SESSION": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const lock = ctx.mutations.acquireExport(
        verified.origin,
        verified.partition,
        "snapshot:stream-export",
      );
      if (!lock.ok) {
        return fail(lock.error);
      }
      const sessionId = `snap-stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const abortController = new AbortController();
      const gen = streamSnapshotExport(ctx, verified, {
        kinds: request.kinds,
        includeSensitive: Boolean(request.includeSensitive),
        ...(request.maxOpfsEntries !== undefined
          ? { maxOpfsEntries: request.maxOpfsEntries }
          : {}),
        ...(request.maxTotalBytes !== undefined
          ? { maxTotalBytes: request.maxTotalBytes }
          : {}),
        signal: abortController.signal,
      });

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        lock.handle.release();
        void gen.return(undefined as never).catch(() => null);
      };

      ctx.operations.registerExportSession({
        id: sessionId,
        origin: verified.origin,
        context: verified.context,
        partition: verified.partition,
        abortController,
        releaseLock: lock.handle.release,
        nextChunk: async () => {
          const step = await gen.next();
          if (step.done) {
            close();
            ctx.operations.closeExportSession(sessionId);
            return {
              event: "manifest",
              manifest: step.value,
              done: true,
            };
          }
          if (
            step.value.event === "manifest" ||
            step.value.event === "cancelled"
          ) {
            close();
            ctx.operations.closeExportSession(sessionId);
          }
          return step.value;
        },
        close,
      });

      return ok({
        sessionId,
        origin: verified.origin,
        context: verified.context,
      });
    }

    case "NEXT_SNAPSHOT_EXPORT_CHUNK": {
      const session = ctx.operations.getExportSession(request.sessionId);
      if (!session) {
        return fail({
          code: "STALE_DOCUMENT",
          message:
            "Snapshot export session not found, invalidated, or already finished.",
          recoverable: true,
        });
      }
      if (session.invalidatedReason) {
        const reason = session.invalidatedReason;
        ctx.operations.closeExportSession(session.id);
        return fail({
          code: "STALE_DOCUMENT",
          message: `Snapshot export session invalidated: ${reason}`,
          recoverable: true,
          origin: session.origin,
        });
      }
      try {
        return ok(await session.nextChunk());
      } catch (err) {
        ctx.operations.closeExportSession(session.id);
        throw err;
      }
    }

    case "CLOSE_SNAPSHOT_EXPORT_SESSION": {
      ctx.operations.closeExportSession(request.sessionId);
      return ok({ closed: true });
    }

    case "EXPORT_FULL_SNAPSHOT_DATA": {
      const reqId = request.requestId ?? `snap-exp-${Date.now()}`;
      const ctrl = ctx.operations.registerAbort(reqId);
      try {
        const verified = await ctx.execution.resolveDocumentContext(
          request.tabId,
          request.origin,
        );
        return await ctx.mutations.withExportLock(
          verified.origin,
          verified.partition,
          "snapshot:full-export",
          async () => {
            const gen = streamSnapshotExport(ctx, verified, {
              kinds: request.kinds,
              includeSensitive: Boolean(request.includeSensitive),
              ...(request.maxOpfsEntries !== undefined
                ? { maxOpfsEntries: request.maxOpfsEntries }
                : {}),
              maxTotalBytes: RESOURCE_LIMITS.MAX_RESTORE_STAGING_BYTES,
              signal: ctrl.signal,
            });
            const chunksByPath = new Map<string, Uint8Array[]>();
            let finalManifest:
              | import("../../core/storage/types").SnapshotManifest
              | null = null;

            for await (const ev of gen) {
              if (ev.event === "entry-chunk") {
                const list = chunksByPath.get(ev.archivePath) ?? [];
                if (ev.base64.length > 0) {
                  list.push(base64ToBytes(ev.base64));
                }
                chunksByPath.set(ev.archivePath, list);
              } else {
                finalManifest = ev.manifest;
              }
            }

            if (!finalManifest) {
              return fail({
                code: "EXECUTION_FAILED",
                message: "Snapshot export ended without producing a manifest.",
                recoverable: true,
              });
            }

            const filesBase64: Record<string, string> = {};
            for (const [archivePath, chunks] of chunksByPath.entries()) {
              let total = 0;
              for (const c of chunks) total += c.byteLength;
              const merged = new Uint8Array(total);
              let pos = 0;
              for (const c of chunks) {
                merged.set(c, pos);
                pos += c.byteLength;
              }
              filesBase64[archivePath] = bytesToBase64(merged);
            }
            return ok({ manifest: finalManifest, filesBase64 });
          },
        );
      } finally {
        ctx.operations.clearAbort(reqId);
      }
    }

    default:
      return null;
  }
}
