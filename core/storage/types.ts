/**
 * Core FrilDisk type system covering Phase 0 (Identity & Capabilities),
 * Phase 1 (Disk Manager, Cleanup & History), Phase 2 (Developer Inspector),
 * and Phase 3 (Snapshots, Automation, Duplicates, Activity & Buckets).
 *
 * Security and measurement invariants:
 * - Unknown values are NEVER coerced to zero.
 * - Storage identity is separated from execution context (tab/frame/document).
 * - Unknown partition identity is NEVER treated as verified first-party.
 * - Logical payload size, estimated quota usage, and physical disk usage are distinct.
 */

export type StorageKind =
  | "opfs"
  | "indexeddb"
  | "cache-storage"
  | "local-storage"
  | "session-storage"
  | "storage-buckets"
  | "service-workers"
  | "cookies"
  | "http-cache"
  | "other";

/** Storage kinds that support verified document-scoped cleanup (never cookies or HTTP cache). */
export type CleanableStorageKind =
  | "opfs"
  | "indexeddb"
  | "cache-storage"
  | "local-storage"
  | "session-storage";

export type StoragePartitionState =
  | "first-party"
  | "third-party-partitioned"
  | "unknown";

export type OriginIdentity = Readonly<{
  /** Canonical origin: scheme + hostname + non-default port (no path, query, fragment, or credentials). */
  origin: string;
  scheme: "http:" | "https:";
  hostname: string;
  port: string;
  /** Coarse registrable/grouped host label for UI grouping. */
  siteGroup: string;
}>;

export type StorageKey = Readonly<{
  origin: string;
  partition: StoragePartitionState;
  topLevelSite?: string;
  bucketName?: string;
}>;

export type ExecutionContextRef = Readonly<{
  tabId: number;
  frameId: number;
  documentId: string;
  incognito: boolean;
}>;

export type StorageIdentity = Readonly<{
  origin: string;
  /** Unknown partition identity must never be treated as verified first-party. */
  partition: StoragePartitionState;
  tabId: number;
  frameId?: number;
  documentId: string;
  topLevelSite?: string;
  bucketName?: string;
  incognito?: boolean;
}>;

export type MeasurementStatus =
  | "measured"
  | "estimated"
  | "stale"
  | "not-scanned"
  | "unavailable";

export type SizeSemantics =
  | "logical-payload"
  | "estimated-quota"
  | "physical-disk-unavailable";

export type StorageErrorCode =
  | "INVALID_SENDER"
  | "INVALID_ORIGIN"
  | "RESTRICTED_URL"
  | "PERMISSION_REQUIRED"
  | "PERMISSION_REVOKED"
  | "PROTECTED_ORIGIN"
  | "AMBIGUOUS_PARTITION"
  | "STALE_DOCUMENT"
  | "NAVIGATION_CHANGED"
  | "UNSUPPORTED_CAPABILITY"
  | "UNSUPPORTED_SCOPE"
  | "NOT_FOUND"
  | "LOCKED_FILE"
  | "QUOTA_EXCEEDED"
  | "DATABASE_BLOCKED"
  | "WAL_INCONSISTENT"
  | "MALFORMED_DATA"
  | "ARCHIVE_UNSAFE"
  | "RESOURCE_BUDGET_EXCEEDED"
  | "ABORTED"
  | "EXECUTION_FAILED";

export type StorageError = Readonly<{
  code: StorageErrorCode;
  message: string;
  recoverable: boolean;
  kind?: StorageKind;
  origin?: string;
}>;

export type StorageCapability = Readonly<{
  kind: StorageKind;
  label: string;
  canMeasure: boolean;
  measurementSemantics: SizeSemantics;
  canInspect: boolean;
  canEdit: boolean;
  canDeleteScoped: boolean;
  canSnapshot: boolean;
  canRestore: boolean;
  requiresDocumentContext: boolean;
  requiredPermissions: readonly string[];
  partitioningNotes: string;
  limitations: string;
}>;

export type StorageUsage =
  | {
      status: "measured" | "estimated";
      bytes: number;
      semantics: SizeSemantics;
      observedAt: number;
      entryCount?: number;
    }
  | {
      status: "stale";
      bytes: number | null;
      semantics: SizeSemantics;
      observedAt: number;
      reason: string;
    }
  | {
      status: "unavailable" | "not-scanned";
      bytes: null;
      reason: string;
    };

