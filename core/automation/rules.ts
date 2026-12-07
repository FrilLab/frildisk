import { isMeasurementStale } from "../measurement/normalize";
import { canonicalOrigin, originsEqual } from "../storage/origin";
import type {
  OriginScanRecord,
  RuleExecutionRecord,
  StorageKind,
  StorageMeasurement,
  StorageRule,
} from "../storage/types";

export const RULES_ALARM_NAME = "frildisk-rules-check";

export function createDefaultRule(params: {
  name: string;
  originPattern: string;
  category: StorageKind | "total";
  thresholdBytes: number | null;
  growthThresholdBytes?: number | null;
  action?: StorageRule["action"];
  autoCleanupOptIn?: boolean;
  checkIntervalMinutes?: number;
  maxMeasurementAgeMinutes?: number;
}): StorageRule {
  // Enforce hard policy: auto-cache-cleanup is strictly limited to cache-storage
  // and requires explicit autoCleanupOptIn=true.
  const safeAction: StorageRule["action"] =
    params.action === "auto-cache-cleanup" &&
    params.category === "cache-storage" &&
    params.autoCleanupOptIn === true
      ? "auto-cache-cleanup"
      : params.action === "prepare-plan"
        ? "prepare-plan"
        : "notify";

  const canonicalPattern =
    params.originPattern === "*"
      ? "*"
      : (canonicalOrigin(params.originPattern) ?? "*");

  return {
    id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: params.name.trim() || "Storage Threshold Rule",
    enabled: true,
    originPattern: canonicalPattern,
    category: params.category,
    thresholdBytes: params.thresholdBytes,
    growthThresholdBytes: params.growthThresholdBytes ?? null,
    maxMeasurementAgeMinutes: Math.max(
      1,
      Math.min(1440, params.maxMeasurementAgeMinutes ?? 60),
    ),
    checkIntervalMinutes: Math.max(
      5,
      Math.min(1440, params.checkIntervalMinutes ?? 30),
    ),
    action: safeAction,
    autoCleanupOptIn:
      safeAction === "auto-cache-cleanup" && Boolean(params.autoCleanupOptIn),
    excludeProtected: true,
    createdAt: Date.now(),
    lastEvaluatedAt: null,
    lastTriggeredAt: null,
  };
}

/** Validate that a rule never permits automatic deletion of user data stores. */
export function isRuleSafeForAutoCleanup(rule: StorageRule): boolean {
  return (
    rule.action === "auto-cache-cleanup" &&
    rule.autoCleanupOptIn === true &&
    rule.category === "cache-storage" &&
    rule.excludeProtected === true
  );
}

function getCategoryBytes(
  measurement: StorageMeasurement,
  category: StorageKind | "total",
): number | null {
  if (category === "total") {
    return measurement.estimatedTotalBytes ?? measurement.logicalMeasuredBytes;
  }
  const entry = measurement.breakdown.find((b) => b.kind === category);
  return entry?.bytes ?? null;
}

export interface RuleEvaluationContext {
  records: readonly OriginScanRecord[];
  protectedOrigins: readonly string[];
  previousBytesByOrigin?: ReadonlyMap<string, number>;
  now?: number;
}

export interface RuleEvaluationDecision {
  rule: StorageRule;
  origin: string;
  outcome: RuleExecutionRecord["outcome"];
  measuredBytes: number | null;
  dedupeKey?: string;
  details: string;
}

/**
 * Pure deterministic rule evaluator.
 * - Always excludes protected origins.
 * - Skips stale or unavailable measurements (never coerces unknown to zero).
 * - Deduplicates repeated alerts for the same rule/origin/observation timestamp.
 * - Blocks unsafe auto-cleanup scopes (OPFS, IndexedDB, Local/Session Storage, SQLite).
 */
export function evaluateStorageRule(
  rule: StorageRule,
  ctx: RuleEvaluationContext,
): RuleEvaluationDecision[] {
  if (!rule.enabled) return [];
  const now = ctx.now ?? Date.now();
  const decisions: RuleEvaluationDecision[] = [];

  for (const record of ctx.records) {
    if (
      rule.originPattern !== "*" &&
      !originsEqual(rule.originPattern, record.origin)
    ) {
      continue;
    }

    const isProtected =
      record.protected ||
      ctx.protectedOrigins.some((p) => originsEqual(p, record.origin));
    if (isProtected) {
      decisions.push({
        rule,
        origin: record.origin,
        outcome: "skipped-protected",
        measuredBytes: null,
        details: "Origin is protected and excluded from rule execution.",
      });
      continue;
    }

    const measurement = record.measurement;
    if (
      !measurement ||
      isMeasurementStale(measurement, rule.maxMeasurementAgeMinutes, now)
    ) {
      decisions.push({
        rule,
        origin: record.origin,
        outcome: "skipped-stale",
        measuredBytes: null,
        details:
          "Measurement is missing or older than the rule freshness limit.",
      });
      continue;
    }

    const measuredBytes = getCategoryBytes(measurement, rule.category);
    if (measuredBytes === null) {
      decisions.push({
        rule,
        origin: record.origin,
        outcome: "no-match",
        measuredBytes: null,
        details:
          "Target storage category size is unknown (never treated as zero).",
      });
      continue;
    }

    const prevBytes = ctx.previousBytesByOrigin?.get(record.origin);
    const growthBytes =
      prevBytes !== undefined ? measuredBytes - prevBytes : null;

    const thresholdExceeded =
      rule.thresholdBytes !== null && measuredBytes >= rule.thresholdBytes;
    const growthExceeded =
      rule.growthThresholdBytes !== null &&
      growthBytes !== null &&
      growthBytes >= rule.growthThresholdBytes;

    if (!thresholdExceeded && !growthExceeded) {
      continue;
    }

    const dedupeKey = `${rule.id}:${record.origin}:${measurement.observedAt}`;
    if (rule.lastDedupeKey === dedupeKey) {
      decisions.push({
        rule,
        origin: record.origin,
        outcome: "skipped-deduplicated",
        measuredBytes,
        dedupeKey,
        details: "Alert already triggered for this measurement snapshot.",
      });
      continue;
    }

    if (rule.action === "auto-cache-cleanup") {
      if (!isRuleSafeForAutoCleanup(rule)) {
        decisions.push({
          rule,
          origin: record.origin,
          outcome: "blocked-unsafe",
          measuredBytes,
          dedupeKey,
          details:
            "Automatic cleanup is restricted strictly to explicitly opted-in Cache Storage scopes.",
        });
        continue;
      }
      decisions.push({
        rule,
        origin: record.origin,
        outcome: "auto-cleaned-cache",
        measuredBytes,
        dedupeKey,
        details: `Threshold reached (${measuredBytes} B). Eligible for verified document-scoped Cache Storage cleanup.`,
      });
      continue;
    }

    decisions.push({
      rule,
      origin: record.origin,
      outcome: rule.action === "prepare-plan" ? "plan-prepared" : "notified",
      measuredBytes,
      dedupeKey,
      details: thresholdExceeded
        ? `Usage (${measuredBytes} B) exceeded rule threshold (${rule.thresholdBytes} B).`
        : `Growth (${growthBytes} B) exceeded rule threshold (${rule.growthThresholdBytes} B).`,
    });
  }

  return decisions;
}
