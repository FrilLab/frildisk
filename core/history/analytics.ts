import { extractBreakdownMap } from "../measurement/normalize";
import type {
  ActivitySample,
  HistoryEntry,
  StorageKind,
  StorageMeasurement,
} from "../storage/types";

export interface TrendBucket {
  label: string;
  timestamp: number;
  totalEstimatedBytes: number;
  sampleCount: number;
}

export interface OriginGrowthSummary {
  origin: string;
  siteGroup: string;
  earliestBytes: number;
  latestBytes: number;
  deltaBytes: number;
  sampleCount: number;
}

/** Aggregate history entries into daily or weekly buckets (using latest sample per origin per bucket). */
export function computeStorageTrends(
  entries: readonly HistoryEntry[],
  granularity: "daily" | "weekly",
): TrendBucket[] {
  const bucketMs = granularity === "daily" ? 86_400_000 : 7 * 86_400_000;
  const buckets = new Map<number, Map<string, number>>();

  for (const entry of entries) {
    const bytes = entry.estimatedTotalBytes ?? entry.logicalMeasuredBytes;
    if (bytes === null) continue;
    const bucketKey = Math.floor(entry.observedAt / bucketMs) * bucketMs;
    const originMap = buckets.get(bucketKey) ?? new Map<string, number>();
    // Latest sample per origin wins inside a bucket (entries assumed sorted ascending)
    originMap.set(entry.origin, bytes);
    buckets.set(bucketKey, originMap);
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a - b)
    .map(([ts, originMap]) => {
      let total = 0;
      for (const b of originMap.values()) total += b;
      const d = new Date(ts);
      const label = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      return {
        label,
        timestamp: ts,
        totalEstimatedBytes: total,
        sampleCount: originMap.size,
      };
    });
}

/** Rank fastest growing origins over a time window (only origins with >=2 measurable points). */
export function computeFastestGrowingOrigins(
  entries: readonly HistoryEntry[],
  windowDays = 7,
  now = Date.now(),
): OriginGrowthSummary[] {
  const cutoff = now - windowDays * 86_400_000;
  const byOrigin = new Map<string, HistoryEntry[]>();

  for (const e of entries) {
    if (e.observedAt < cutoff) continue;
    const bytes = e.estimatedTotalBytes ?? e.logicalMeasuredBytes;
    if (bytes === null) continue;
    const list = byOrigin.get(e.origin) ?? [];
    list.push(e);
    byOrigin.set(e.origin, list);
  }

  const summaries: OriginGrowthSummary[] = [];
  for (const [origin, list] of byOrigin.entries()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.observedAt - b.observedAt);
    const first = list[0]!;
    const last = list[list.length - 1]!;
    const earliestBytes =
      first.estimatedTotalBytes ?? first.logicalMeasuredBytes ?? 0;
    const latestBytes =
      last.estimatedTotalBytes ?? last.logicalMeasuredBytes ?? 0;
    summaries.push({
      origin,
      siteGroup: last.siteGroup,
      earliestBytes,
      latestBytes,
      deltaBytes: latestBytes - earliestBytes,
      sampleCount: list.length,
    });
  }

  return summaries.sort((a, b) => b.deltaBytes - a.deltaBytes);
}

/**
 * Create a sampled storage activity delta between two measurements of the same origin.
 * Explicitly documents polling-based estimation semantics (never claims exact write tracing).
 */
export function createActivitySample(
  previous: StorageMeasurement | null,
  current: StorageMeasurement,
): ActivitySample {
  const prevTotal = previous
    ? (previous.estimatedTotalBytes ?? previous.logicalMeasuredBytes)
    : null;
  const currTotal = current.estimatedTotalBytes ?? current.logicalMeasuredBytes;
  const deltaBytes =
    prevTotal !== null && currTotal !== null ? currTotal - prevTotal : null;

  const prevMap = previous ? extractBreakdownMap(previous) : {};
  const currMap = extractBreakdownMap(current);
  const categoryDeltas: Partial<Record<StorageKind, number | null>> = {};

  for (const kind of Object.keys(currMap) as StorageKind[]) {
    const c = currMap[kind] ?? null;
    const p = prevMap[kind] ?? null;
    if (c !== null && p !== null) {
      categoryDeltas[kind] = c - p;
    } else {
      categoryDeltas[kind] = null;
    }
  }

  return {
    id: `act-${current.observedAt}-${Math.random().toString(36).slice(2, 7)}`,
    origin: current.origin,
    observedAt: current.observedAt,
    previousObservedAt: previous?.observedAt ?? null,
    estimatedTotalBytes: currTotal,
    deltaBytes,
    categoryDeltas,
    samplingMethod: "periodic-estimate",
    uncertaintyNote:
      "Derived from sampled storage estimates; reflects net observed change between scans rather than exact read/write events.",
  };
}