export type StorageBreakdownEntry = Readonly<{
  kind: StorageKind;
  status: MeasurementStatus;
  /** Explicit null when unknown/unavailable; never coerced to 0. */
  bytes: number | null;
  semantics: SizeSemantics;
  entryCount?: number | null;
  reason?: string;
}>;

export type StorageMeasurement = Readonly<{
  origin: string;
  siteGroup: string;
  partition: StoragePartitionState;
  status: MeasurementStatus;
  /** Estimated total usage from navigator.storage.estimate(). Null when unavailable. */
  estimatedTotalBytes: number | null;
  /** Estimated browser quota for this origin. Null when unavailable. */
  quotaBytes: number | null;
  /** Sum of directly measured logical bytes (LS/SS/OPFS/Cache where enumerated). Never double-counted with estimate(). */
  logicalMeasuredBytes: number | null;
  /** Whether navigator.storage.persisted() returned true, false, or null (unavailable). */
  persisted: boolean | null;
  observedAt: number;
  /** Breakdown by storage kind. */
  breakdown: readonly StorageBreakdownEntry[];
  /** Number of detected buckets, service workers, etc. */
  metadata: Readonly<{
    indexedDbCount: number | null;
    cacheCount: number | null;
    opfsFileCount: number | null;
    localStorageKeyCount: number | null;
    sessionStorageKeyCount: number | null;
    serviceWorkerCount: number | null;
    storageBucketCount: number | null;
    hasUsageDetails: boolean;
  }>;
  /** Execution context where this measurement was observed (ephemeral). */
  lastContext?: ExecutionContextRef;
  staleReason?: string;
}>;

export type OriginScanRecord = Readonly<{
  origin: string;
  siteGroup: string;
  firstSeenAt: number;
  lastScannedAt: number | null;
  protected: boolean;
  measurement: StorageMeasurement | null;
  lastError?: StorageError;
}>;

export type ScanMode =
  | "current-tab"
  | "open-tabs"
  | "passive"
  | "single-origin";

export type ScanSession = Readonly<{
  id: string;
  mode: ScanMode;
  startedAt: number;
  finishedAt: number | null;
  status: "running" | "completed" | "cancelled" | "failed";
  totalTargets: number;
  completedTargets: number;
  skippedTargets: number;
  failedTargets: number;
  errors: readonly StorageError[];
}>;

export type StorageEntry = Readonly<{
  id: string;
  kind: StorageKind;
  name: string;
  path: string;
  isDirectory?: boolean;
  /** Null when size cannot be determined (e.g., opaque cache response). */
  bytes: number | null;
  lastModified?: number | null;
  mimeType?: string | null;
  opaque?: boolean;
  metadata?: Record<string, string | number | boolean | null>;
}>;

export interface StorageAdapter {
  readonly kind: StorageKind;
  readonly capability: StorageCapability;
  measure(
    identity: StorageIdentity,
    signal: AbortSignal,
  ): Promise<StorageUsage>;
}

// ============================================================================
// Phase 1: Cleanup Engine & History
// ============================================================================

export type CleanupMode = "cache-cleanup" | "selective-cleanup" | "site-reset";

export type CleanupPlan = Readonly<{
  id: string;
  createdAt: number;
  expiresAt: number;
  origin: string;
  mode: CleanupMode;
  targets: readonly CleanableStorageKind[];
  /** Verified execution context bound to this plan; navigation invalidates it. */
  context: ExecutionContextRef;
  partition: StoragePartitionState;
  protectedOrigin: boolean;
  /** Estimated bytes that can be recovered (only from known measured targets). */
  estimatedRecoverableBytes: number | null;
  /** Targets whose size could not be measured before cleanup. */
  unknownSizeTargets: readonly CleanableStorageKind[];
  /** Explicit disclosures shown to the user before confirmation. */
  disclosures: Readonly<{
    cookiesPreserved: true;
    loginNotGuaranteed: true;
    potentialOfflineDataLoss: boolean;
    potentialUnsavedWorkLoss: boolean;
    potentialLogout: boolean;
    requiresRiskAcknowledgement: boolean;
  }>;
  status: "draft" | "ready" | "invalidated" | "executed";
  invalidationReason?: string;
}>;

export type CleanupTargetResult = Readonly<{
  kind: CleanableStorageKind;
  status:
    | "deleted"
    | "partial"
    | "skipped"
    | "failed"
    | "unsupported"
    | "pending";
  itemsRemoved: number | null;
  logicalRemovedBytes?: number | null;
  /** True when a blocked IndexedDB deleteDatabase() remains queued by the browser after open connections close. */
  pendingBrowserDeletion?: boolean;
  error?: StorageError;
}>;

