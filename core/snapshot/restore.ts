import { sanitizeRelativePath } from "../security/guard";
import { canonicalOrigin, originsEqual } from "../storage/origin";
import type {
  RestoreConflictPolicy,
  RestorePlan,
  RestorePlanItem,
  SnapshotManifest,
  StoragePartitionState,
} from "../storage/types";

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
  return `${path} (${suffix})`;
}

/**
 * Dry-run & plan selective restoration from a verified Full Snapshot.
 *
 * Enforces:
 * - Metadata snapshots are NEVER restorable.
 * - Cross-origin restoration is rejected by default.
 * - Unknown / third-party partitions fail closed.
 * - Protected origins block destructive overwrite (`replace`).
 * - Explicitly reports atomicGuaranteed=false and rollbackGuaranteed=false.
 */
export function buildRestorePlan(params: {
  manifest: SnapshotManifest;
  targetOrigin: string;
  partition: StoragePartitionState;
  existingPaths: ReadonlySet<string>;
  conflictPolicy: RestoreConflictPolicy;
  protectedOrigins: readonly string[];
}): RestorePlan {
  const validationErrors: string[] = [];
  const warnings: string[] = [
    "Restoration is not atomic and rollback is not guaranteed if an individual entry fails mid-restore.",
    "Cookies, Service Workers, HTTP Cache, and active in-memory application state are not restored.",
  ];

  const targetCanonical = canonicalOrigin(params.targetOrigin);
  if (!targetCanonical) {
    validationErrors.push("Target origin is not a valid HTTP(S) origin.");
  }

  if (params.manifest.mode !== "full" || !params.manifest.restorable) {
    validationErrors.push(
      "This is a Metadata Snapshot and cannot be restored. Only verified Full Snapshots support restoration.",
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

  const isProtected =
    targetCanonical !== null &&
    params.protectedOrigins.some((p) => originsEqual(p, targetCanonical));
  if (isProtected && params.conflictPolicy === "replace") {
    validationErrors.push(
      "Target origin is protected. Overwriting existing entries with 'replace' is blocked; choose 'skip' or 'rename' or remove protection.",
    );
  }

  const items: RestorePlanItem[] = [];
  let totalRestoreBytes = 0;

  for (const entry of params.manifest.entries) {
    if (entry.kind === "opfs" && sanitizeRelativePath(entry.path) === null) {
      validationErrors.push(`Unsafe OPFS path rejected: ${entry.path}`);
      continue;
    }
    if (!entry.archivePath) {
      warnings.push(
        `Entry "${entry.path}" (${entry.kind}) has no payload in archive and will be skipped.`,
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
    id: `restore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    snapshotId: params.manifest.id,
    origin: params.manifest.origin,
    targetOrigin: targetCanonical ?? params.targetOrigin,
    partition: params.partition,
    conflictPolicy: params.conflictPolicy,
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
