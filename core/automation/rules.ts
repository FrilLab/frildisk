import { isMeasurementStale } from "../measurement/normalize";
import { canonicalOrigin, originsEqual } from "../storage/origin";
import type {
  OriginScanRecord,
  RuleExecutionRecord,
  StorageError,
  StorageKind,
  StorageMeasurement,
  StorageRule,
} from "../storage/types";

export const RULES_ALARM_NAME = "frildisk-rules-check";
export const MAX_DEDUPE_ORIGINS_PER_RULE = 200;

export interface RuleValidationResult {
  valid: boolean;
  errors: string[];
  normalizedOriginPattern?: string;
}

/**
 * Runtime schema and safety validation for StorageRule creation/saving.
 *
 * Critical P0 guarantees:
 * - Invalid origin strings are REJECTED (NEVER coerced to wildcard "*").
 * - Wildcard "*" is ONLY allowed when explicitly specified AND NEVER allowed
 *   for `auto-cache-cleanup` (which requires an explicitly authorized exact origin).
 * - Automatic cleanup is strictly limited to `cache-storage` with explicit opt-in.
 */
export function validateStorageRuleInput(params: {
  name: string;
  originPattern: string;
  category: StorageKind | "total";
  thresholdBytes: number | null;
  growthThresholdBytes?: number | null;
  action: StorageRule["action"];
  autoCleanupOptIn: boolean;
  checkIntervalMinutes?: number;
  maxMeasurementAgeMinutes?: number;
}): RuleValidationResult {
  const errors: string[] = [];
  const trimmedOrigin = params.originPattern.trim();

  let normalizedOriginPattern: string | undefined;
  if (trimmedOrigin === "*") {
    normalizedOriginPattern = "*";
  } else {
    const parsed = canonicalOrigin(trimmedOrigin);
    if (!parsed) {
      errors.push(
        `Invalid origin "${params.originPattern}". Enter an exact HTTP(S) origin (e.g. https://example.com) or explicit "*".`,
      );
    } else {
      normalizedOriginPattern = parsed;
    }
  }

  if (
    params.thresholdBytes === null &&
    (params.growthThresholdBytes === undefined ||
      params.growthThresholdBytes === null)
  ) {
    errors.push("Rule must specify at least one usage or growth threshold.");
  }

  if (
    params.thresholdBytes !== null &&
    (!Number.isFinite(params.thresholdBytes) || params.thresholdBytes <= 0)
  ) {
    errors.push("thresholdBytes must be a finite positive number.");
  }

  if (
    params.growthThresholdBytes !== undefined &&
    params.growthThresholdBytes !== null &&
    (!Number.isFinite(params.growthThresholdBytes) ||
      params.growthThresholdBytes <= 0)
  ) {
    errors.push("growthThresholdBytes must be a finite positive number.");
  }

  if (
    params.checkIntervalMinutes !== undefined &&
    (!Number.isFinite(params.checkIntervalMinutes) ||
      params.checkIntervalMinutes < 5 ||
      params.checkIntervalMinutes > 1440)
  ) {
    errors.push("checkIntervalMinutes must be between 5 and 1440.");
  }

  if (
    params.maxMeasurementAgeMinutes !== undefined &&
    (!Number.isFinite(params.maxMeasurementAgeMinutes) ||
      params.maxMeasurementAgeMinutes < 1 ||
      params.maxMeasurementAgeMinutes > 1440)
  ) {
    errors.push("maxMeasurementAgeMinutes must be between 1 and 1440.");
  }

  if (params.action === "auto-cache-cleanup") {
    if (params.category !== "cache-storage") {
      errors.push(
        "Automatic cleanup is strictly restricted to Cache Storage — never OPFS, IndexedDB, Local Storage, or Session Storage.",
      );
    }
    if (!params.autoCleanupOptIn) {
      errors.push(
        "Automatic Cache Storage cleanup requires explicit user opt-in.",
      );
    }
    if (normalizedOriginPattern === "*") {
      errors.push(
        "Automatic Cache Storage cleanup requires an exact authorized origin; wildcard '*' is forbidden.",
      );
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    errors: [],
    ...(normalizedOriginPattern ? { normalizedOriginPattern } : {}),
  };
}

/**
 * Create a validated StorageRule. Throws a structured StorageError if originPattern
 * or rule parameters are invalid (never silently turns bad origins into "*").
 */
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
  const requestedAction = params.action ?? "notify";
  const safeAction: StorageRule["action"] =
    requestedAction === "auto-cache-cleanup" &&
    params.category === "cache-storage" &&
    params.autoCleanupOptIn === true &&
    params.originPattern.trim() !== "*"
      ? "auto-cache-cleanup"
      : requestedAction === "prepare-plan"
        ? "prepare-plan"
        : "notify";

  const validation = validateStorageRuleInput({
    name: params.name,
    originPattern: params.originPattern,
    category: params.category,
    thresholdBytes: params.thresholdBytes,
    ...(params.growthThresholdBytes !== undefined
      ? { growthThresholdBytes: params.growthThresholdBytes }
      : {}),
    action: safeAction,
    autoCleanupOptIn:
      safeAction === "auto-cache-cleanup" && Boolean(params.autoCleanupOptIn),
    ...(params.checkIntervalMinutes !== undefined
      ? { checkIntervalMinutes: params.checkIntervalMinutes }
      : {}),
    ...(params.maxMeasurementAgeMinutes !== undefined
      ? { maxMeasurementAgeMinutes: params.maxMeasurementAgeMinutes }
      : {}),
  });

  if (!validation.valid || !validation.normalizedOriginPattern) {
    throw {
      code: "INVALID_ORIGIN",
      message: validation.errors.join(" "),
      recoverable: true,
    } satisfies StorageError;
  }

  return {
    id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: params.name.trim() || "Storage Threshold Rule",
    enabled: true,
    originPattern: validation.normalizedOriginPattern,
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
    lastDedupeByOrigin: {},
  };
}

