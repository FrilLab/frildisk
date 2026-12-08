import { invalidateCleanupPlan } from "../../core/cleanup/engine";
import { originsEqual } from "../../core/storage/origin";
import type {
  CleanupPlan,
  RestorePlan,
  SnapshotManifest,
} from "../../core/storage/types";

export interface StagedRestoreRecord {
  plan: RestorePlan;
  manifest: SnapshotManifest;
  /** Verified archivePath -> base64 payloads staged in background memory, bound to plan.id. */
  payloads: Readonly<Record<string, string>>;
  /** Verified archivePath -> expected sha256 hex digest. */
  expectedHashes: Readonly<Record<string, string>>;
  consumed: boolean;
}

/**
 * Central background-owned registry for:
 * - CleanupPlan (expiring, single-use, invalidated on navigation/permission/protection)
 * - RestorePlan + verified staged payloads (expiring, single-use, immutable)
 * - Exclusive concurrency locks preventing duplicate/overlapping destructive executions
 * - AbortControllers for cancellable operations
 */
export class OperationRegistry {
  private readonly cleanupPlans = new Map<string, CleanupPlan>();
  private readonly restorePlans = new Map<string, StagedRestoreRecord>();
  private readonly activeLocks = new Set<string>();
  private readonly abortControllers = new Map<string, AbortController>();

  // --- Exclusive execution locks ---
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
    const ctrl = this.abortControllers.get(requestId);
    if (!ctrl) return false;
    ctrl.abort();
    this.abortControllers.delete(requestId);
    return true;
  }

  clearAbort(requestId: string): void {
    this.abortControllers.delete(requestId);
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

  /** Atomically consume a cleanup plan so duplicate messages/clicks can never execute it twice. */
  consumeCleanupPlan(planId: string): CleanupPlan | undefined {
    const plan = this.cleanupPlans.get(planId);
    if (!plan) return undefined;
    this.cleanupPlans.delete(planId);
    return plan;
  }

  // --- Restore Plans ---
  saveRestorePlan(record: StagedRestoreRecord): void {
    this.pruneExpired();
    // Bound in-memory staged restore plans to avoid unbounded memory growth
    if (this.restorePlans.size >= 5) {
      const oldestKey = this.restorePlans.keys().next().value;
      if (oldestKey) this.restorePlans.delete(oldestKey);
    }
    this.restorePlans.set(record.plan.id, record);
  }

  /** Atomically consume a restore plan (single-use). */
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
  }

  invalidateAllPlans(reason: string): void {
    for (const [id, plan] of this.cleanupPlans.entries()) {
      this.cleanupPlans.set(id, invalidateCleanupPlan(plan, reason));
    }
    this.restorePlans.clear();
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
  }
}
