import { sanitizeRelativePath } from "../security/guard";
import { canonicalOrigin } from "../storage/origin";
import type {
  CleanableStorageKind,
  SnapshotManifest,
  SnapshotManifestEntry,
  SnapshotMode,
  StoragePartitionState,
} from "../storage/types";

export const SNAPSHOT_SCHEMA_VERSION = "1.0.0" as const;

const ALLOWED_KINDS = new Set<CleanableStorageKind>([
  "opfs",
  "indexeddb",
  "cache-storage",
  "local-storage",
  "session-storage",
]);

export const SENSITIVE_CONTENT_WARNING =
  "Cookies are excluded automatically. Arbitrary files, IndexedDB records, and web storage values may still contain embedded session tokens or sensitive app data that cannot be automatically detected. Handle exported archives carefully.";

export function createSnapshotManifest(params: {
  mode: SnapshotMode;
  origin: string;
  partition: StoragePartitionState;
  includedKinds: readonly CleanableStorageKind[];
  entries: readonly SnapshotManifestEntry[];
  extensionVersion: string;
}): SnapshotManifest {
  const canonical = canonicalOrigin(params.origin) ?? params.origin;
  let totalMeasured = 0;
  let anyKnown = false;
  for (const entry of params.entries) {
    if (entry.bytes !== null) {
      totalMeasured += entry.bytes;
      anyKnown = true;
    }
  }

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    mode: params.mode,
    restorable: params.mode === "full",
    createdAt: Date.now(),
    extensionVersion: params.extensionVersion,
    origin: canonical,
    partition: params.partition,
    includedKinds: [...params.includedKinds],
    totalEntries: params.entries.length,
    totalMeasuredBytes: anyKnown ? totalMeasured : null,
    cookiesExcluded: true,
    sensitiveContentWarning: SENSITIVE_CONTENT_WARNING,
    entries: [...params.entries],
  };
}

export interface ManifestValidationResult {
  valid: boolean;
  errors: string[];
  manifest?: SnapshotManifest;
}

export function validateSnapshotManifest(
  raw: unknown,
): ManifestValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["Manifest must be a JSON object."] };
  }
  const m = raw as Record<string, unknown>;

  if (m.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    errors.push(
      `Unsupported snapshot schemaVersion: ${String(m.schemaVersion)}.`,
    );
  }
  if (typeof m.id !== "string" || m.id.length < 4 || m.id.length > 128) {
    errors.push("Invalid snapshot id.");
  }
  if (m.mode !== "metadata" && m.mode !== "full") {
    errors.push(`Invalid snapshot mode: ${String(m.mode)}.`);
  }
  if (m.mode === "metadata" && m.restorable !== false) {
    errors.push("Metadata snapshots cannot be marked restorable.");
  }
  if (typeof m.origin !== "string" || canonicalOrigin(m.origin) === null) {
    errors.push("Manifest origin is not a valid canonical HTTP(S) origin.");
  }
  if (
    m.partition !== "first-party" &&
    m.partition !== "third-party-partitioned" &&
    m.partition !== "unknown"
  ) {
    errors.push("Manifest partition state is invalid.");
  }
  if (m.cookiesExcluded !== true) {
    errors.push("Manifest must explicitly attest cookiesExcluded=true.");
  }
  if (!Array.isArray(m.includedKinds) || m.includedKinds.length === 0) {
    errors.push("Manifest includedKinds must be a non-empty array.");
  } else {
    for (const k of m.includedKinds) {
      if (!ALLOWED_KINDS.has(k as CleanableStorageKind)) {
        errors.push(`Unsupported storage kind in manifest: ${String(k)}.`);
      }
    }
  }

  if (!Array.isArray(m.entries)) {
    errors.push("Manifest entries must be an array.");
  } else {
    if (m.entries.length > 10_000) {
      errors.push("Manifest exceeds maximum entry count (10,000).");
    }
    const seenIds = new Set<string>();
    const seenArchivePaths = new Set<string>();
    for (let i = 0; i < m.entries.length; i += 1) {
      const e = m.entries[i] as Record<string, unknown> | null;
      if (!e || typeof e !== "object") {
        errors.push(`Entry #${i} is not an object.`);
        continue;
      }
      if (typeof e.id !== "string" || !e.id) {
        errors.push(`Entry #${i} is missing id.`);
      } else if (seenIds.has(e.id)) {
        errors.push(`Duplicate entry id: ${e.id}.`);
      } else {
        seenIds.add(e.id);
      }
      if (!ALLOWED_KINDS.has(e.kind as CleanableStorageKind)) {
        errors.push(`Entry #${i} has invalid storage kind: ${String(e.kind)}.`);
      }
      if (typeof e.path !== "string" || e.path.length === 0) {
        errors.push(`Entry #${i} is missing path.`);
      } else if (e.kind === "opfs" && sanitizeRelativePath(e.path) === null) {
        errors.push(`Entry #${i} has unsafe OPFS path: ${e.path}.`);
      }
      if (
        e.bytes !== null &&
        (typeof e.bytes !== "number" ||
          e.bytes < 0 ||
          !Number.isFinite(e.bytes))
      ) {
        errors.push(`Entry #${i} has invalid byte count.`);
      }
      if (e.archivePath !== undefined) {
        if (
          typeof e.archivePath !== "string" ||
          sanitizeRelativePath(e.archivePath) === null
        ) {
          errors.push(`Entry #${i} has unsafe archivePath.`);
        } else if (seenArchivePaths.has(e.archivePath)) {
          errors.push(`Duplicate archivePath: ${e.archivePath}.`);
        } else {
          seenArchivePaths.add(e.archivePath);
        }
      }
      if (
        e.sha256 !== undefined &&
        (typeof e.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(e.sha256))
      ) {
        errors.push(`Entry #${i} has malformed sha256 digest.`);
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, errors: [], manifest: raw as SnapshotManifest };
}
