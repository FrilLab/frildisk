import type {
  ActivitySample,
  AiArtifactCandidate,
  CacheEntryInfo,
  CacheStorageInfo,
  CleanableStorageKind,
  CleanupLogEntry,
  CleanupMode,
  CleanupPlan,
  CleanupResult,
  DuplicateGroup,
  ExecutionContextRef,
  FrilDiskSettings,
  HistoryEntry,
  IndexedDbInfo,
  IndexedDbRecordItem,
  OpfsEntry,
  OpfsPreviewResult,
  OpfsTraversalResult,
  OriginScanRecord,
  PwaStorageSummary,
  RestoreConflictPolicy,
  RestorePlan,
  RestoreResult,
  RuleExecutionRecord,
  ScanSession,
  SnapshotManifest,
  StorageBucketInfo,
  StorageError,
  StoragePartitionState,
  StorageRule,
  WebStorageItem,
} from "../storage/types";

export interface OpenTabTarget {
  tabId: number;
  origin: string;
  siteGroup: string;
  title: string;
  active: boolean;
  incognito: boolean;
  hasPermission: boolean;
  documentId?: string;
}

export type FrilDiskRequest =
  | { type: "PING" }
  | { type: "GET_STATE" }
  | { type: "GET_SETTINGS" }
  | { type: "UPDATE_SETTINGS"; patch: Partial<FrilDiskSettings> }
  | { type: "LIST_OPEN_TABS" }
  | { type: "GET_ACTIVE_TAB_STATE" }
  | { type: "SCAN_CURRENT_TAB"; requestId?: string }
  | { type: "SCAN_TAB"; tabId: number; requestId?: string }
  | { type: "SCAN_OPEN_TABS"; requestId?: string }
  | { type: "ABORT_OPERATION"; requestId: string }
  | { type: "SET_ORIGIN_PROTECTED"; origin: string; protected: boolean }
  | {
      type: "CREATE_CLEANUP_PLAN";
      origin: string;
      tabId: number;
      mode: CleanupMode;
      targets: CleanableStorageKind[];
    }
  | {
      type: "EXECUTE_CLEANUP_PLAN";
      planId: string;
      userConfirmed: boolean;
      riskAcknowledged: boolean;
    }
  | { type: "GET_HISTORY"; origin?: string }
  | { type: "GET_CLEANUP_LOGS" }
  | { type: "GET_ACTIVITY_SAMPLES"; origin?: string }
  | { type: "CLEAR_HISTORY"; origin?: string }
  // Phase 2: Developer Inspector
  | { type: "INSPECT_OPFS_LIST"; tabId: number; origin: string; path: string }
  | {
      type: "INSPECT_OPFS_PREVIEW";
      tabId: number;
      origin: string;
      path: string;
      maxBytes?: number;
    }
  | {
      type: "INSPECT_OPFS_READ_CHUNK";
      tabId: number;
      origin: string;
      path: string;
      offset: number;
      length: number;
    }
  | { type: "INSPECT_OPFS_HASH"; tabId: number; origin: string; path: string }
  | {
      type: "RESOLVE_INSPECTOR_CONTEXT";
      tabId: number;
      origin: string;
    }
  | {
      type: "START_OPFS_READ_SESSION";
      tabId: number;
      origin: string;
      path: string;
      pinnedContext?: ExecutionContextRef;
    }
  | {
      type: "READ_OPFS_SESSION_CHUNK";
      sessionId: string;
      offset: number;
      length: number;
    }
  | {
      type: "CLOSE_OPFS_READ_SESSION";
      sessionId: string;
    }
  | {
      type: "INSPECT_OPFS_DELETE";
      tabId: number;
      origin: string;
      path: string;
      recursive?: boolean;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_OPFS_LIST_ALL";
      tabId: number;
      origin: string;
      maxEntries?: number;
    }
  | {
      type: "INSPECT_OPFS_TRAVERSE";
      tabId: number;
      origin: string;
      maxEntries?: number;
    }
  | { type: "INSPECT_IDB_DATABASES"; tabId: number; origin: string }
  | {
      type: "INSPECT_IDB_RECORDS";
      tabId: number;
      origin: string;
      dbName: string;
      storeName: string;
      offset: number;
      limit: number;
      query?: string;
    }
  | {
      type: "INSPECT_IDB_PUT_RECORD";
      tabId: number;
      origin: string;
      dbName: string;
      storeName: string;
      encodedKey?: unknown;
      encodedValue: unknown;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_IDB_DELETE_RECORD";
      tabId: number;
      origin: string;
      dbName: string;
      storeName: string;
      encodedKey: unknown;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_IDB_CLEAR_STORE";
      tabId: number;
      origin: string;
      dbName: string;
      storeName: string;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_IDB_DELETE_DB";
      tabId: number;
      origin: string;
      dbName: string;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | { type: "INSPECT_CACHES_LIST"; tabId: number; origin: string }
  | {
      type: "INSPECT_CACHE_ENTRIES";
      tabId: number;
      origin: string;
      cacheName: string;
      offset: number;
      limit: number;
    }
  | {
      type: "INSPECT_CACHE_PREVIEW";
      tabId: number;
      origin: string;
      cacheName: string;
      url: string;
      maxBytes?: number;
    }
  | {
      type: "INSPECT_CACHE_DELETE_ENTRY";
      tabId: number;
      origin: string;
      cacheName: string;
      url: string;
      method?: string;
      requestHeaders?: readonly [string, string][];
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_CACHE_DELETE_CACHE";
      tabId: number;
      origin: string;
      cacheName: string;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_WEB_STORAGE_LIST";
      tabId: number;
      origin: string;
      area: "local" | "session";
      revealSensitive?: boolean;
    }
  | {
      type: "INSPECT_WEB_STORAGE_SET";
      tabId: number;
      origin: string;
      area: "local" | "session";
      key: string;
      value: string;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | {
      type: "INSPECT_WEB_STORAGE_DELETE";
      tabId: number;
      origin: string;
      area: "local" | "session";
      key: string;
      confirmed: boolean;
      pinnedContext?: ExecutionContextRef;
      pinnedPartition?: StoragePartitionState;
    }
  | { type: "INSPECT_PWA_SUMMARY"; tabId: number; origin: string }
  | { type: "INSPECT_AI_ARTIFACTS"; tabId: number; origin: string }
  | { type: "INSPECT_STORAGE_BUCKETS"; tabId: number; origin: string }
  // Phase 3: Snapshots, Restore, Rules & Duplicates
  | { type: "LIST_SNAPSHOTS" }
  | {
      type: "CREATE_METADATA_SNAPSHOT";
      tabId: number;
      origin: string;
      kinds: CleanableStorageKind[];
    }
  | {
      type: "EXPORT_FULL_SNAPSHOT_DATA";
      tabId: number;
      origin: string;
      kinds: CleanableStorageKind[];
      selectedPaths?: string[];
      includeSensitive?: boolean;
      maxOpfsEntries?: number;
      requestId?: string;
    }
  | {
      type: "START_SNAPSHOT_EXPORT_SESSION";
      tabId: number;
      origin: string;
      kinds: CleanableStorageKind[];
      includeSensitive?: boolean;
      maxOpfsEntries?: number;
      maxTotalBytes?: number;
    }
  | {
      type: "NEXT_SNAPSHOT_EXPORT_CHUNK";
      sessionId: string;
    }
  | {
      type: "CLOSE_SNAPSHOT_EXPORT_SESSION";
      sessionId: string;
    }
  | { type: "DELETE_SNAPSHOT"; snapshotId: string }
  | {
      type: "PREPARE_RESTORE_PLAN";
      tabId: number;
      origin: string;
      manifest: SnapshotManifest;
      conflictPolicy: RestoreConflictPolicy;
      payloads: Record<string, string>;
    }
  | {
      type: "START_RESTORE_STAGING";
      tabId: number;
      origin: string;
      manifest: SnapshotManifest;
      conflictPolicy: RestoreConflictPolicy;
    }
  | {
      type: "APPEND_RESTORE_CHUNK";
      sessionId: string;
      archivePath: string;
      base64: string;
      done: boolean;
    }
  | {
      type: "FINALIZE_RESTORE_PLAN";
      sessionId: string;
    }
  | {
      type: "EXECUTE_RESTORE_PLAN";
      planId: string;
      userConfirmed: boolean;
      overwriteRiskAcknowledged: boolean;
    }
  | { type: "LIST_RULES" }
  | { type: "SAVE_RULE"; rule: StorageRule }
  | { type: "DELETE_RULE"; ruleId: string }
  | { type: "RUN_RULES_NOW" }
  | { type: "GET_RULE_LOGS" }
  | {
      type: "FIND_DUPLICATES";
      tabId: number;
      origin: string;
      requestId?: string;
    }
  | { type: "OPEN_DASHBOARD"; hash?: string }
  | { type: "OPEN_SIDE_PANEL"; tabId?: number };

export type FrilDiskResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: StorageError };

export interface ExtensionOverviewState {
  origins: OriginScanRecord[];
  activeSession: ScanSession | null;
  settings: FrilDiskSettings;
  pendingPlans: CleanupPlan[];
  capabilities: {
    hasHostPermission: boolean;
    hasAlarms: boolean;
    hasNotifications: boolean;
    hasDownloads: boolean;
  };
}

export interface ActiveTabState {
  tab: OpenTabTarget | null;
  record: OriginScanRecord | null;
  restricted: boolean;
  restrictedReason?: string;
}

export interface OpfsChunkResponse {
  path: string;
  offset: number;
  totalBytes: number;
  lastModified?: number | null;
  base64: string;
  done: boolean;
}

export interface IdBRecordsPage {
  dbName: string;
  storeName: string;
  totalCount: number | null;
  offset: number;
  limit: number;
  hasMore: boolean;
  records: IndexedDbRecordItem[];
}

export interface CacheEntriesPage {
  cacheName: string;
  totalCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  entries: CacheEntryInfo[];
}

export interface CacheBodyPreview {
  url: string;
  opaque: boolean;
  contentType: string | null;
  bytes: number | null;
  truncated: boolean;
  mode: "text" | "json" | "image" | "hex" | "opaque";
  textContent?: string;
  hexDump?: string;
  base64Data?: string;
}

export interface FullSnapshotExportBundle {
  manifest: SnapshotManifest;
  /** Map of archivePath -> base64 content for ZIP packaging. */
  filesBase64: Record<string, string>;
}

export interface InspectorContextResponse {
  origin: string;
  context: ExecutionContextRef;
  partition: StoragePartitionState;
}

export interface OpfsReadSessionStartResponse {
  sessionId: string;
  path: string;
  totalBytes: number;
  lastModified: number | null;
  context: ExecutionContextRef;
}

export type SnapshotExportChunkEvent =
  | {
      event: "entry-chunk";
      archivePath: string;
      base64: string;
      entryDone: boolean;
      bytesExported: number;
      entriesCompleted: number;
    }
  | {
      event: "manifest";
      manifest: SnapshotManifest;
      done: true;
    }
  | {
      event: "cancelled";
      manifest: SnapshotManifest;
      done: true;
    };

export type ResponseTypeMap = {
  PING: { pong: true; version: string };
  GET_STATE: ExtensionOverviewState;
  GET_SETTINGS: FrilDiskSettings;
  UPDATE_SETTINGS: FrilDiskSettings;
  LIST_OPEN_TABS: OpenTabTarget[];
  GET_ACTIVE_TAB_STATE: ActiveTabState;
  SCAN_CURRENT_TAB: OriginScanRecord;
  SCAN_TAB: OriginScanRecord;
  SCAN_OPEN_TABS: { session: ScanSession; records: OriginScanRecord[] };
  ABORT_OPERATION: { aborted: boolean };
  SET_ORIGIN_PROTECTED: OriginScanRecord;
  CREATE_CLEANUP_PLAN: CleanupPlan;
  EXECUTE_CLEANUP_PLAN: CleanupResult;
  GET_HISTORY: HistoryEntry[];
  GET_CLEANUP_LOGS: CleanupLogEntry[];
  GET_ACTIVITY_SAMPLES: ActivitySample[];
  CLEAR_HISTORY: { cleared: true };
  RESOLVE_INSPECTOR_CONTEXT: InspectorContextResponse;
  START_OPFS_READ_SESSION: OpfsReadSessionStartResponse;
  READ_OPFS_SESSION_CHUNK: OpfsChunkResponse;
  CLOSE_OPFS_READ_SESSION: { closed: true };
  INSPECT_OPFS_LIST: OpfsEntry[];
  INSPECT_OPFS_PREVIEW: OpfsPreviewResult;
  INSPECT_OPFS_READ_CHUNK: OpfsChunkResponse;
  INSPECT_OPFS_HASH: { path: string; sha256: string; bytes: number };
  INSPECT_OPFS_DELETE: { deleted: true; path: string };
  INSPECT_OPFS_LIST_ALL: OpfsEntry[];
  INSPECT_OPFS_TRAVERSE: OpfsTraversalResult;
  INSPECT_IDB_DATABASES: IndexedDbInfo[];
  INSPECT_IDB_RECORDS: IdBRecordsPage;
  INSPECT_IDB_PUT_RECORD: { updated: true };
  INSPECT_IDB_DELETE_RECORD: { deleted: true };
  INSPECT_IDB_CLEAR_STORE: { cleared: true };
  INSPECT_IDB_DELETE_DB: { deleted: true };
  INSPECT_CACHES_LIST: CacheStorageInfo[];
  INSPECT_CACHE_ENTRIES: CacheEntriesPage;
  INSPECT_CACHE_PREVIEW: CacheBodyPreview;
  INSPECT_CACHE_DELETE_ENTRY: { deleted: boolean };
  INSPECT_CACHE_DELETE_CACHE: { deleted: boolean };
  INSPECT_WEB_STORAGE_LIST: WebStorageItem[];
  INSPECT_WEB_STORAGE_SET: { updated: true };
  INSPECT_WEB_STORAGE_DELETE: { deleted: true };
  INSPECT_PWA_SUMMARY: PwaStorageSummary;
  INSPECT_AI_ARTIFACTS: AiArtifactCandidate[];
  INSPECT_STORAGE_BUCKETS: StorageBucketInfo[];
  LIST_SNAPSHOTS: SnapshotManifest[];
  CREATE_METADATA_SNAPSHOT: SnapshotManifest;
  EXPORT_FULL_SNAPSHOT_DATA: FullSnapshotExportBundle;
  START_SNAPSHOT_EXPORT_SESSION: {
    sessionId: string;
    origin: string;
    context: ExecutionContextRef;
  };
  NEXT_SNAPSHOT_EXPORT_CHUNK: SnapshotExportChunkEvent;
  CLOSE_SNAPSHOT_EXPORT_SESSION: { closed: true };
  DELETE_SNAPSHOT: { deleted: true };
  PREPARE_RESTORE_PLAN: RestorePlan;
  START_RESTORE_STAGING: {
    sessionId: string;
    origin: string;
    maxStagedBytes: number;
  };
  APPEND_RESTORE_CHUNK: {
    archivePath: string;
    stagedBytes: number;
    totalStagedBytes: number;
  };
  FINALIZE_RESTORE_PLAN: RestorePlan;
  EXECUTE_RESTORE_PLAN: RestoreResult;
  LIST_RULES: StorageRule[];
  SAVE_RULE: StorageRule;
  DELETE_RULE: { deleted: true };
  RUN_RULES_NOW: RuleExecutionRecord[];
  GET_RULE_LOGS: RuleExecutionRecord[];
  FIND_DUPLICATES: DuplicateGroup[];
  OPEN_DASHBOARD: { opened: true };
  OPEN_SIDE_PANEL: { opened: boolean };
};

/** Helper for UI views to send typed runtime messages to the background service worker. */
export async function sendRequest<K extends FrilDiskRequest["type"]>(
  request: Extract<FrilDiskRequest, { type: K }>,
): Promise<FrilDiskResponse<ResponseTypeMap[K]>> {
  try {
    const response = (await chrome.runtime.sendMessage(request)) as
      | FrilDiskResponse<ResponseTypeMap[K]>
      | undefined;
    if (!response || typeof response !== "object" || !("ok" in response)) {
      return {
        ok: false,
        error: {
          code: "EXECUTION_FAILED",
          message: "No response received from FrilDisk background worker.",
          recoverable: true,
        },
      };
    }
    return response;
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "EXECUTION_FAILED",
        message: err instanceof Error ? err.message : String(err),
        recoverable: true,
      },
    };
  }
}