export type CleanupResult = Readonly<{
  planId: string;
  origin: string;
  mode: CleanupMode;
  startedAt: number;
  finishedAt: number;
  status: "completed" | "partial" | "failed" | "blocked";
  targetResults: readonly CleanupTargetResult[];
  beforeBytes: number | null;
  afterBytes: number | null;
  /** Difference in browser storage estimates (never guaranteed physical disk bytes). */
  estimatedUsageDeltaBytes: number | null;
  /** Backwards-compatible alias for estimatedUsageDeltaBytes. */
  reclaimedBytes: number | null;
  /** Sum of logical payload bytes explicitly removed where known. */
  logicalRemovedBytes: number | null;
  /** Physical disk recovery cannot be directly verified by browser extensions. */
  physicalDiskRecovery: "unknown";
  cookiesPreserved: true;
  error?: StorageError;
}>;

export type HistoryEntry = Readonly<{
  id: string;
  origin: string;
  siteGroup: string;
  observedAt: number;
  estimatedTotalBytes: number | null;
  logicalMeasuredBytes: number | null;
  breakdownBytes: Partial<Record<StorageKind, number | null>>;
  status: MeasurementStatus;
}>;

export type CleanupLogEntry = Readonly<{
  id: string;
  planId: string;
  origin: string;
  mode: CleanupMode;
  targets: readonly CleanableStorageKind[];
  executedAt: number;
  status: CleanupResult["status"];
  beforeBytes: number | null;
  afterBytes: number | null;
  reclaimedBytes: number | null;
  failedTargets: readonly CleanableStorageKind[];
}>;

// ============================================================================
// Phase 2: Developer Inspector Types
// ============================================================================

export type OpfsEntry = Readonly<{
  name: string;
  path: string;
  kind: "file" | "directory";
  bytes: number | null;
  lastModified: number | null;
  mimeType: string | null;
}>;

export type OpfsTraversalResult = Readonly<{
  entries: readonly OpfsEntry[];
  complete: boolean;
  nextOffset: number | null;
  truncatedReason: "budget-exhausted" | "cancelled" | "directory-error" | null;
  omittedEntries: readonly SnapshotOmittedEntry[];
  totalVisited: number;
}>;

export type OpfsPreviewResult = Readonly<{
  path: string;
  bytes: number;
  previewBytes: number;
  truncated: boolean;
  mimeType: string;
  mode: "text" | "json" | "image" | "hex";
  textContent?: string;
  hexDump?: string;
  base64Data?: string;
  sha256?: string;
}>;

export type IndexedDbInfo = Readonly<{
  name: string;
  version: number;
  objectStores: readonly IndexedDbStoreInfo[];
}>;

export type IndexedDbStoreInfo = Readonly<{
  name: string;
  keyPath: string | readonly string[] | null;
  autoIncrement: boolean;
  recordCount: number | null;
  indexes: readonly {
    name: string;
    keyPath: string | readonly string[];
    unique: boolean;
    multiEntry: boolean;
  }[];
}>;

export type IndexedDbRecordItem = Readonly<{
  key: unknown;
  encodedKey: unknown;
  value: unknown;
  encodedValue: unknown;
  estimatedBytes: number;
  containsSensitiveKeys: boolean;
}>;

export type CacheStorageInfo = Readonly<{
  name: string;
  entryCount: number;
  measuredBytes: number | null;
  opaqueCount: number;
}>;

export type CacheEntryInfo = Readonly<{
  cacheName: string;
  url: string;
  method: string;
  status: number;
  statusText: string;
  responseType: string;
  opaque: boolean;
  contentType: string | null;
  contentLength: number | null;
  headers: readonly { name: string; value: string; redacted: boolean }[];
  entryIndex?: number;
  vary?: string | null;
  requestHeaders?: readonly {
    name: string;
    value: string;
    redacted: boolean;
  }[];
  hasSensitiveQueryParams?: boolean;
}>;

export type WebStorageItem = Readonly<{
  key: string;
  /** Raw value is omitted (undefined) when sensitive and not explicitly revealed. */
  value?: string;
  redactedValue: string;
  isSensitive: boolean;
  logicalBytes: number;
}>;

export type ServiceWorkerRegistrationInfo = Readonly<{
  scope: string;
  state: string;
  scriptOrigin: string;
  updateViaCache: string;
}>;

