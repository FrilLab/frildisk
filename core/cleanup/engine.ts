import {
  filterVerifiedCleanableTargets,
  validateCleanupSafety,
} from "../security/guard";
import { canonicalOrigin, originsEqual } from "../storage/origin";
import type {
  CleanableStorageKind,
  CleanupMode,
  CleanupPlan,
  CleanupResult,
  CleanupTargetResult,
  ExecutionContextRef,
  StorageMeasurement,
  StoragePartitionState,
} from "../storage/types";

export const CLEANUP_PLAN_TTL_MS = 5 * 60_000;

export const SITE_RESET_TARGETS: readonly CleanableStorageKind[] = [
  "cache-storage",
  "indexeddb",
  "opfs",
  "local-storage",
  "session-storage",
];

/**
 * Create a scoped, expiring, single-use CleanupPlan bound to a verified document context.
 * Enforces explicit disclosures (cookies preserved, login NOT guaranteed,
 * offline/unsaved data loss warnings, protected origin flag).
 */
export function buildCleanupPlan(params: {
  origin: string;
  mode: CleanupMode;
  requestedTargets: readonly CleanableStorageKind[];
  context: ExecutionContextRef;
  partition: StoragePartitionState;
  measurement: StorageMeasurement | null;
  protectedOrigins: readonly string[];
  now?: number;
}): CleanupPlan {
  const now = params.now ?? Date.now();
  const canonical = canonicalOrigin(params.origin) ?? params.origin;
  const targets =
    params.mode === "cache-cleanup"
      ? (["cache-storage"] as CleanableStorageKind[])
      : params.mode === "site-reset"
        ? [...SITE_RESET_TARGETS]
        : filterVerifiedCleanableTargets(params.requestedTargets);

  const isProtected = params.protectedOrigins.some((p) =>
    originsEqual(p, canonical),
  );

  let recoverableSum = 0;
  let hasAnyMeasuredTarget = false;
  const unknownSizeTargets: CleanableStorageKind[] = [];

  for (const kind of targets) {
    const entry = params.measurement?.breakdown.find((b) => b.kind === kind);
    if (entry && entry.bytes !== null) {
      recoverableSum += entry.bytes;
      hasAnyMeasuredTarget = true;
    } else {
      unknownSizeTargets.push(kind);
    }
  }

  const includesOfflineData = targets.some(
    (t) => t === "opfs" || t === "indexeddb" || t === "cache-storage",
  );
  const includesSessionOrLocal = targets.some(
    (t) =>
      t === "local-storage" || t === "session-storage" || t === "indexeddb",
  );
  const requiresRiskAck =
    params.mode === "site-reset" ||
    targets.includes("opfs") ||
    targets.includes("indexeddb");

  let status: CleanupPlan["status"] = "ready";
  let invalidationReason: string | undefined;

  if (isProtected) {
    status = "invalidated";
    invalidationReason =
      "Origin is protected. Remove protection in Settings before creating a cleanup plan.";
  } else if (params.partition !== "first-party") {
    status = "invalidated";
    invalidationReason =
      "Storage partition identity is not verified first-party. Destructive operations fail closed.";
  } else if (!params.context.documentId) {
    status = "invalidated";
    invalidationReason =
      "Target document identity could not be verified. Refresh the tab and plan again.";
  } else if (targets.length === 0) {
    status = "invalidated";
    invalidationReason = "No verifiable storage targets selected.";
  }

  return {
    id: `plan-${now}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: now,
    expiresAt: now + CLEANUP_PLAN_TTL_MS,
    origin: canonical,
    mode: params.mode,
    targets,
    context: params.context,
    partition: params.partition,
    protectedOrigin: isProtected,
    estimatedRecoverableBytes: hasAnyMeasuredTarget ? recoverableSum : null,
    unknownSizeTargets,
    disclosures: {
      cookiesPreserved: true,
      loginNotGuaranteed: true,
      potentialOfflineDataLoss: includesOfflineData,
      potentialUnsavedWorkLoss:
        includesSessionOrLocal || targets.includes("opfs"),
      potentialLogout: includesSessionOrLocal,
      requiresRiskAcknowledgement: requiresRiskAck,
    },
    status,
    ...(invalidationReason ? { invalidationReason } : {}),
  };
}

/** Mark an existing plan invalidated when navigation, permissions, or protection changes. */
export function invalidateCleanupPlan(
  plan: CleanupPlan,
  reason: string,
): CleanupPlan {
  return {
    ...plan,
    status: "invalidated",
    invalidationReason: reason,
  };
}

/**
 * Execute a CleanupPlan through the full Revalidate -> Execute -> Verify -> Report pipeline.
 * Always fails closed if safety validation fails, differentiates estimated usage delta
 * from logical removed bytes and unknown physical disk recovery, and never reports
 * pending/blocked deletions as completed.
 */
export async function runSafeCleanupPipeline(params: {
  plan: CleanupPlan;
  protectedOrigins: readonly string[];
  hasPermission: boolean;
  liveUrl: string | undefined;
  liveDocumentId?: string;
  liveTabId?: number;
  userConfirmed: boolean;
  riskAcknowledged: boolean;
  beforeBytes: number | null;
  executeTargets: (
    origin: string,
    targets: CleanableStorageKind[],
  ) => Promise<CleanupTargetResult[]>;
  remeasureAfter: () => Promise<number | null>;
}): Promise<CleanupResult> {
  const startedAt = Date.now();
  const safety = validateCleanupSafety({
    plan: params.plan,
    protectedOrigins: params.protectedOrigins,
    hasPermission: params.hasPermission,
    liveUrl: params.liveUrl,
    ...(params.liveDocumentId !== undefined
      ? { liveDocumentId: params.liveDocumentId }
      : {}),
    ...(params.liveTabId !== undefined ? { liveTabId: params.liveTabId } : {}),
    userConfirmed: params.userConfirmed,
    riskAcknowledged: params.riskAcknowledged,
  });

  if (!safety.ok) {
    return {
      planId: params.plan.id,
      origin: params.plan.origin,
      mode: params.plan.mode,
      startedAt,
      finishedAt: Date.now(),
      status: "blocked",
      targetResults: params.plan.targets.map((kind) => ({
        kind,
        status: "skipped",
        itemsRemoved: null,
        logicalRemovedBytes: null,
        error: safety.error,
      })),
      beforeBytes: params.beforeBytes,
      afterBytes: params.beforeBytes,
      estimatedUsageDeltaBytes: null,
      reclaimedBytes: null,
      logicalRemovedBytes: null,
      physicalDiskRecovery: "unknown",
      cookiesPreserved: true,
      error: safety.error,
    };
  }

  try {
    const targetResults = await params.executeTargets(params.plan.origin, [
      ...params.plan.targets,
    ]);
    const afterBytes = await params.remeasureAfter().catch(() => null);
    const estimatedUsageDeltaBytes =
      params.beforeBytes !== null && afterBytes !== null
        ? Math.max(0, params.beforeBytes - afterBytes)
        : null;

    let logicalSum = 0;
    let anyLogicalKnown = false;
    for (const tr of targetResults) {
      if (
        tr.logicalRemovedBytes !== undefined &&
        tr.logicalRemovedBytes !== null
      ) {
        logicalSum += tr.logicalRemovedBytes;
        anyLogicalKnown = true;
      }
    }

    const failedCount = targetResults.filter(
      (r) => r.status === "failed" || r.status === "unsupported",
    ).length;
    const partialOrPendingCount = targetResults.filter(
      (r) => r.status === "partial" || r.status === "pending",
    ).length;

    const status: CleanupResult["status"] =
      failedCount === targetResults.length
        ? "failed"
        : failedCount > 0 || partialOrPendingCount > 0
          ? "partial"
          : "completed";

    return {
      planId: params.plan.id,
      origin: params.plan.origin,
      mode: params.plan.mode,
      startedAt,
      finishedAt: Date.now(),
      status,
      targetResults,
      beforeBytes: params.beforeBytes,
      afterBytes,
      estimatedUsageDeltaBytes,
      reclaimedBytes: estimatedUsageDeltaBytes,
      logicalRemovedBytes: anyLogicalKnown ? logicalSum : null,
      physicalDiskRecovery: "unknown",
      cookiesPreserved: true,
    };
  } catch (err) {
    return {
      planId: params.plan.id,
      origin: params.plan.origin,
      mode: params.plan.mode,
      startedAt,
      finishedAt: Date.now(),
      status: "failed",
      targetResults: [],
      beforeBytes: params.beforeBytes,
      afterBytes: null,
      estimatedUsageDeltaBytes: null,
      reclaimedBytes: null,
      logicalRemovedBytes: null,
      physicalDiskRecovery: "unknown",
      cookiesPreserved: true,
      error: {
        code: "EXECUTION_FAILED",
        message: err instanceof Error ? err.message : String(err),
        recoverable: true,
        origin: params.plan.origin,
      },
    };
  }
}
