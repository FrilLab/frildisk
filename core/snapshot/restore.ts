import { sanitizeRelativePath, validateDocumentScope } from "../security/guard";
import { canonicalOrigin, originsEqual } from "../storage/origin";
import type {
  ExecutionContextRef,
  RestoreConflictPolicy,
  RestorePlan,
  RestorePlanItem,
  SnapshotManifest,
  StorageError,
  StoragePartitionState,
} from "../storage/types";
import { validateSnapshotManifest } from "./manifest";

export const RESTORE_PLAN_TTL_MS = 5 * 60_000;

/**
 * Only OPFS files and Local/Session Storage keys have safe, well-defined collision-free
 * rename semantics. IndexedDB records (schema keyPaths/indexes) and Cache Storage variants
 * MUST NEVER silently treat `rename` as `replace`.
 */
export function supportsRenameConflictPolicy(kind: string): boolean {
  return (
    kind === "opfs" || kind === "local-storage" || kind === "session-storage"
  );
}

function renameWithSuffix(path: string, kind: string): string {
  const suffix = `restored-${Date.now().toString(36)}`;
  if (kind === "opfs") {
    const slash = path.lastIndexOf("/");
    const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
    const file = slash >= 0 ? path.slice(slash + 1) : path;
    const dot = file.lastIndexOf(".");
    if (dot > 0) {
      return `${dir}${file.slice(0, dot)}.${suffix}${file.slice(dot)}`;
    }
    return `${dir}${file}.${suffix}`;
  }
  return `${path}.${suffix}`;
}

/**
 * Dry-run & plan selective restoration from a validated Full Snapshot.
 *
 * Enforces:
 * - Runtime manifest schema validation.
 * - Metadata snapshots are NEVER restorable.
 * - Cross-origin restoration is rejected.
 * - Unknown / third-party partitions fail closed.
 * - Protected origins block ALL writes consistently.
 * - Explicitly reports atomicGuaranteed=false and rollbackGuaranteed=false.
 */
