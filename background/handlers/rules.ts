import {
  evaluateStorageRule,
  isRuleDueForEvaluation,
  isRuleSafeForAutoCleanup,
  RULES_ALARM_NAME,
  recordOriginDedupeKey,
  validateStorageRuleInput,
} from "../../core/automation/rules";
import {
  buildCleanupPlan,
  runSafeCleanupPipeline,
} from "../../core/cleanup/engine";
import { primaryDisplayBytes } from "../../core/measurement/normalize";
import { loadSettings } from "../../core/persistence/settings";
import { pageExecuteScopedCleanup } from "../../core/storage/adapters/cleanup";
import { originsEqual } from "../../core/storage/origin";
import type {
  RuleExecutionRecord,
  StorageKind,
  StorageRule,
} from "../../core/storage/types";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { type BackgroundContext, fail, ok } from "../types";

export async function syncRulesAlarm(ctx: BackgroundContext): Promise<void> {
  try {
    const hasAlarms = await ctx.permissions.hasOptionalPermission("alarms");
    if (!hasAlarms || !chrome.alarms) return;
    const rules = await ctx.store.getRules();
    const enabled = rules.filter((r) => r.enabled);
    if (enabled.length === 0) {
      await chrome.alarms.clear(RULES_ALARM_NAME);
      return;
    }
    const minInterval = Math.max(
      5,
      Math.min(...enabled.map((r) => r.checkIntervalMinutes)),
    );
    await chrome.alarms.create(RULES_ALARM_NAME, {
      periodInMinutes: minInterval,
    });
  } catch {
    // Optional alarms permission not granted
  }
}

