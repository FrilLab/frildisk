import { parseOriginIdentity } from "../storage/origin";
import type {
  ExecutionContextRef,
  MeasurementStatus,
  StorageBreakdownEntry,
  StorageKind,
  StorageMeasurement,
  StoragePartitionState,
} from "../storage/types";

export interface RawPageMeasurement {
  origin: string;
  observedAt: number;
  partition: StoragePartitionState;
  estimate: {
    supported: boolean;
    usage: number | null;
    quota: number | null;
    usageDetails: Record<string, number> | null;
  };
  persisted: boolean | null;
  localStorage: {
    available: boolean;
    keyCount: number | null;
    logicalBytes: number | null;
    reason?: string;
  };
  sessionStorage: {
    available: boolean;
    keyCount: number | null;
    logicalBytes: number | null;
    reason?: string;
  };
  indexedDb: {
    available: boolean;
    dbCount: number | null;
    reason?: string;
  };
  cacheStorage: {
    available: boolean;
    cacheCount: number | null;
    measuredBytes: number | null;
    hasOpaque: boolean;
    reason?: string;
  };
  opfs: {
    available: boolean;
    fileCount: number | null;
    logicalBytes: number | null;
    reason?: string;
  };
  serviceWorkers: {
    available: boolean;
    count: number | null;
    reason?: string;
  };
  storageBuckets: {
    available: boolean;
    count: number | null;
    estimatedBytes: number | null;
    reason?: string;
  };
}

function asNonNegativeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return null;
}

/**
 * Normalize raw page-observed values into a canonical StorageMeasurement.
 *
 * Critical guarantees:
 * - Unknown / unavailable values remain `null` and are NEVER coerced to 0.
 * - Logical payload sizes are never double-counted on top of `navigator.storage.estimate()`.
 * - Unattributed quota (`other`) is computed only when `usageDetails` is present and
 *   total estimated usage exceeds the sum of reported quota-backed details.
 */
