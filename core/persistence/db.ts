import type {
  ActivitySample,
  CleanupLogEntry,
  HistoryEntry,
  OriginScanRecord,
  RuleExecutionRecord,
  SnapshotManifest,
  StorageRule,
} from "../storage/types";

export const DB_NAME = "frildisk-internal";
export const DB_VERSION = 2;

export const STORE_NAMES = {
  origins: "origins",
  history: "history",
  cleanupLogs: "cleanup_logs",
  snapshots: "snapshots",
  rules: "rules",
  ruleLogs: "rule_logs",
  activity: "activity_samples",
} as const;

export const MAX_CLEANUP_LOGS = 300;
export const MAX_RULE_LOGS = 500;
export const MAX_ACTIVITY_SAMPLES = 1000;
export const MAX_STORED_METADATA_SNAPSHOTS = 100;

/**
 * Pure schema migration helper invoked inside IndexedDB onupgradeneeded.
 * Supports clean migration from v0 -> v1 -> v2 without losing existing records.
 */
export function applyDatabaseMigrations(
  db: IDBDatabase,
  oldVersion: number,
): void {
  if (oldVersion < 1) {
    if (!db.objectStoreNames.contains(STORE_NAMES.origins)) {
      db.createObjectStore(STORE_NAMES.origins, { keyPath: "origin" });
    }
    if (!db.objectStoreNames.contains(STORE_NAMES.history)) {
      const hist = db.createObjectStore(STORE_NAMES.history, { keyPath: "id" });
      hist.createIndex("by_origin", "origin", { unique: false });
      hist.createIndex("by_observedAt", "observedAt", { unique: false });
    }
    if (!db.objectStoreNames.contains(STORE_NAMES.cleanupLogs)) {
      const logs = db.createObjectStore(STORE_NAMES.cleanupLogs, {
        keyPath: "id",
      });
      logs.createIndex("by_executedAt", "executedAt", { unique: false });
    }
  }
  if (oldVersion < 2) {
    if (!db.objectStoreNames.contains(STORE_NAMES.snapshots)) {
      const snaps = db.createObjectStore(STORE_NAMES.snapshots, {
        keyPath: "id",
      });
      snaps.createIndex("by_origin", "origin", { unique: false });
      snaps.createIndex("by_createdAt", "createdAt", { unique: false });
    }
    if (!db.objectStoreNames.contains(STORE_NAMES.rules)) {
      db.createObjectStore(STORE_NAMES.rules, { keyPath: "id" });
    }
    if (!db.objectStoreNames.contains(STORE_NAMES.ruleLogs)) {
      const rlogs = db.createObjectStore(STORE_NAMES.ruleLogs, {
        keyPath: "id",
      });
      rlogs.createIndex("by_evaluatedAt", "evaluatedAt", { unique: false });
    }
    if (!db.objectStoreNames.contains(STORE_NAMES.activity)) {
      const act = db.createObjectStore(STORE_NAMES.activity, { keyPath: "id" });
      act.createIndex("by_origin", "origin", { unique: false });
      act.createIndex("by_observedAt", "observedAt", { unique: false });
    }
  }
}

export interface FrilDiskStore {
  getAllOrigins(): Promise<OriginScanRecord[]>;
  getOrigin(origin: string): Promise<OriginScanRecord | undefined>;
  putOrigin(record: OriginScanRecord): Promise<void>;
  deleteOrigin(origin: string): Promise<void>;

  appendHistory(
    entry: HistoryEntry,
    retentionDays: number,
    maxPerOrigin: number,
  ): Promise<void>;
  getHistory(origin?: string): Promise<HistoryEntry[]>;
  clearHistory(origin?: string): Promise<void>;

  appendCleanupLog(entry: CleanupLogEntry): Promise<void>;
  getCleanupLogs(): Promise<CleanupLogEntry[]>;

  putSnapshot(manifest: SnapshotManifest): Promise<void>;
  getSnapshots(): Promise<SnapshotManifest[]>;
  deleteSnapshot(id: string): Promise<void>;

  putRule(rule: StorageRule): Promise<void>;
  getRules(): Promise<StorageRule[]>;
  deleteRule(id: string): Promise<void>;

  appendRuleLog(entry: RuleExecutionRecord): Promise<void>;
  getRuleLogs(): Promise<RuleExecutionRecord[]>;