export async function evaluateAllRules(
  ctx: BackgroundContext,
  force = false,
): Promise<RuleExecutionRecord[]> {
  // Single-flight lock prevents overlapping manual & scheduled alarm evaluations
  if (!ctx.operations.acquireLock("rules:evaluate")) {
    return [];
  }

  try {
    const [rules, records, settings, openTabs, history, hasNotifications] =
      await Promise.all([
        ctx.store.getRules(),
        ctx.store.getAllOrigins(),
        loadSettings(),
        ctx.permissions.listOpenTargets(),
        ctx.store.getHistory(),
        ctx.permissions.hasOptionalPermission("notifications"),
      ]);

    // Build category-specific previous measurement map: `${origin}|${category}` -> bytes
    const previousBytesByScope = new Map<string, number>();
    const grouped = new Map<string, typeof history>();
    for (const h of history) {
      const list = grouped.get(h.origin) ?? [];
      list.push(h);
      grouped.set(h.origin, list);
    }
    for (const [origin, list] of grouped.entries()) {
      if (list.length < 2) continue;
      const prev = list[list.length - 2];
      if (!prev) continue;
      const totalB = prev.estimatedTotalBytes ?? prev.logicalMeasuredBytes;
      if (totalB !== null) {
        previousBytesByScope.set(`${origin}|total`, totalB);
      }
      for (const [k, v] of Object.entries(prev.breakdownBytes)) {
        if (typeof v === "number") {
          previousBytesByScope.set(`${origin}|${k as StorageKind}`, v);
        }
      }
    }

    const logs: RuleExecutionRecord[] = [];
    const now = Date.now();

    for (const rule of rules) {
      if (!isRuleDueForEvaluation(rule, now, force)) continue;
      const ruleRevAtStart = ctx.mutations.getRuleRevision();

      const decisions = evaluateStorageRule(rule, {
        records,
        protectedOrigins: settings.protectedOrigins,
        previousBytesByScope,
        now,
      });

      let dedupeMap = { ...(rule.lastDedupeByOrigin ?? {}) };
      let triggered = false;

      for (const decision of decisions) {
        let finalOutcome = decision.outcome;
        let finalDetails = decision.details;

        if (decision.outcome === "notified") {
          if (!hasNotifications || !chrome.notifications) {
            finalOutcome = "skipped-permission";
            finalDetails =
              "Notification permission is not granted; alert was not delivered.";
          } else {
            try {
              await new Promise<void>((resolve, reject) => {
                chrome.notifications.create(
                  `frildisk-rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  {
                    type: "basic",
                    iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
                    title: `FrilDisk: ${rule.name}`,
                    message: `${decision.origin} — ${decision.details}`,
                  },
                  () => {
                    if (chrome.runtime.lastError) {
                      reject(new Error(chrome.runtime.lastError.message));
                    } else {
                      resolve();
                    }
                  },
                );
              });
              triggered = true;
              if (decision.dedupeKey) {
                dedupeMap = recordOriginDedupeKey(
                  dedupeMap,
                  decision.origin,
                  decision.dedupeKey,
                );
              }
            } catch (err) {
              finalOutcome = "error";
              finalDetails = `Notification delivery failed: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
        } else if (decision.outcome === "plan-prepared") {
          const openTab = openTabs.find(
            (t) => originsEqual(t.origin, decision.origin) && !t.incognito,
          );
          const rec = records.find((r) =>
            originsEqual(r.origin, decision.origin),
          );
          if (!openTab) {
            finalOutcome = "skipped-permission";
            finalDetails =
              "No open authorized tab available to bind a verified cleanup plan.";
          } else {
            try {
              const verified = await ctx.execution.resolveDocumentContext(
                openTab.tabId,
                decision.origin,
              );
              const plan = buildCleanupPlan({
                origin: verified.origin,
                mode: "cache-cleanup",
                requestedTargets: ["cache-storage"],
                context: verified.context,
                partition: verified.partition,
                measurement: rec?.measurement ?? null,
                protectedOrigins: settings.protectedOrigins,
              });
              if (plan.status === "ready") {
                ctx.operations.saveCleanupPlan(plan);
                triggered = true;
                if (decision.dedupeKey) {
                  dedupeMap = recordOriginDedupeKey(
                    dedupeMap,
                    decision.origin,
                    decision.dedupeKey,
                  );
                }
                finalDetails = `Prepared reviewable Cache Cleanup plan (${plan.id}).`;
              } else {
                finalOutcome = "blocked-unsafe";
                finalDetails =
                  plan.invalidationReason ??
                  "Unable to prepare a valid cleanup plan.";
              }
            } catch (err) {
              finalOutcome = "skipped-permission";
              finalDetails = err instanceof Error ? err.message : String(err);
            }
          }
        } else if (
          decision.outcome === "auto-cleaned-cache" &&
          isRuleSafeForAutoCleanup(rule)
        ) {
          // Re-verify rule was not deleted/disabled/modified during evaluation!
          const liveRulesBeforeExec = await ctx.store.getRules();
          const liveRuleBeforeExec = liveRulesBeforeExec.find(
            (r) => r.id === rule.id,
          );
          const freshSettings = await loadSettings();
          if (
            !liveRuleBeforeExec ||
            !liveRuleBeforeExec.enabled ||
            !isRuleSafeForAutoCleanup(liveRuleBeforeExec) ||
            liveRuleBeforeExec.originPattern !== rule.originPattern
          ) {
            finalOutcome = "blocked-unsafe";
            finalDetails =
              "Rule was modified, disabled, or deleted during evaluation; auto-cleanup aborted.";
          } else {
            // Route strictly through the shared Safe Cleanup Engine, shared Mutation Coordinator & verified document boundary!
            const openTab = openTabs.find(
              (t) => originsEqual(t.origin, decision.origin) && !t.incognito,
            );
            const hasPerm = await ctx.permissions.hasOriginPermission(
              decision.origin,
            );
            if (!openTab || !hasPerm) {
              finalOutcome = "skipped-permission";
              finalDetails =
                "Auto cache cleanup requires an open authorized tab with verified document scope.";
            } else {
              try {
                const verified = await ctx.execution.resolveDocumentContext(
                  openTab.tabId,
                  decision.origin,
                );
                const result = await ctx.mutations.withMutationLock(
                  verified.origin,
                  verified.partition,
                  `auto-cleanup:${rule.id}`,
                  async () => {
                    const rec = records.find((r) =>
                      originsEqual(r.origin, decision.origin),
                    );
                    const plan = buildCleanupPlan({
                      origin: verified.origin,
                      mode: "cache-cleanup",
                      requestedTargets: ["cache-storage"],
                      context: verified.context,
                      partition: verified.partition,
                      measurement: rec?.measurement ?? null,
                      protectedOrigins: freshSettings.protectedOrigins,
                    });
                    const beforeBytes = primaryDisplayBytes(
                      rec?.measurement,
                    ).bytes;
                    const execRes = await runSafeCleanupPipeline({
                      plan,
                      protectedOrigins: freshSettings.protectedOrigins,
                      hasPermission: hasPerm,
                      liveUrl: verified.origin,
                      liveDocumentId: verified.context.documentId,
                      liveTabId: verified.context.tabId,
                      userConfirmed: liveRuleBeforeExec.autoCleanupOptIn,
                      riskAcknowledged: false,
                      beforeBytes,
                      executeTargets: async (origin, targets) =>
                        ctx.execution.execute({
                          tabId: verified.context.tabId,
                          expectedOrigin: origin,
                          operationClass: "destructive",
                          pinnedContext: verified.context,
                          pinnedPartition: verified.partition,
                          func: pageExecuteScopedCleanup,
                          args: [origin, targets],
                        }),
                      remeasureAfter: async () => {
                        const rescanned = await ctx.scanner.scanTab({
                          id: verified.context.tabId,
                          url: verified.origin,
                          incognito: false,
                        });
                        return primaryDisplayBytes(rescanned.measurement).bytes;
                      },
                    });

                    await ctx.store.appendCleanupLog({
                      id: `clog-rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                      planId: plan.id,
                      origin: plan.origin,
                      mode: "cache-cleanup",
                      targets: ["cache-storage"],
                      executedAt: execRes.finishedAt,
                      status: execRes.status,
                      beforeBytes: execRes.beforeBytes,
                      afterBytes: execRes.afterBytes,
                      reclaimedBytes: execRes.estimatedUsageDeltaBytes,
                      failedTargets: execRes.targetResults
                        .filter((tr) => tr.status !== "deleted")
                        .map((tr) => tr.kind),
                    });
                    return execRes;
                  },
                );

                if (result.status === "completed") {
                  triggered = true;
                  if (decision.dedupeKey) {
                    dedupeMap = recordOriginDedupeKey(
                      dedupeMap,
                      decision.origin,
                      decision.dedupeKey,
                    );
                  }
                  finalDetails =
                    "Executed opted-in document-scoped Cache Storage cleanup via Safe Cleanup Engine (cookies preserved).";
                } else {
                  finalOutcome =
                    result.status === "blocked" ? "blocked-unsafe" : "error";
                  finalDetails =
                    result.error?.message ??
                    `Cache cleanup finished with status: ${result.status}.`;
                }
              } catch (err) {
                finalOutcome = "error";
                finalDetails = err instanceof Error ? err.message : String(err);
              }
            }
          }
        }

        const logEntry: RuleExecutionRecord = {
          id: `rlog-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          ruleId: rule.id,
          ruleName: rule.name,
          origin: decision.origin,
          evaluatedAt: now,
          outcome: finalOutcome,
          measuredBytes: decision.measuredBytes,
          details: finalDetails,
        };
        await ctx.store.appendRuleLog(logEntry);
        logs.push(logEntry);
      }

      // Never resurrect a deleted rule or overwrite a rule modified concurrently during evaluation
      if (ctx.mutations.getRuleRevision() === ruleRevAtStart) {
        const latestRules = await ctx.store.getRules();
        const latestRule = latestRules.find((r) => r.id === rule.id);
        if (latestRule) {
          await ctx.store.putRule({
            ...latestRule,
            lastEvaluatedAt: now,
            ...(triggered ? { lastTriggeredAt: now } : {}),
            lastDedupeByOrigin: dedupeMap,
          });
        }
      }
    }

    return logs;
  } finally {
    ctx.operations.releaseLock("rules:evaluate");
  }
}

export async function handleRulesMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "LIST_RULES":
      return ok(await ctx.store.getRules());

    case "SAVE_RULE": {
      const validation = validateStorageRuleInput({
        name: request.rule.name,
        originPattern: request.rule.originPattern,
        category: request.rule.category,
        thresholdBytes: request.rule.thresholdBytes,
        growthThresholdBytes: request.rule.growthThresholdBytes,
        action: request.rule.action,
        autoCleanupOptIn: request.rule.autoCleanupOptIn,
        checkIntervalMinutes: request.rule.checkIntervalMinutes,
        maxMeasurementAgeMinutes: request.rule.maxMeasurementAgeMinutes,
      });
      if (!validation.valid || !validation.normalizedOriginPattern) {
        return fail({
          code: "INVALID_ORIGIN",
          message: validation.errors.join(" "),
          recoverable: true,
        });
      }
      const sanitized: StorageRule = {
        ...request.rule,
        originPattern: validation.normalizedOriginPattern,
        excludeProtected: true,
      };
      ctx.mutations.bumpRuleRevision();
      await ctx.store.putRule(sanitized);
      await ctx.syncRulesAlarm();
      return ok(sanitized);
    }

    case "DELETE_RULE":
      ctx.mutations.bumpRuleRevision();
      await ctx.store.deleteRule(request.ruleId);
      await ctx.syncRulesAlarm();
      return ok({ deleted: true });

    case "RUN_RULES_NOW":
      return ok(await ctx.evaluateAllRules(true));

    case "GET_RULE_LOGS":
      return ok(await ctx.store.getRuleLogs());

    default:
      return null;
  }
}