export type PwaStorageSummary = Readonly<{
  origin: string;
  persisted: boolean | null;
  serviceWorkers: readonly ServiceWorkerRegistrationInfo[];
  caches: readonly CacheStorageInfo[];
  estimatedTotalBytes: number | null;
  quotaBytes: number | null;
}>;

export type AiArtifactCandidate = Readonly<{
  id: string;
  name: string;
  path: string;
  storageKind: "opfs" | "cache-storage";
  bytes: number | null;
  detectedFormat: "onnx" | "gguf" | "safetensors" | "wasm" | "binary-candidate";
  verification: "header-verified" | "filename-candidate";
  headerInfo?: string;
}>;

export type StorageBucketInfo = Readonly<{
  name: string;
  isDefault: boolean;
  partition: StoragePartitionState;
  persisted: boolean | null;
  expires: number | null;
  estimatedUsageBytes: number | null;
  quotaBytes: number | null;
  supported: boolean;
  notes: string;
}>;

export type SqliteColumnInfo = Readonly<{
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
}>;

export type SqliteTableInfo = Readonly<{
  name: string;
  type: "table" | "view";
  rootPage: number;
  sql: string;
  columns: readonly SqliteColumnInfo[];
  indexes: readonly { name: string; sql: string }[];
  withoutRowId?: boolean;
  unsupportedReason?: string;
}>;

export type SqliteInspectSummary = Readonly<{
  filePath: string;
  fileBytes: number;
  pageSize: number;
  pageCount: number;
  encoding: string;
  journalMode: "delete-or-legacy" | "wal";
  walDetected: boolean;
  readOnlyVerified: true;
  tables: readonly SqliteTableInfo[];
}>;

export type SqliteQueryPage = Readonly<{
  tableName: string;
  columns: readonly string[];
  rows: readonly (readonly unknown[])[];
  offset: number;
  limit: number;
  hasMore: boolean;
  scannedRows: number;
}>;

// ============================================================================
// Phase 3: Snapshots, Diff, Restore, Rules, Duplicates & Activity
// ============================================================================

export type SnapshotMode = "metadata" | "full";

export type SnapshotManifestEntry = Readonly<{
  id: string;
  kind: CleanableStorageKind;
  path: string;
  bytes: number | null;
  sha256?: string;
  lastModified?: number | null;
  mimeType?: string | null;
  archivePath?: string;
  metadata?: Record<string, string | number | boolean | null>;
}>;

export type SnapshotOmittedEntry = Readonly<{
  kind: CleanableStorageKind;
  path: string;
  reason:
    | "opaque-response-unreadable"
    | "sensitive-excluded-by-default"
    | "unsupported-value"
    | "unsupported-value-type"
    | "vary-wildcard-unsupported"
    | "vary-header-unreconstructable"
    | "traversal-budget-exhausted"
    | "file-changed-during-export"
    | "budget-exceeded"
    | "read-failed"
    | "locked-file"
    | "aborted";
  detail: string;
}>;

export type SnapshotCounts = Readonly<{
  selected: number;
  exported: number;
  skipped: number;
  failed: number;
  unsupported: number;
}>;

export type SnapshotManifest = Readonly<{
  schemaVersion: "1.0.0";
  id: string;
  mode: SnapshotMode;
  restorable: boolean;
  completeness: "complete" | "partial";
  createdAt: number;
  extensionVersion: string;
  origin: string;
  partition: StoragePartitionState;
  includedKinds: readonly CleanableStorageKind[];
  totalEntries: number;
  totalMeasuredBytes: number | null;
  selectedBytes?: number | null;
  exportedBytes?: number | null;
  counts?: SnapshotCounts;
  omittedEntries?: readonly SnapshotOmittedEntry[];
  sensitiveIncluded?: boolean;
  cookiesExcluded: true;
  sensitiveContentWarning: string;
  entries: readonly SnapshotManifestEntry[];
}>;

export type SnapshotDiffItem = Readonly<{
  id: string;
  kind: CleanableStorageKind;
  path: string;
  change: "added" | "removed" | "modified" | "unchanged";
  beforeBytes: number | null;
  afterBytes: number | null;
  deltaBytes: number | null;
  beforeHash?: string;
  afterHash?: string;
}>;

export type SnapshotDiff = Readonly<{
  beforeId: string;
  afterId: string;
  origin: string;
  compatible: boolean;
  incompatibilityReason?: string;
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  unchangedCount: number;
  netDeltaBytes: number | null;
  categoryDeltas: Partial<Record<CleanableStorageKind, number | null>>;
  items: readonly SnapshotDiffItem[];
}>;

