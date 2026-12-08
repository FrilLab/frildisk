import { loadSettings } from "../../core/persistence/settings";
import { IncrementalSha256, sha256HexSync } from "../../core/security/sha256";
import { validateSnapshotManifest } from "../../core/snapshot/manifest";
import { buildRestorePlan } from "../../core/snapshot/restore";
import { RESOURCE_LIMITS } from "../../core/snapshot/zip-writer";
import {
  pageCacheEntries,
  pageCachesList,
} from "../../core/storage/adapters/cache-storage";
import { pageWebStorageList } from "../../core/storage/adapters/web-storage";
import type {
  CleanableStorageKind,
  RestoreConflictPolicy,
  RestorePlan,
  SnapshotManifest,
} from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { traverseOpfsFiles } from "../handlers/inspection";
import { type BackgroundContext, base64ToBytes, fail, ok } from "../types";
import type { VerifiedDocumentContext } from "./execution-context";

async function probeExistingPaths(
  ctx: BackgroundContext,
  verified: VerifiedDocumentContext,
): Promise<Set<string>> {
  const existingPaths = new Set<string>();
  try {
    const traversal = await traverseOpfsFiles(ctx, verified, {
      maxEntries: 5000,
    });
    for (const f of traversal.entries) existingPaths.add(`opfs:${f.path}`);
  } catch {
    // OPFS unavailable
  }
  for (const area of ["local", "session"] as const) {
    try {
      const items = await ctx.execution.execute({
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "read-only",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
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
      tabId: verified.context.tabId,
      expectedOrigin: verified.origin,
      operationClass: "read-only",
      pinnedContext: verified.context,
      pinnedPartition: verified.partition,
      requirePinnedDocument: true,
      func: pageCachesList,
      args: [verified.origin],
    });
    for (const c of cachesList) {
      const page = await ctx.execution.execute({
        tabId: verified.context.tabId,
        expectedOrigin: verified.origin,
        operationClass: "read-only",
        pinnedContext: verified.context,
        pinnedPartition: verified.partition,
        requirePinnedDocument: true,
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
  return existingPaths;
}

async function finalizeVerifiedRestorePlan(
  ctx: BackgroundContext,
  verified: VerifiedDocumentContext,
  manifest: SnapshotManifest,
  conflictPolicy: RestoreConflictPolicy,
  verifiedPayloads: Record<string, Uint8Array>,
  expectedHashes: Record<string, string>,
): Promise<RestorePlan> {
  const settings = await loadSettings();
  const existingPaths = await probeExistingPaths(ctx, verified);
  const plan = buildRestorePlan({
    manifest,
    targetOrigin: verified.origin,
    context: verified.context,
    partition: verified.partition,
    existingPaths,
    conflictPolicy,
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
  return plan;
}

/**
 * Handles chunked and single-shot restore plan staging & SHA-256 verification.
 * Produces background-owned expiring single-use RestorePlans bound to verified documentId.
 */
export async function handleRestoreStagingMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "START_RESTORE_STAGING": {
      const validation = validateSnapshotManifest(request.manifest);
      if (!validation.valid || !validation.manifest) {
        return fail({
          code: "MALFORMED_DATA",
          message: `Invalid snapshot manifest: ${validation.errors.join("; ")}`,
          recoverable: false,
        });
      }
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const session = ctx.operations.createRestoreStagingSession({
        origin: verified.origin,
        context: verified.context,
        partition: verified.partition,
        manifest: validation.manifest,
        conflictPolicy: request.conflictPolicy,
        maxStagedBytes: RESOURCE_LIMITS.MAX_RESTORE_STAGING_BYTES,
      });
      return ok({
        sessionId: session.id,
        origin: session.origin,
        maxStagedBytes: session.maxStagedBytes,
      });
    }

    case "APPEND_RESTORE_CHUNK": {
      const session = ctx.operations.getRestoreStagingSession(
        request.sessionId,
      );
      if (!session) {
        return fail({
          code: "NOT_FOUND",
          message: "Restore staging session not found or expired.",
          recoverable: true,
        });
      }
      if (session.invalidatedReason) {
        ctx.operations.deleteRestoreStagingSession(session.id);
        return fail({
          code: "STALE_DOCUMENT",
          message: `Restore staging invalidated: ${session.invalidatedReason}`,
          recoverable: true,
          origin: session.origin,
        });
      }
      const expectedHash = session.expectedHashes.get(request.archivePath);
      if (!expectedHash) {
        return fail({
          code: "ARCHIVE_UNSAFE",
          message: `Unexpected archive entry "${request.archivePath}" not declared in manifest.`,
          recoverable: false,
        });
      }

      const bytes = request.base64
        ? base64ToBytes(request.base64)
        : new Uint8Array(0);
      if (
        session.totalStagedBytes + bytes.byteLength >
        session.maxStagedBytes
      ) {
        ctx.operations.deleteRestoreStagingSession(session.id);
        return fail({
          code: "RESOURCE_BUDGET_EXCEEDED",
          message: `Restore staging exceeded memory budget (${session.maxStagedBytes} B).`,
          recoverable: false,
        });
      }
      session.totalStagedBytes += bytes.byteLength;

      let hasher = session.activeHashers.get(request.archivePath);
      if (!hasher) {
        hasher = new IncrementalSha256();
        session.activeHashers.set(request.archivePath, hasher);
      }
      hasher.update(bytes);

      const list = session.entryChunks.get(request.archivePath) ?? [];
      if (bytes.byteLength > 0) list.push(bytes);
      session.entryChunks.set(request.archivePath, list);

      let entryStagedBytes = 0;
      for (const c of list) entryStagedBytes += c.byteLength;

      if (request.done) {
        const actualHash = hasher.digestHex();
        session.activeHashers.delete(request.archivePath);
        session.entryChunks.delete(request.archivePath);
        if (actualHash !== expectedHash) {
          ctx.operations.deleteRestoreStagingSession(session.id);
          return fail({
            code: "ARCHIVE_UNSAFE",
            message: `Payload integrity check failed for "${request.archivePath}" (SHA-256 mismatch).`,
            recoverable: false,
          });
        }
        const merged = new Uint8Array(entryStagedBytes);
        let pos = 0;
        for (const c of list) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        session.completedPayloads[request.archivePath] = merged;
      }

      return ok({
        archivePath: request.archivePath,
        stagedBytes: entryStagedBytes,
        totalStagedBytes: session.totalStagedBytes,
      });
    }

    case "FINALIZE_RESTORE_PLAN": {
      const session = ctx.operations.getRestoreStagingSession(
        request.sessionId,
      );
      if (!session) {
        return fail({
          code: "NOT_FOUND",
          message: "Restore staging session not found or expired.",
          recoverable: true,
        });
      }
      ctx.operations.deleteRestoreStagingSession(session.id);
      if (session.invalidatedReason) {
        return fail({
          code: "STALE_DOCUMENT",
          message: `Restore staging invalidated: ${session.invalidatedReason}`,
          recoverable: true,
          origin: session.origin,
        });
      }
      const expectedHashes: Record<string, string> = {};
      for (const [archivePath, hash] of session.expectedHashes.entries()) {
        if (!session.completedPayloads[archivePath]) {
          return fail({
            code: "MALFORMED_DATA",
            message: `Missing staged payload for "${archivePath}".`,
            recoverable: false,
          });
        }
        expectedHashes[archivePath] = hash;
      }
      const plan = await finalizeVerifiedRestorePlan(
        ctx,
        {
          origin: session.origin,
          context: session.context,
          partition: session.partition,
        },
        session.manifest,
        session.conflictPolicy,
        session.completedPayloads,
        expectedHashes,
      );
      return ok(plan);
    }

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
      const verifiedPayloads: Record<string, Uint8Array> = {};
      const expectedHashes: Record<string, string> = {};
      let totalStaged = 0;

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
        const bytes = base64ToBytes(b64);
        totalStaged += bytes.byteLength;
        if (totalStaged > RESOURCE_LIMITS.MAX_RESTORE_STAGING_BYTES) {
          return fail({
            code: "RESOURCE_BUDGET_EXCEEDED",
            message: `Restore payloads exceed staging budget (${RESOURCE_LIMITS.MAX_RESTORE_STAGING_BYTES} B).`,
            recoverable: false,
          });
        }
        const actualHash = sha256HexSync(bytes);
        if (actualHash.toLowerCase() !== entry.sha256.toLowerCase()) {
          return fail({
            code: "ARCHIVE_UNSAFE",
            message: `Payload integrity check failed for "${entry.archivePath}" (hash mismatch).`,
            recoverable: false,
          });
        }
        verifiedPayloads[entry.archivePath] = bytes;
        expectedHashes[entry.archivePath] = entry.sha256.toLowerCase();
      }

      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const plan = await finalizeVerifiedRestorePlan(
        ctx,
        verified,
        manifest,
        request.conflictPolicy,
        verifiedPayloads,
        expectedHashes,
      );
      return ok(plan);
    }

    default:
      return null;
  }
}
