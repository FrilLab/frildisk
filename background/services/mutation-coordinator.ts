import { canonicalOrigin } from "../../core/storage/origin";
import type {
  StorageError,
  StoragePartitionState,
} from "../../core/storage/types";

export interface LockHandle {
  readonly scopeKey: string;
  readonly holder: string;
  readonly mode: "mutation" | "export";
  release: () => void;
}

interface ScopeLockState {
  mutationHolder: string | null;
  exportHolders: Set<string>;
}

/**
 * Shared Storage Mutation Coordinator (P0-3).
 *
 * Coordinates ALL extension-owned storage mutations (Safe Cleanup, Selective Restore,
 * Inspector writes/deletes, and auto-cache-cleanup rules) and Snapshot Exports under
 * one canonical scope identity: `${canonicalOrigin}|${partition}`.
 *
 * Rules:
 * - Exclusive mutation locks block all concurrent mutations AND snapshot exports on
 *   the same `(origin, partition)` scope.
 * - Export locks allow concurrent exports while blocking conflicting mutations on
 *   the same `(origin, partition)` scope.
 * - Single flat lock table prevents lock-ordering deadlocks.
 * - `withMutationLock` / `withExportLock` guarantee deterministic release on success,
 *   failure, or AbortSignal cancellation.
 * - Note: Extension locks coordinate extension-owned operations only; browser APIs do
 *   not allow extensions to block concurrent writes initiated by the web page itself.
 */
export class StorageMutationCoordinator {
  private readonly scopes = new Map<string, ScopeLockState>();
  private ruleRevision = 0;

  makeScopeKey(origin: string, partition: StoragePartitionState): string {
    const canonical = canonicalOrigin(origin) ?? origin.toLowerCase();
    return `${canonical}|${partition}`;
  }

  /** Increment monotonic rule revision counter whenever a rule is saved or deleted. */
  bumpRuleRevision(): number {
    this.ruleRevision += 1;
    return this.ruleRevision;
  }

  getRuleRevision(): number {
    return this.ruleRevision;
  }

  acquireMutation(
    origin: string,
    partition: StoragePartitionState,
    holder: string,
  ): { ok: true; handle: LockHandle } | { ok: false; error: StorageError } {
    const scopeKey = this.makeScopeKey(origin, partition);
    let state = this.scopes.get(scopeKey);
    if (!state) {
      state = { mutationHolder: null, exportHolders: new Set() };
      this.scopes.set(scopeKey, state);
    }

    if (state.mutationHolder !== null) {
      return {
        ok: false,
        error: {
          code: "EXECUTION_FAILED",
          message: `Storage mutation blocked for ${origin}: "${state.mutationHolder}" is already modifying this scope.`,
          recoverable: true,
          origin,
        },
      };
    }
    if (state.exportHolders.size > 0) {
      const activeExports = Array.from(state.exportHolders).join(", ");
      return {
        ok: false,
        error: {
          code: "EXECUTION_FAILED",
          message: `Storage mutation blocked for ${origin}: active snapshot/export (${activeExports}) is reading this scope.`,
          recoverable: true,
          origin,
        },
      };
    }

    state.mutationHolder = holder;
    let released = false;
    return {
      ok: true,
      handle: {
        scopeKey,
        holder,
        mode: "mutation",
        release: () => {
          if (released) return;
          released = true;
          const cur = this.scopes.get(scopeKey);
          if (cur && cur.mutationHolder === holder) {
            cur.mutationHolder = null;
            if (cur.exportHolders.size === 0) {
              this.scopes.delete(scopeKey);
            }
          }
        },
      },
    };
  }

  acquireExport(
    origin: string,
    partition: StoragePartitionState,
    holder: string,
  ): { ok: true; handle: LockHandle } | { ok: false; error: StorageError } {
    const scopeKey = this.makeScopeKey(origin, partition);
    let state = this.scopes.get(scopeKey);
    if (!state) {
      state = { mutationHolder: null, exportHolders: new Set() };
      this.scopes.set(scopeKey, state);
    }

    if (state.mutationHolder !== null) {
      return {
        ok: false,
        error: {
          code: "EXECUTION_FAILED",
          message: `Snapshot/export blocked for ${origin}: "${state.mutationHolder}" is currently mutating this scope.`,
          recoverable: true,
          origin,
        },
      };
    }

    const token = `${holder}#${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    state.exportHolders.add(token);
    let released = false;
    return {
      ok: true,
      handle: {
        scopeKey,
        holder: token,
        mode: "export",
        release: () => {
          if (released) return;
          released = true;
          const cur = this.scopes.get(scopeKey);
          if (cur) {
            cur.exportHolders.delete(token);
            if (cur.mutationHolder === null && cur.exportHolders.size === 0) {
              this.scopes.delete(scopeKey);
            }
          }
        },
      },
    };
  }

  async withMutationLock<T>(
    origin: string,
    partition: StoragePartitionState,
    holder: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const acquired = this.acquireMutation(origin, partition, holder);
    if (!acquired.ok) {
      throw acquired.error;
    }
    try {
      return await fn();
    } finally {
      acquired.handle.release();
    }
  }

  async withExportLock<T>(
    origin: string,
    partition: StoragePartitionState,
    holder: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const acquired = this.acquireExport(origin, partition, holder);
    if (!acquired.ok) {
      throw acquired.error;
    }
    try {
      return await fn();
    } finally {
      acquired.handle.release();
    }
  }

  isLocked(origin: string, partition: StoragePartitionState): boolean {
    const state = this.scopes.get(this.makeScopeKey(origin, partition));
    return Boolean(
      state && (state.mutationHolder !== null || state.exportHolders.size > 0),
    );
  }
}