export type RestoreConflictPolicy = "skip" | "replace" | "rename";

export type RestorePlanItem = Readonly<{
  entry: SnapshotManifestEntry;
  conflict: boolean;
  action: "create" | "skip" | "replace" | "rename";
  targetPath: string;
}>;

export type RestorePlan = Readonly<{
  id: string;
  createdAt: number;
  expiresAt: number;
  snapshotId: string;
  origin: string;
  targetOrigin: string;
  context?: ExecutionContextRef;
  partition: StoragePartitionState;
  conflictPolicy: RestoreConflictPolicy;
  requiresOverwriteAcknowledgement: boolean;
  items: readonly RestorePlanItem[];
  totalRestoreBytes: number;
  atomicGuaranteed: false;
  rollbackGuaranteed: false;
  cookiesExcluded: true;
  warnings: readonly string[];
  valid: boolean;
  validationErrors: readonly string[];
}>;

export type RestoreResult = Readonly<{
  planId: string;
  snapshotId: string;
  origin: string;
  startedAt: number;
  finishedAt: number;
  status: "completed" | "partial" | "failed" | "blocked";
  restoredCount: number;
  restoredFiles?: number;
  restoredRecords?: number;
  restoredWebStorage?: number;
  restoredCacheEntries?: number;
  skippedCount: number;
  failedCount: number;
  unsupportedCount?: number;
  partialStores?: readonly string[];
  errors: readonly StorageError[];
}>;

export type StorageRuleAction =
  | "notify"
  | "prepare-plan"
  | "auto-cache-cleanup";

export type StorageRule = Readonly<{
  id: string;
  name: string;
  enabled: boolean;
  /** Specific canonical origin or "*" for all non-protected measured origins. */
  originPattern: string;
  category: StorageKind | "total";
  /** Byte threshold triggering the rule (null if growth-only). */
  thresholdBytes: number | null;
  /** Byte growth delta threshold over last check (null if usage-only). */
  growthThresholdBytes: number | null;
  /** Maximum age in minutes before a measurement is considered stale and skipped. */
  maxMeasurementAgeMinutes: number;
  /** Opportunistic check interval in minutes (minimum 5). */
  checkIntervalMinutes: number;
  action: StorageRuleAction;
  /** Explicit user opt-in required for auto-cache-cleanup. */
  autoCleanupOptIn: boolean;
  excludeProtected: true;
  createdAt: number;
  lastEvaluatedAt: number | null;
  lastTriggeredAt: number | null;
  lastDedupeKey?: string;
  /** Bounded per-origin deduplication keys so multi-origin rules never collide. */
  lastDedupeByOrigin?: Readonly<Record<string, string>>;
}>;

export type RuleExecutionRecord = Readonly<{
  id: string;
  ruleId: string;
  ruleName: string;
  origin: string;
  evaluatedAt: number;
  outcome:
    | "notified"
    | "plan-prepared"
    | "auto-cleaned-cache"
    | "skipped-stale"
    | "skipped-protected"
    | "skipped-deduplicated"
    | "skipped-permission"
    | "blocked-unsafe"
    | "no-match"
    | "error";
  measuredBytes: number | null;
  details: string;
}>;

export type DuplicateGroup = Readonly<{
  sha256: string;
  bytes: number;
  totalWastedBytes: number;
  entries: readonly {
    path: string;
    name: string;
    kind: "opfs" | "cache-storage";
  }[];
}>;

export type ActivitySample = Readonly<{
  id: string;
  origin: string;
  observedAt: number;
  previousObservedAt: number | null;
  estimatedTotalBytes: number | null;
  deltaBytes: number | null;
  categoryDeltas: Partial<Record<StorageKind, number | null>>;
  samplingMethod: "periodic-estimate";
  uncertaintyNote: string;
}>;

// ============================================================================
// Settings & Localization
// ============================================================================

export type ThemePreference = "system" | "light" | "dark";
export type LocaleCode = "en" | "ko" | "ja";
export type ByteUnitSystem = "binary" | "decimal";

export type FrilDiskSettings = Readonly<{
  theme: ThemePreference;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  passiveScanEnabled: boolean;
  passiveScanCooldownSeconds: number;
  staleAfterMinutes: number;
  maxConcurrentScans: number;
  historyRetentionDays: number;
  maxHistoryEntriesPerOrigin: number;
  protectedOrigins: readonly string[];
  maskSensitiveValuesByDefault: boolean;
}>;