/** Validate that a rule permits automatic Cache Storage cleanup strictly on an exact origin. */
export function isRuleSafeForAutoCleanup(rule: StorageRule): boolean {
  return (
    rule.action === "auto-cache-cleanup" &&
    rule.autoCleanupOptIn === true &&
    rule.category === "cache-storage" &&
    rule.excludeProtected === true &&
    rule.originPattern !== "*" &&
    canonicalOrigin(rule.originPattern) !== null
  );
}

/** Check whether a rule is due for scheduled evaluation based on its checkIntervalMinutes. */
export function isRuleDueForEvaluation(
  rule: StorageRule,
  now = Date.now(),
  force = false,
): boolean {
  if (!rule.enabled) return false;
  if (force || rule.lastEvaluatedAt === null) return true;
  return now - rule.lastEvaluatedAt >= rule.checkIntervalMinutes * 60_000;
}

/** Merge a deduplication key into the bounded per-origin map. */
export function recordOriginDedupeKey(
  existing: Readonly<Record<string, string>> | undefined,
  origin: string,
  dedupeKey: string,
): Record<string, string> {
  const next: Record<string, string> = { ...(existing ?? {}) };
  next[origin] = dedupeKey;
  const keys = Object.keys(next);
  if (keys.length > MAX_DEDUPE_ORIGINS_PER_RULE) {
    for (const oldKey of keys.slice(
      0,
      keys.length - MAX_DEDUPE_ORIGINS_PER_RULE,
    )) {
      delete next[oldKey];
    }
  }
  return next;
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
  /** Previous observed bytes keyed by `${origin}|${category}` (falls back to `${origin}` for total). */
  previousBytesByScope?: ReadonlyMap<string, number>;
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
 * - Rejects malformed origin patterns rather than matching wildly.
 * - Always excludes protected origins.
 * - Skips stale or unavailable measurements (never coerces unknown to zero).
 * - Deduplicates independently per (rule, origin, measurementTimestamp).
 * - Uses category-specific previous measurements for growth thresholds.
 * - Blocks unsafe auto-cleanup scopes (OPFS, IndexedDB, Web Storage, wildcard).
 */
export function evaluateStorageRule(
  rule: StorageRule,
  ctx: RuleEvaluationContext,
): RuleEvaluationDecision[] {
  if (!rule.enabled) return [];
  if (
    rule.originPattern !== "*" &&
    canonicalOrigin(rule.originPattern) === null
  ) {
    return [
      {
        rule,
        origin: rule.originPattern,
        outcome: "blocked-unsafe",
        measuredBytes: null,
        details: "Rule has an invalid originPattern and was blocked.",
      },
    ];
  }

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

    const scopeKey = `${record.origin}|${rule.category}`;
    const prevBytes =
      ctx.previousBytesByScope?.get(scopeKey) ??
      (rule.category === "total"
        ? ctx.previousBytesByScope?.get(record.origin)
        : undefined);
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

    const dedupeKey = `${rule.id}:${record.origin}:${rule.category}:${measurement.observedAt}`;
    const prevOriginDedupe =
      rule.lastDedupeByOrigin?.[record.origin] ?? rule.lastDedupeKey;
    if (prevOriginDedupe === dedupeKey) {
      decisions.push({
        rule,
        origin: record.origin,
        outcome: "skipped-deduplicated",
        measuredBytes,
        dedupeKey,
        details:
          "Alert already triggered for this origin and measurement snapshot.",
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
            "Automatic cleanup is restricted strictly to explicitly opted-in Cache Storage on an exact authorized origin.",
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
        : `Category growth (${growthBytes} B) exceeded rule threshold (${rule.growthThresholdBytes} B).`,
    });
  }

  return decisions;
}
