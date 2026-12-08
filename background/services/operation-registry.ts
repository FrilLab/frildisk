import { invalidateCleanupPlan } from "../../core/cleanup/engine";
import type { IncrementalSha256 } from "../../core/security/sha256";
import { originsEqual } from "../../core/storage/origin";
import type {
  CleanupPlan,
  ExecutionContextRef,
  RestorePlan,
  SnapshotManifest,
  StoragePartitionState,
} from "../../core/storage/types";

export interface StagedRestoreRecord {
  plan: RestorePlan;
  manifest: SnapshotManifest;
  /** Verified archivePath -> raw bytes staged in background memory, bound to plan.id. */
  payloads: Readonly<Record<string, Uint8Array>>;
  /** Verified archivePath -> expected sha256 hex digest. */
  expectedHashes: Readonly<Record<string, string>>;
  consumed: boolean;
}

export interface OpfsReadSession {
  readonly id: string;
  readonly origin: string;
  readonly context: ExecutionContextRef;
  readonly partition: StoragePartitionState;
  readonly path: string;
  readonly expectedBytes: number;
  readonly expectedLastModified: number | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  invalidatedReason?: string;
}

export interface ChunkedRestoreStagingSession {
  readonly id: string;
  readonly origin: string;
  readonly context: ExecutionContextRef;
  readonly partition: StoragePartitionState;
  readonly manifest: SnapshotManifest;
  readonly conflictPolicy: RestorePlan["conflictPolicy"];
  readonly expectedHashes: Map<string, string>;
  readonly activeHashers: Map<string, IncrementalSha256>;
  readonly entryChunks: Map<string, Uint8Array[]>;
  readonly completedPayloads: Record<string, Uint8Array>;
  totalStagedBytes: number;
  readonly maxStagedBytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  invalidatedReason?: string;
}

export interface ActiveStreamingExportSession {
  readonly id: string;
  readonly origin: string;
  readonly context: ExecutionContextRef;
  readonly partition: StoragePartitionState;
  readonly abortController: AbortController;
  readonly releaseLock: () => void;
  readonly nextChunk: () => Promise<
    import("../../core/transport/protocol").SnapshotExportChunkEvent
  >;
  readonly close: () => void;
  invalidatedReason?: string;
}

const SESSION_TTL_MS = 10 * 60_000;

/**
 * Central background-owned registry for:
 * - CleanupPlan (expiring, single-use, invalidated on navigation/permission/protection)
 * - RestorePlan + verified staged payloads (expiring, single-use, immutable)
 * - Document-bound OPFS read sessions (invalidated on reload/navigation/tab close)
 * - Chunked restore staging sessions (bounded memory + incremental SHA-256)
 * - Streaming snapshot export sessions (backpressure + cancellation + lock release)
 * - AbortControllers for cancellable operations
 */
export class OperationRegistry {
  private readonly cleanupPlans = new Map<string, CleanupPlan>();
  private readonly restorePlans = new Map<string, StagedRestoreRecord>();
  private readonly opfsReadSessions = new Map<string, OpfsReadSession>();
  private readonly restoreStagingSessions = new Map<
    string,
    ChunkedRestoreStagingSession
  >();
  private readonly exportSessions = new Map<
    string,
    ActiveStreamingExportSession
  >();
  private readonly activeLocks = new Set<string>();
  private readonly abortControllers = new Map<string, AbortController>();

  // --- Lightweight operation locks (e.g. single-flight rules evaluation) ---
  acquireLock(lockKey: string): boolean {
    if (this.activeLocks.has(lockKey)) return false;
    this.activeLocks.add(lockKey);
    return true;
  }

  releaseLock(lockKey: string): void {
    this.activeLocks.delete(lockKey);
  }

  // --- AbortControllers ---
  registerAbort(requestId: string): AbortController {
    const existing = this.abortControllers.get(requestId);
    if (existing) existing.abort();
    const ctrl = new AbortController();
    this.abortControllers.set(requestId, ctrl);
    return ctrl;
  }