export function normalizeMeasurement(
  raw: RawPageMeasurement,
  context?: ExecutionContextRef,
): StorageMeasurement {
  const parsed = parseOriginIdentity(raw.origin);
  const origin = parsed?.origin ?? raw.origin;
  const siteGroup = parsed?.siteGroup ?? raw.origin;

  const usage = asNonNegativeNumber(raw.estimate.usage);
  const quota = asNonNegativeNumber(raw.estimate.quota);
  const details = raw.estimate.usageDetails;
  const hasUsageDetails = details !== null && Object.keys(details).length > 0;

  const detailIndexedDb = asNonNegativeNumber(details?.indexedDB);
  const detailCaches = asNonNegativeNumber(details?.caches);
  const detailFileSystem = asNonNegativeNumber(
    details?.fileSystem ?? details?.opfs,
  );
  const detailServiceWorker = asNonNegativeNumber(
    details?.serviceWorkerRegistrations,
  );

  const breakdown: StorageBreakdownEntry[] = [];

  // 1. OPFS: prefer direct logical traversal if available, else usageDetails.fileSystem
  if (raw.opfs.available && raw.opfs.logicalBytes !== null) {
    breakdown.push({
      kind: "opfs",
      status: "measured",
      bytes: raw.opfs.logicalBytes,
      semantics: "logical-payload",
      entryCount: raw.opfs.fileCount,
    });
  } else if (detailFileSystem !== null) {
    breakdown.push({
      kind: "opfs",
      status: "estimated",
      bytes: detailFileSystem,
      semantics: "estimated-quota",
      entryCount: raw.opfs.fileCount,
    });
  } else {
    breakdown.push({
      kind: "opfs",
      status: raw.opfs.available ? "not-scanned" : "unavailable",
      bytes: null,
      semantics: "logical-payload",
      entryCount: raw.opfs.fileCount,
      reason: raw.opfs.reason ?? "OPFS size unavailable",
    });
  }

  // 2. IndexedDB: browser quota detail when present; otherwise unavailable (count may still be known)
  if (detailIndexedDb !== null) {
    breakdown.push({
      kind: "indexeddb",
      status: "estimated",
      bytes: detailIndexedDb,
      semantics: "estimated-quota",
      entryCount: raw.indexedDb.dbCount,
    });
  } else if (raw.indexedDb.available) {
    breakdown.push({
      kind: "indexeddb",
      status: raw.indexedDb.dbCount === 0 ? "measured" : "unavailable",
      bytes: raw.indexedDb.dbCount === 0 ? 0 : null,
      semantics: "estimated-quota",
      entryCount: raw.indexedDb.dbCount,
      ...(raw.indexedDb.dbCount === 0
        ? {}
        : { reason: "Browser did not expose IndexedDB usageDetails bytes" }),
    });
  } else {
    breakdown.push({
      kind: "indexeddb",
      status: "unavailable",
      bytes: null,
      semantics: "estimated-quota",
      entryCount: null,
      reason: raw.indexedDb.reason ?? "IndexedDB unavailable",
    });
  }

  // 3. Cache Storage: prefer usageDetails.caches when opaque responses exist, or logical measured bytes
  if (raw.cacheStorage.available) {
    if (detailCaches !== null) {
      breakdown.push({
        kind: "cache-storage",
        status: "estimated",
        bytes: detailCaches,
        semantics: "estimated-quota",
        entryCount: raw.cacheStorage.cacheCount,
        ...(raw.cacheStorage.hasOpaque
          ? { reason: "Includes opaque responses (exact payload unreadable)" }
          : {}),
      });
    } else if (
      raw.cacheStorage.measuredBytes !== null &&
      !raw.cacheStorage.hasOpaque
    ) {
      breakdown.push({
        kind: "cache-storage",
        status: "measured",
        bytes: raw.cacheStorage.measuredBytes,
        semantics: "logical-payload",
        entryCount: raw.cacheStorage.cacheCount,
      });
    } else {
      breakdown.push({
        kind: "cache-storage",
        status: "unavailable",
        bytes: null,
        semantics: "logical-payload",
        entryCount: raw.cacheStorage.cacheCount,
        reason: raw.cacheStorage.hasOpaque
          ? "Contains opaque responses whose byte size cannot be read"
          : (raw.cacheStorage.reason ?? "Cache Storage size unavailable"),
      });
    }
  } else {
    breakdown.push({
      kind: "cache-storage",
      status: "unavailable",
      bytes: null,
      semantics: "logical-payload",
      entryCount: null,
      reason: raw.cacheStorage.reason ?? "Cache Storage unavailable",
    });
  }

  // 4. Local Storage
  if (raw.localStorage.available && raw.localStorage.logicalBytes !== null) {
    breakdown.push({
      kind: "local-storage",
      status: "measured",
      bytes: raw.localStorage.logicalBytes,
      semantics: "logical-payload",
      entryCount: raw.localStorage.keyCount,
    });
  } else {
    breakdown.push({
      kind: "local-storage",
      status: "unavailable",
      bytes: null,
      semantics: "logical-payload",
      entryCount: null,
      reason: raw.localStorage.reason ?? "Local Storage unavailable",
    });
  }

  // 5. Session Storage (tab-scoped)
  if (
    raw.sessionStorage.available &&
    raw.sessionStorage.logicalBytes !== null
  ) {
    breakdown.push({
      kind: "session-storage",
      status: "measured",
      bytes: raw.sessionStorage.logicalBytes,
      semantics: "logical-payload",
      entryCount: raw.sessionStorage.keyCount,
    });
  } else {
    breakdown.push({
      kind: "session-storage",
      status: "unavailable",
      bytes: null,
      semantics: "logical-payload",
      entryCount: null,
      reason: raw.sessionStorage.reason ?? "Session Storage unavailable",
    });
  }

  // 6. Storage Buckets (feature-detected)
  if (raw.storageBuckets.available) {
    breakdown.push({
      kind: "storage-buckets",
      status:
        raw.storageBuckets.estimatedBytes !== null ? "estimated" : "measured",
      bytes: raw.storageBuckets.estimatedBytes,
      semantics: "estimated-quota",
      entryCount: raw.storageBuckets.count,
      ...(raw.storageBuckets.count === 0
        ? { reason: "No named storage buckets" }
        : {}),
    });
  } else {
    breakdown.push({
      kind: "storage-buckets",
      status: "unavailable",
      bytes: null,
      semantics: "estimated-quota",
      entryCount: null,
      reason: raw.storageBuckets.reason ?? "Storage Buckets API unsupported",
    });
  }

  // 7. Other / Unattributed quota (strictly derived from estimate.usage minus attributed quota parts)
  if (usage !== null) {
    const attributedQuota =
      (detailIndexedDb ?? 0) +
      (detailCaches ?? 0) +
      (detailFileSystem ?? 0) +
      (detailServiceWorker ?? 0);
    const unattributed = hasUsageDetails
      ? Math.max(0, usage - attributedQuota)
      : usage;
    if (unattributed > 0 || !hasUsageDetails) {
      breakdown.push({
        kind: "other",
        status: "estimated",
        bytes: unattributed,
        semantics: "estimated-quota",
        reason: hasUsageDetails
          ? "Quota usage not attributed to a specific category (metadata, padding, or internal storage)"
          : "Browser returned total storage estimate without per-category usageDetails",
      });
    }
  }

  // Logical sum (only from genuinely measured logical categories, never double-counting quota)
  const logicalParts = [
    raw.opfs.available ? raw.opfs.logicalBytes : null,
    raw.localStorage.available ? raw.localStorage.logicalBytes : null,
    raw.sessionStorage.available ? raw.sessionStorage.logicalBytes : null,
    raw.cacheStorage.available && !raw.cacheStorage.hasOpaque
      ? raw.cacheStorage.measuredBytes
      : null,
  ].filter((v): v is number => v !== null);

  const logicalMeasuredBytes =
    logicalParts.length > 0
      ? logicalParts.reduce((acc, v) => acc + v, 0)
      : null;

  const overallStatus: MeasurementStatus =
    usage !== null
      ? "estimated"
      : logicalMeasuredBytes !== null
        ? "measured"
        : "unavailable";

  return {
    origin,
    siteGroup,
    partition: raw.partition,
    status: overallStatus,
    estimatedTotalBytes: usage,
    quotaBytes: quota,
    logicalMeasuredBytes,
    persisted: raw.persisted,
    observedAt: raw.observedAt,
    breakdown,
    metadata: {
      indexedDbCount: raw.indexedDb.dbCount,
      cacheCount: raw.cacheStorage.cacheCount,
      opfsFileCount: raw.opfs.fileCount,
      localStorageKeyCount: raw.localStorage.keyCount,
      sessionStorageKeyCount: raw.sessionStorage.keyCount,
      serviceWorkerCount: raw.serviceWorkers.count,
      storageBucketCount: raw.storageBuckets.count,
      hasUsageDetails,
    },
    ...(context ? { lastContext: context } : {}),
  };
}

