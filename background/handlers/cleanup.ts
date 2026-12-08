import {
  buildCleanupPlan,
  runSafeCleanupPipeline,
} from "../../core/cleanup/engine";
import { primaryDisplayBytes } from "../../core/measurement/normalize";
import { loadSettings } from "../../core/persistence/settings";
import { pageExecuteScopedCleanup } from "../../core/storage/adapters/cleanup";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { type BackgroundContext, fail, ok } from "../types";

export async function handleCleanupMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "CREATE_CLEANUP_PLAN": {
      const verified = await ctx.execution.resolveDocumentContext(
        request.tabId,
        request.origin,
      );
      const [settings, existing] = await Promise.all([
        loadSettings(),
        ctx.store.getOrigin(verified.origin),
      ]);

      const plan = buildCleanupPlan({
        origin: verified.origin,
        mode: request.mode,
        requestedTargets: request.targets,
        context: verified.context,
        partition: verified.partition,
        measurement: existing?.measurement ?? null,
        protectedOrigins: settings.protectedOrigins,
      });
      ctx.operations.saveCleanupPlan(plan);
      return ok(plan);
    }

    case "EXECUTE_CLEANUP_PLAN": {
      // Single-use atomic consumption prevents duplicate execution from double-clicks / retries
      const plan = ctx.operations.consumeCleanupPlan(request.planId);
      if (!plan) {
        return fail({
          code: "NOT_FOUND",
          message:
            "Cleanup plan not found, already executed, or expired. Create a new plan.",
          recoverable: true,
        });
      }

      const lockKey = `cleanup:${plan.origin}`;
      if (!ctx.operations.acquireLock(lockKey)) {
        return fail({
          code: "EXECUTION_FAILED",
          message: `Another cleanup operation is already running for ${plan.origin}.`,
          recoverable: true,
          origin: plan.origin,
        });
      }

      try {
        const [settings, existing] = await Promise.all([
          loadSettings(),
          ctx.store.getOrigin(plan.origin),
        ]);
        const tab = await chrome.tabs.get(plan.context.tabId).catch(() => null);

        let liveDocumentId: string | undefined;
        let hasPerm = false;
        if (tab?.id !== undefined && tab.url) {
          try {
            const live = await ctx.execution.resolveDocumentContext(
              tab.id,
              plan.origin,
            );
            liveDocumentId = live.context.documentId;
            hasPerm = true;
          } catch {
            hasPerm = false;
          }
        }

        const beforeBytes = primaryDisplayBytes(existing?.measurement).bytes;
        const result = await runSafeCleanupPipeline({
          plan,
          protectedOrigins: settings.protectedOrigins,
          hasPermission: hasPerm,
          liveUrl: tab?.url,
          ...(liveDocumentId !== undefined ? { liveDocumentId } : {}),
          ...(tab?.id !== undefined ? { liveTabId: tab.id } : {}),
          userConfirmed: request.userConfirmed,
          riskAcknowledged: request.riskAcknowledged,
          beforeBytes,
          executeTargets: async (origin, targets) =>
            ctx.execution.execute({
              tabId: plan.context.tabId,
              expectedOrigin: origin,
              operationClass: "destructive",
              pinnedContext: plan.context,
              pinnedPartition: plan.partition,
              func: pageExecuteScopedCleanup,
              args: [origin, targets],
            }),
          remeasureAfter: async () => {
            if (!tab?.id || !tab.url) return null;
            const rescanned = await ctx.scanner.scanTab({
              id: tab.id,
              url: tab.url,
              incognito: Boolean(tab.incognito),
            });
            return primaryDisplayBytes(rescanned.measurement).bytes;
          },
        });

        if (!plan.context.incognito) {
          await ctx.store.appendCleanupLog({
            id: `clog-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            planId: plan.id,
            origin: plan.origin,
            mode: plan.mode,
            targets: plan.targets,
            executedAt: result.finishedAt,
            status: result.status,
            beforeBytes: result.beforeBytes,
            afterBytes: result.afterBytes,
            reclaimedBytes: result.estimatedUsageDeltaBytes,
            failedTargets: result.targetResults
              .filter(
                (r) =>
                  r.status === "failed" ||
                  r.status === "partial" ||
                  r.status === "pending",
              )
              .map((r) => r.kind),
          });
        }

        return ok(result);
      } finally {
        ctx.operations.releaseLock(lockKey);
      }
    }

    default:
      return null;
  }
}