export function buildRestorePlan(params: {
  manifest: SnapshotManifest;
  targetOrigin: string;
  context?: ExecutionContextRef;
  partition: StoragePartitionState;
  existingPaths: ReadonlySet<string>;
  conflictPolicy: RestoreConflictPolicy;
  protectedOrigins: readonly string[];
  now?: number;
}): RestorePlan {
  const now = params.now ?? Date.now();
  const validationErrors: string[] = [];
  const warnings: string[] = [
    "Restoration is not atomic and rollback is not guaranteed if an individual entry fails mid-restore.",
    "Cookies, Service Workers, HTTP Cache, and active in-memory application state are not restored.",
  ];

  const manifestValidation = validateSnapshotManifest(params.manifest);
  if (!manifestValidation.valid) {
    validationErrors.push(...manifestValidation.errors);
  }

  const targetCanonical = canonicalOrigin(params.targetOrigin);
  if (!targetCanonical) {
    validationErrors.push("Target origin is not a valid HTTP(S) origin.");
  }

  if (params.manifest.mode !== "full" || !params.manifest.restorable) {
    validationErrors.push(
      "This is a Metadata Snapshot and cannot be restored. Only verified Full Snapshots support restoration.",
    );
  }

  if (params.manifest.completeness === "partial") {
    warnings.push(
      "This is a Partial Snapshot; some entries were omitted during export and will not be restored.",
    );
  }

  if (
    targetCanonical &&
    !originsEqual(params.manifest.origin, targetCanonical)
  ) {
    validationErrors.push(
      `Snapshot origin (${params.manifest.origin}) does not match target origin (${targetCanonical}). Cross-origin restoration is blocked.`,
    );
  }

  if (params.partition !== "first-party") {
    validationErrors.push(
      "Restoration blocked: target document is not a verified first-party storage partition.",
    );
  }

  if (params.context && !params.context.documentId) {
    validationErrors.push(
      "Target document identity could not be verified. Refresh the tab before planning restore.",
    );
  }

  const isProtected =
    targetCanonical !== null &&
    params.protectedOrigins.some((p) => originsEqual(p, targetCanonical));
  if (isProtected) {
    validationErrors.push(
      "Target origin is protected. Remove protection in Settings before restoring data to this origin.",
    );
  }

  if (params.conflictPolicy === "rename") {
    const unsupportedKinds = Array.from(
      new Set(
        params.manifest.entries
          .filter((e) => !supportsRenameConflictPolicy(e.kind))
          .map((e) => e.kind),
      ),
    );
    if (unsupportedKinds.length > 0) {
      validationErrors.push(
        `Conflict policy 'rename' is not supported for ${unsupportedKinds.join(", ")} entries. Select 'skip' or 'replace' instead.`,
      );
    }
  }

  const items: RestorePlanItem[] = [];
  let totalRestoreBytes = 0;

  for (const entry of params.manifest.entries) {
    if (entry.kind === "opfs" && sanitizeRelativePath(entry.path) === null) {
      validationErrors.push(`Unsafe OPFS path rejected: ${entry.path}`);
      continue;
    }
    if (!entry.archivePath || !entry.sha256) {
      warnings.push(
        `Entry "${entry.path}" (${entry.kind}) lacks verified archive payload/hash and will be skipped.`,
      );
      items.push({
        entry,
        conflict: false,
        action: "skip",
        targetPath: entry.path,
      });
      continue;
    }

    const key = `${entry.kind}:${entry.path}`;
    const conflict = params.existingPaths.has(key);
    let action: RestorePlanItem["action"] = "create";
    let targetPath = entry.path;

    if (conflict) {
      if (params.conflictPolicy === "skip") {
        action = "skip";
      } else if (params.conflictPolicy === "replace") {
        action = "replace";
      } else {
        action = "rename";
        targetPath = renameWithSuffix(entry.path, entry.kind);
      }
    }

    if (action !== "skip") {
      totalRestoreBytes += entry.bytes ?? 0;
    }
    items.push({ entry, conflict, action, targetPath });
  }

  return {
    id: `restore-${now}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: now,
    expiresAt: now + RESTORE_PLAN_TTL_MS,
    snapshotId: params.manifest.id,
    origin: params.manifest.origin,
    targetOrigin: targetCanonical ?? params.targetOrigin,
    ...(params.context ? { context: params.context } : {}),
    partition: params.partition,
    conflictPolicy: params.conflictPolicy,
    requiresOverwriteAcknowledgement: params.conflictPolicy === "replace",
    items,
    totalRestoreBytes,
    atomicGuaranteed: false,
    rollbackGuaranteed: false,
    cookiesExcluded: true,
    warnings,
    valid: validationErrors.length === 0,
    validationErrors,
  };
}

/**
 * Core pre-execution revalidation gate for a background-owned RestorePlan.
 * Rejects expired plans, unconfirmed runs, unacknowledged overwrites,
 * newly-protected origins, revoked permissions, and navigated/reloaded documents.
 */
export function revalidateRestoreExecution(params: {
  plan: RestorePlan;
  userConfirmed: boolean;
  overwriteRiskAcknowledged: boolean;
  protectedOrigins: readonly string[];
  hasPermission: boolean;
  liveUrl: string | undefined;
  liveTabId?: number;
  liveDocumentId?: string;
  now?: number;
}): { ok: true } | { ok: false; error: StorageError } {
  const now = params.now ?? Date.now();
  const { plan } = params;

  if (!plan.valid) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_SCOPE",
        message: plan.validationErrors.join("; ") || "Restore plan is invalid.",
        recoverable: false,
        origin: plan.targetOrigin,
      },
    };
  }

  if (now > plan.expiresAt) {
    return {
      ok: false,
      error: {
        code: "STALE_DOCUMENT",
        message: "Restore plan expired before execution. Re-run Dry Run Plan.",
        recoverable: true,
        origin: plan.targetOrigin,
      },
    };
  }

  if (!params.userConfirmed) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_SCOPE",
        message: "Explicit user confirmation is required before restoration.",
        recoverable: true,
        origin: plan.targetOrigin,
      },
    };
  }

  if (
    plan.requiresOverwriteAcknowledgement &&
    !params.overwriteRiskAcknowledged
  ) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_SCOPE",
        message:
          "Conflict policy 'replace' requires explicit overwrite risk acknowledgement.",
        recoverable: true,
        origin: plan.targetOrigin,
      },
    };
  }

  if (params.protectedOrigins.some((p) => originsEqual(p, plan.targetOrigin))) {
    return {
      ok: false,
      error: {
        code: "PROTECTED_ORIGIN",
        message:
          "Restore blocked: target origin is protected. Remove protection in Settings first.",
        recoverable: false,
        origin: plan.targetOrigin,
      },
    };
  }

  if (!params.hasPermission) {
    return {
      ok: false,
      error: {
        code: "PERMISSION_REVOKED",
        message:
          "Site access permission is missing or was revoked before restore.",
        recoverable: true,
        origin: plan.targetOrigin,
      },
    };
  }

  if (plan.context) {
    return validateDocumentScope({
      expectedOrigin: plan.targetOrigin,
      actualUrl: params.liveUrl,
      expectedContext: plan.context,
      actualContext: {
        ...(params.liveTabId !== undefined ? { tabId: params.liveTabId } : {}),
        ...(params.liveDocumentId !== undefined
          ? { documentId: params.liveDocumentId }
          : {}),
        frameId: plan.context.frameId,
      },
      partition: plan.partition,
      requireFirstPartyForMutation: true,
    });
  }

  return { ok: true };
}