  abort(requestId: string): boolean {
    const exp = this.exportSessions.get(requestId);
    if (exp) {
      exp.invalidatedReason = "Cancelled by user.";
      exp.abortController.abort();
      exp.close();
      this.exportSessions.delete(requestId);
      return true;
    }
    const ctrl = this.abortControllers.get(requestId);
    if (!ctrl) return false;
    ctrl.abort();
    this.abortControllers.delete(requestId);
    return true;
  }

  clearAbort(requestId: string): void {
    this.abortControllers.delete(requestId);
  }

  // --- Document-Bound OPFS Read Sessions (P0-6) ---
  createOpfsReadSession(
    params: Omit<OpfsReadSession, "id" | "createdAt" | "expiresAt">,
  ): OpfsReadSession {
    this.pruneExpired();
    if (this.opfsReadSessions.size >= 16) {
      const oldest = this.opfsReadSessions.keys().next().value;
      if (oldest) this.opfsReadSessions.delete(oldest);
    }
    const now = Date.now();
    const session: OpfsReadSession = {
      ...params,
      id: `opfs-read-${now}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.opfsReadSessions.set(session.id, session);
    return session;
  }

  getOpfsReadSession(sessionId: string): OpfsReadSession | undefined {
    this.pruneExpired();
    return this.opfsReadSessions.get(sessionId);
  }

  closeOpfsReadSession(sessionId: string): void {
    this.opfsReadSessions.delete(sessionId);
  }

  // --- Chunked Restore Staging Sessions (P0-4) ---
  createRestoreStagingSession(params: {
    origin: string;
    context: ExecutionContextRef;
    partition: StoragePartitionState;
    manifest: SnapshotManifest;
    conflictPolicy: RestorePlan["conflictPolicy"];
    maxStagedBytes: number;
  }): ChunkedRestoreStagingSession {
    this.pruneExpired();
    if (this.restoreStagingSessions.size >= 4) {
      const oldest = this.restoreStagingSessions.keys().next().value;
      if (oldest) this.restoreStagingSessions.delete(oldest);
    }
    const expectedHashes = new Map<string, string>();
    for (const entry of params.manifest.entries) {
      if (entry.archivePath && entry.sha256) {
        expectedHashes.set(entry.archivePath, entry.sha256.toLowerCase());
      }
    }
    const now = Date.now();
    const session: ChunkedRestoreStagingSession = {
      id: `stage-${now}-${Math.random().toString(36).slice(2, 8)}`,
      origin: params.origin,
      context: params.context,
      partition: params.partition,
      manifest: params.manifest,
      conflictPolicy: params.conflictPolicy,
      expectedHashes,
      activeHashers: new Map(),
      entryChunks: new Map(),
      completedPayloads: {},
      totalStagedBytes: 0,
      maxStagedBytes: params.maxStagedBytes,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.restoreStagingSessions.set(session.id, session);
    return session;
  }

  getRestoreStagingSession(
    sessionId: string,
  ): ChunkedRestoreStagingSession | undefined {
    this.pruneExpired();
    return this.restoreStagingSessions.get(sessionId);
  }

  deleteRestoreStagingSession(sessionId: string): void {
    this.restoreStagingSessions.delete(sessionId);
  }

  // --- Streaming Snapshot Export Sessions (P0-4) ---
  registerExportSession(session: ActiveStreamingExportSession): void {
    this.exportSessions.set(session.id, session);
  }

  getExportSession(
    sessionId: string,
  ): ActiveStreamingExportSession | undefined {
    return this.exportSessions.get(sessionId);
  }

  closeExportSession(sessionId: string): void {
    const s = this.exportSessions.get(sessionId);
    if (s) {
      s.close();
      this.exportSessions.delete(sessionId);
    }
  }

  // --- Cleanup Plans ---
  saveCleanupPlan(plan: CleanupPlan): void {
    this.pruneExpired();
    this.cleanupPlans.set(plan.id, plan);
  }

  getCleanupPlan(planId: string): CleanupPlan | undefined {
    this.pruneExpired();
    return this.cleanupPlans.get(planId);
  }

  listPendingCleanupPlans(): CleanupPlan[] {
    this.pruneExpired();
    return Array.from(this.cleanupPlans.values()).filter(
      (p) => p.status === "ready" || p.status === "draft",
    );
  }

  consumeCleanupPlan(planId: string): CleanupPlan | undefined {
    const plan = this.cleanupPlans.get(planId);
    if (!plan) return undefined;
    this.cleanupPlans.delete(planId);
    return plan;
  }

  // --- Restore Plans ---
  saveRestorePlan(record: StagedRestoreRecord): void {
    this.pruneExpired();
    if (this.restorePlans.size >= 5) {
      const oldestKey = this.restorePlans.keys().next().value;
      if (oldestKey) this.restorePlans.delete(oldestKey);
    }
    this.restorePlans.set(record.plan.id, record);
  }

  consumeRestorePlan(planId: string): StagedRestoreRecord | undefined {
    const rec = this.restorePlans.get(planId);
    if (!rec || rec.consumed) return undefined;
    rec.consumed = true;
    this.restorePlans.delete(planId);
    return rec;
  }

  // --- Lifecycle invalidation ---
  invalidatePlansForTab(tabId: number, reason: string): void {
    for (const [id, plan] of this.cleanupPlans.entries()) {
      if (plan.context.tabId === tabId) {
        this.cleanupPlans.set(id, invalidateCleanupPlan(plan, reason));
      }
    }
    for (const [id, rec] of this.restorePlans.entries()) {
      if (rec.plan.context?.tabId === tabId) {
        this.restorePlans.delete(id);
      }
    }
    for (const session of this.opfsReadSessions.values()) {
      if (session.context.tabId === tabId) {
        session.invalidatedReason = reason;
      }
    }
    for (const st of this.restoreStagingSessions.values()) {
      if (st.context.tabId === tabId) {
        st.invalidatedReason = reason;
      }
    }
    for (const [id, exp] of this.exportSessions.entries()) {
      if (exp.context.tabId === tabId) {
        exp.invalidatedReason = reason;
        exp.abortController.abort();
        exp.close();
        this.exportSessions.delete(id);
      }
    }
  }

  invalidatePlansForOrigin(origin: string, reason: string): void {
    for (const [id, plan] of this.cleanupPlans.entries()) {
      if (originsEqual(plan.origin, origin)) {
        this.cleanupPlans.set(id, invalidateCleanupPlan(plan, reason));
      }
    }
    for (const [id, rec] of this.restorePlans.entries()) {
      if (originsEqual(rec.plan.targetOrigin, origin)) {
        this.restorePlans.delete(id);
      }
    }
    for (const session of this.opfsReadSessions.values()) {
      if (originsEqual(session.origin, origin)) {
        session.invalidatedReason = reason;
      }
    }
    for (const st of this.restoreStagingSessions.values()) {
      if (originsEqual(st.origin, origin)) {
        st.invalidatedReason = reason;
      }
    }
    for (const [id, exp] of this.exportSessions.entries()) {
      if (originsEqual(exp.origin, origin)) {
        exp.invalidatedReason = reason;
        exp.abortController.abort();
        exp.close();
        this.exportSessions.delete(id);
      }
    }
  }

  invalidateAllPlans(reason: string): void {
    for (const [id, plan] of this.cleanupPlans.entries()) {
      this.cleanupPlans.set(id, invalidateCleanupPlan(plan, reason));
    }
    this.restorePlans.clear();
    for (const session of this.opfsReadSessions.values()) {
      session.invalidatedReason = reason;
    }
    for (const st of this.restoreStagingSessions.values()) {
      st.invalidatedReason = reason;
    }
    for (const [id, exp] of this.exportSessions.entries()) {
      exp.invalidatedReason = reason;
      exp.abortController.abort();
      exp.close();
      this.exportSessions.delete(id);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, plan] of this.cleanupPlans.entries()) {
      if (now > plan.expiresAt + 60_000) {
        this.cleanupPlans.delete(id);
      }
    }
    for (const [id, rec] of this.restorePlans.entries()) {
      if (now > rec.plan.expiresAt) {
        this.restorePlans.delete(id);
      }
    }
    for (const [id, s] of this.opfsReadSessions.entries()) {
      if (now > s.expiresAt) {
        this.opfsReadSessions.delete(id);
      }
    }
    for (const [id, st] of this.restoreStagingSessions.entries()) {
      if (now > st.expiresAt) {
        this.restoreStagingSessions.delete(id);
      }
    }
  }
}