/** Return the best honest display size for an origin (never double-counting). */
export function primaryDisplayBytes(
  measurement: StorageMeasurement | null | undefined,
): { bytes: number | null; isEstimated: boolean } {
  if (!measurement) return { bytes: null, isEstimated: false };
  if (measurement.estimatedTotalBytes !== null) {
    return { bytes: measurement.estimatedTotalBytes, isEstimated: true };
  }
  if (measurement.logicalMeasuredBytes !== null) {
    return { bytes: measurement.logicalMeasuredBytes, isEstimated: false };
  }
  return { bytes: null, isEstimated: false };
}

/** Mark a measurement stale without discarding its previously observed values. */
export function markMeasurementStale(
  measurement: StorageMeasurement,
  reason: string,
): StorageMeasurement {
  return {
    ...measurement,
    status: "stale",
    staleReason: reason,
  };
}

/** Check if a measurement is older than the configured staleness threshold. */
export function isMeasurementStale(
  measurement: StorageMeasurement | null | undefined,
  staleAfterMinutes: number,
  now = Date.now(),
): boolean {
  if (!measurement) return true;
  if (measurement.status === "stale") return true;
  const ageMs = now - measurement.observedAt;
  return ageMs > staleAfterMinutes * 60_000;
}

/** Extract breakdown bytes map for history storage. */
export function extractBreakdownMap(
  measurement: StorageMeasurement,
): Partial<Record<StorageKind, number | null>> {
  const map: Partial<Record<StorageKind, number | null>> = {};
  for (const entry of measurement.breakdown) {
    map[entry.kind] = entry.bytes;
  }
  return map;
}