  appendActivity(sample: ActivitySample): Promise<void>;
  getActivity(origin?: string): Promise<ActivitySample[]>;
}

/** Prune history entries by retention window and max entries per origin. */
export function selectHistoryIdsToPrune(
  entries: readonly HistoryEntry[],
  retentionDays: number,
  maxPerOrigin: number,
  now = Date.now(),
): string[] {
  const cutoff = now - retentionDays * 86_400_000;
  const toDelete = new Set<string>();
  const byOrigin = new Map<string, HistoryEntry[]>();

  for (const e of entries) {
    if (e.observedAt < cutoff) {
      toDelete.add(e.id);
      continue;
    }
    const list = byOrigin.get(e.origin) ?? [];
    list.push(e);
    byOrigin.set(e.origin, list);
  }

  for (const list of byOrigin.values()) {
    if (list.length > maxPerOrigin) {
      list.sort((a, b) => b.observedAt - a.observedAt);
      for (const excess of list.slice(maxPerOrigin)) {
        toDelete.add(excess.id);
      }
    }
  }

  return Array.from(toDelete);
}

function openInternalDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      applyDatabaseMigrations(req.result, event.oldVersion);
    };
    req.onerror = () =>
      reject(req.error ?? new Error("Failed to open FrilDisk DB"));
    req.onsuccess = () => resolve(req.result);
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => Promise<T> | IDBRequest<T>,
): Promise<T> {
  const db = await openInternalDb();
  try {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const res = fn(store);
    if (res instanceof IDBRequest) {
      return await new Promise<T>((resolve, reject) => {
        res.onsuccess = () => resolve(res.result);
        res.onerror = () => reject(res.error);
      });
    }
    const value = await res;
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("Transaction error"));
    });
    return value;
  } finally {
    db.close();
  }
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class IndexedDbFrilDiskStore implements FrilDiskStore {
  async getAllOrigins(): Promise<OriginScanRecord[]> {
    const rows = await withStore<OriginScanRecord[]>(
      STORE_NAMES.origins,
      "readonly",
      (s) => s.getAll(),
    );
    return rows.sort((a, b) => (b.lastScannedAt ?? 0) - (a.lastScannedAt ?? 0));
  }

  async getOrigin(origin: string): Promise<OriginScanRecord | undefined> {
    return withStore<OriginScanRecord | undefined>(
      STORE_NAMES.origins,
      "readonly",
      (s) => s.get(origin),
    );
  }

  async putOrigin(record: OriginScanRecord): Promise<void> {
    await withStore(STORE_NAMES.origins, "readwrite", async (s) => {
      await idbReq(s.put(record));
    });
  }

  async deleteOrigin(origin: string): Promise<void> {
    await withStore(STORE_NAMES.origins, "readwrite", async (s) => {
      await idbReq(s.delete(origin));
    });
  }

  async appendHistory(
    entry: HistoryEntry,
    retentionDays: number,
    maxPerOrigin: number,
  ): Promise<void> {
    await withStore(STORE_NAMES.history, "readwrite", async (s) => {
      await idbReq(s.put(entry));
      const all = await idbReq(s.getAll() as IDBRequest<HistoryEntry[]>);
      const pruneIds = selectHistoryIdsToPrune(
        all,
        retentionDays,
        maxPerOrigin,
      );
      for (const id of pruneIds) {
        await idbReq(s.delete(id));
      }
    });
  }

  async getHistory(origin?: string): Promise<HistoryEntry[]> {
    const rows = await withStore<HistoryEntry[]>(
      STORE_NAMES.history,
      "readonly",
      (s) =>
        origin
          ? (s.index("by_origin").getAll(origin) as IDBRequest<HistoryEntry[]>)
          : (s.getAll() as IDBRequest<HistoryEntry[]>),
    );
    return rows.sort((a, b) => a.observedAt - b.observedAt);
  }

  async clearHistory(origin?: string): Promise<void> {
    await withStore(STORE_NAMES.history, "readwrite", async (s) => {
      if (!origin) {
        await idbReq(s.clear());
        return;
      }
      const rows = await idbReq(
        s.index("by_origin").getAll(origin) as IDBRequest<HistoryEntry[]>,
      );
      for (const r of rows) {
        await idbReq(s.delete(r.id));
      }
    });
  }

  async appendCleanupLog(entry: CleanupLogEntry): Promise<void> {
    await withStore(STORE_NAMES.cleanupLogs, "readwrite", async (s) => {
      await idbReq(s.put(entry));
      const all = await idbReq(s.getAll() as IDBRequest<CleanupLogEntry[]>);
      if (all.length > MAX_CLEANUP_LOGS) {
        all.sort((a, b) => b.executedAt - a.executedAt);
        for (const excess of all.slice(MAX_CLEANUP_LOGS)) {
          await idbReq(s.delete(excess.id));
        }
      }
    });
  }

  async getCleanupLogs(): Promise<CleanupLogEntry[]> {
    const rows = await withStore<CleanupLogEntry[]>(
      STORE_NAMES.cleanupLogs,
      "readonly",
      (s) => s.getAll(),
    );
    return rows.sort((a, b) => b.executedAt - a.executedAt);
  }

  async putSnapshot(manifest: SnapshotManifest): Promise<void> {
    await withStore(STORE_NAMES.snapshots, "readwrite", async (s) => {
      await idbReq(s.put(manifest));
      const all = await idbReq(s.getAll() as IDBRequest<SnapshotManifest[]>);
      if (all.length > MAX_STORED_METADATA_SNAPSHOTS) {
        all.sort((a, b) => b.createdAt - a.createdAt);
        for (const excess of all.slice(MAX_STORED_METADATA_SNAPSHOTS)) {
          await idbReq(s.delete(excess.id));
        }
      }
    });
  }

  async getSnapshots(): Promise<SnapshotManifest[]> {
    const rows = await withStore<SnapshotManifest[]>(
      STORE_NAMES.snapshots,
      "readonly",
      (s) => s.getAll(),
    );
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  async deleteSnapshot(id: string): Promise<void> {
    await withStore(STORE_NAMES.snapshots, "readwrite", async (s) => {
      await idbReq(s.delete(id));
    });
  }

  async putRule(rule: StorageRule): Promise<void> {
    await withStore(STORE_NAMES.rules, "readwrite", async (s) => {
      await idbReq(s.put(rule));
    });
  }

  async getRules(): Promise<StorageRule[]> {
    const rows = await withStore<StorageRule[]>(
      STORE_NAMES.rules,
      "readonly",
      (s) => s.getAll(),
    );
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  async deleteRule(id: string): Promise<void> {
    await withStore(STORE_NAMES.rules, "readwrite", async (s) => {
      await idbReq(s.delete(id));
    });
  }

  async appendRuleLog(entry: RuleExecutionRecord): Promise<void> {
    await withStore(STORE_NAMES.ruleLogs, "readwrite", async (s) => {
      await idbReq(s.put(entry));
      const all = await idbReq(s.getAll() as IDBRequest<RuleExecutionRecord[]>);
      if (all.length > MAX_RULE_LOGS) {
        all.sort((a, b) => b.evaluatedAt - a.evaluatedAt);
        for (const excess of all.slice(MAX_RULE_LOGS)) {
          await idbReq(s.delete(excess.id));
        }
      }
    });
  }

  async getRuleLogs(): Promise<RuleExecutionRecord[]> {
    const rows = await withStore<RuleExecutionRecord[]>(
      STORE_NAMES.ruleLogs,
      "readonly",
      (s) => s.getAll(),
    );
    return rows.sort((a, b) => b.evaluatedAt - a.evaluatedAt);
  }

  async appendActivity(sample: ActivitySample): Promise<void> {
    await withStore(STORE_NAMES.activity, "readwrite", async (s) => {
      await idbReq(s.put(sample));
      const all = await idbReq(s.getAll() as IDBRequest<ActivitySample[]>);
      if (all.length > MAX_ACTIVITY_SAMPLES) {
        all.sort((a, b) => b.observedAt - a.observedAt);
        for (const excess of all.slice(MAX_ACTIVITY_SAMPLES)) {
          await idbReq(s.delete(excess.id));
        }
      }
    });
  }

  async getActivity(origin?: string): Promise<ActivitySample[]> {
    const rows = await withStore<ActivitySample[]>(
      STORE_NAMES.activity,
      "readonly",
      (s) =>
        origin
          ? (s.index("by_origin").getAll(origin) as IDBRequest<
              ActivitySample[]
            >)
          : (s.getAll() as IDBRequest<ActivitySample[]>),
    );
    return rows.sort((a, b) => b.observedAt - a.observedAt);
  }
}

/** In-memory store for deterministic unit/integration testing outside a browser. */
export class MemoryFrilDiskStore implements FrilDiskStore {
  private readonly origins = new Map<string, OriginScanRecord>();
  private history: HistoryEntry[] = [];
  private cleanupLogs: CleanupLogEntry[] = [];
  private readonly snapshots = new Map<string, SnapshotManifest>();
  private readonly rules = new Map<string, StorageRule>();
  private ruleLogs: RuleExecutionRecord[] = [];
  private activity: ActivitySample[] = [];

  async getAllOrigins(): Promise<OriginScanRecord[]> {
    return Array.from(this.origins.values()).sort(
      (a, b) => (b.lastScannedAt ?? 0) - (a.lastScannedAt ?? 0),
    );
  }
  async getOrigin(origin: string): Promise<OriginScanRecord | undefined> {
    return this.origins.get(origin);
  }
  async putOrigin(record: OriginScanRecord): Promise<void> {
    this.origins.set(record.origin, record);
  }
  async deleteOrigin(origin: string): Promise<void> {
    this.origins.delete(origin);
  }
  async appendHistory(
    entry: HistoryEntry,
    retentionDays: number,
    maxPerOrigin: number,
  ): Promise<void> {
    this.history.push(entry);
    const prune = new Set(
      selectHistoryIdsToPrune(this.history, retentionDays, maxPerOrigin),
    );
    this.history = this.history.filter((e) => !prune.has(e.id));
  }
  async getHistory(origin?: string): Promise<HistoryEntry[]> {
    return (
      origin
        ? this.history.filter((h) => h.origin === origin)
        : [...this.history]
    ).sort((a, b) => a.observedAt - b.observedAt);
  }
  async clearHistory(origin?: string): Promise<void> {
    this.history = origin
      ? this.history.filter((h) => h.origin !== origin)
      : [];
  }
  async appendCleanupLog(entry: CleanupLogEntry): Promise<void> {
    this.cleanupLogs.unshift(entry);
    if (this.cleanupLogs.length > MAX_CLEANUP_LOGS) {
      this.cleanupLogs.length = MAX_CLEANUP_LOGS;
    }
  }
  async getCleanupLogs(): Promise<CleanupLogEntry[]> {
    return [...this.cleanupLogs];
  }
  async putSnapshot(manifest: SnapshotManifest): Promise<void> {
    this.snapshots.set(manifest.id, manifest);
  }
  async getSnapshots(): Promise<SnapshotManifest[]> {
    return Array.from(this.snapshots.values()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
  }
  async deleteSnapshot(id: string): Promise<void> {
    this.snapshots.delete(id);
  }
  async putRule(rule: StorageRule): Promise<void> {
    this.rules.set(rule.id, rule);
  }
  async getRules(): Promise<StorageRule[]> {
    return Array.from(this.rules.values()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
  }
  async deleteRule(id: string): Promise<void> {
    this.rules.delete(id);
  }
  async appendRuleLog(entry: RuleExecutionRecord): Promise<void> {
    this.ruleLogs.unshift(entry);
    if (this.ruleLogs.length > MAX_RULE_LOGS) {
      this.ruleLogs.length = MAX_RULE_LOGS;
    }
  }
  async getRuleLogs(): Promise<RuleExecutionRecord[]> {
    return [...this.ruleLogs];
  }
  async appendActivity(sample: ActivitySample): Promise<void> {
    this.activity.unshift(sample);
    if (this.activity.length > MAX_ACTIVITY_SAMPLES) {
      this.activity.length = MAX_ACTIVITY_SAMPLES;
    }
  }
  async getActivity(origin?: string): Promise<ActivitySample[]> {
    return origin
      ? this.activity.filter((a) => a.origin === origin)
      : [...this.activity];
  }
}

let singletonStore: FrilDiskStore | null = null;

export function getStore(): FrilDiskStore {
  if (!singletonStore) {
    singletonStore =
      typeof indexedDB !== "undefined"
        ? new IndexedDbFrilDiskStore()
        : new MemoryFrilDiskStore();
  }
  return singletonStore;
}
