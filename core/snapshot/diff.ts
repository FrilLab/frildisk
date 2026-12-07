import { originsEqual } from "../storage/origin";
import type {
  CleanableStorageKind,
  SnapshotDiff,
  SnapshotDiffItem,
  SnapshotManifest,
  SnapshotManifestEntry,
} from "../storage/types";

/**
 * Compare two snapshots of compatible origin and storage scope.
 * Never infers changes from incompatible origins or non-overlapping scopes.
 * Handles unknown byte sizes (`null`) honestly without coercing to zero.
 */
export function diffSnapshots(
  before: SnapshotManifest,
  after: SnapshotManifest,
): SnapshotDiff {
  if (!originsEqual(before.origin, after.origin)) {
    return {
      beforeId: before.id,
      afterId: after.id,
      origin: after.origin,
      compatible: false,
      incompatibilityReason: `Cannot compare snapshots from different origins (${before.origin} vs ${after.origin}).`,
      addedCount: 0,
      removedCount: 0,
      modifiedCount: 0,
      unchangedCount: 0,
      netDeltaBytes: null,
      categoryDeltas: {},
      items: [],
    };
  }

  const beforeKinds = new Set(before.includedKinds);
  const afterKinds = new Set(after.includedKinds);
  const sharedKinds = [...beforeKinds].filter((k) => afterKinds.has(k));
  if (sharedKinds.length === 0) {
    return {
      beforeId: before.id,
      afterId: after.id,
      origin: after.origin,
      compatible: false,
      incompatibilityReason:
        "Snapshots have no overlapping storage categories to compare.",
      addedCount: 0,
      removedCount: 0,
      modifiedCount: 0,
      unchangedCount: 0,
      netDeltaBytes: null,
      categoryDeltas: {},
      items: [],
    };
  }

  const sharedSet = new Set(sharedKinds);
  const beforeMap = new Map<string, SnapshotManifestEntry>();
  for (const e of before.entries) {
    if (sharedSet.has(e.kind)) {
      beforeMap.set(`${e.kind}:${e.path}`, e);
    }
  }
  const afterMap = new Map<string, SnapshotManifestEntry>();
  for (const e of after.entries) {
    if (sharedSet.has(e.kind)) {
      afterMap.set(`${e.kind}:${e.path}`, e);
    }
  }

  const allKeys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const items: SnapshotDiffItem[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  let unchangedCount = 0;

  const categoryTotals: Record<
    CleanableStorageKind,
    { sum: number; unknown: boolean }
  > = {
    opfs: { sum: 0, unknown: false },
    indexeddb: { sum: 0, unknown: false },
    "cache-storage": { sum: 0, unknown: false },
    "local-storage": { sum: 0, unknown: false },
    "session-storage": { sum: 0, unknown: false },
  };

  for (const key of Array.from(allKeys).sort()) {
    const b = beforeMap.get(key);
    const a = afterMap.get(key);

    if (!b && a) {
      addedCount += 1;
      const delta = a.bytes;
      if (delta === null) categoryTotals[a.kind].unknown = true;
      else categoryTotals[a.kind].sum += delta;
      items.push({
        id: key,
        kind: a.kind,
        path: a.path,
        change: "added",
        beforeBytes: null,
        afterBytes: a.bytes,
        deltaBytes: delta,
        ...(a.sha256 ? { afterHash: a.sha256 } : {}),
      });
    } else if (b && !a) {
      removedCount += 1;
      const delta = b.bytes !== null ? -b.bytes : null;
      if (delta === null) categoryTotals[b.kind].unknown = true;
      else categoryTotals[b.kind].sum += delta;
      items.push({
        id: key,
        kind: b.kind,
        path: b.path,
        change: "removed",
        beforeBytes: b.bytes,
        afterBytes: null,
        deltaBytes: delta,
        ...(b.sha256 ? { beforeHash: b.sha256 } : {}),
      });
    } else if (b && a) {
      const hashDiffers =
        b.sha256 !== undefined &&
        a.sha256 !== undefined &&
        b.sha256 !== a.sha256;
      const sizeDiffers =
        b.bytes !== null && a.bytes !== null && b.bytes !== a.bytes;
      const mtimeDiffers =
        b.lastModified !== undefined &&
        a.lastModified !== undefined &&
        b.lastModified !== null &&
        a.lastModified !== null &&
        b.lastModified !== a.lastModified;

      const changed = hashDiffers || sizeDiffers || mtimeDiffers;
      const delta =
        b.bytes !== null && a.bytes !== null ? a.bytes - b.bytes : null;

      if (delta === null) categoryTotals[a.kind].unknown = true;
      else categoryTotals[a.kind].sum += delta;

      if (changed) modifiedCount += 1;
      else unchangedCount += 1;

      items.push({
        id: key,
        kind: a.kind,
        path: a.path,
        change: changed ? "modified" : "unchanged",
        beforeBytes: b.bytes,
        afterBytes: a.bytes,
        deltaBytes: delta,
        ...(b.sha256 ? { beforeHash: b.sha256 } : {}),
        ...(a.sha256 ? { afterHash: a.sha256 } : {}),
      });
    }
  }

  const categoryDeltas: Partial<Record<CleanableStorageKind, number | null>> =
    {};
  let netDelta = 0;
  let anyNetUnknown = false;
  for (const kind of sharedKinds) {
    const stat = categoryTotals[kind];
    if (stat.unknown) {
      categoryDeltas[kind] = null;
      anyNetUnknown = true;
    } else {
      categoryDeltas[kind] = stat.sum;
      netDelta += stat.sum;
    }
  }

  return {
    beforeId: before.id,
    afterId: after.id,
    origin: after.origin,
    compatible: true,
    addedCount,
    removedCount,
    modifiedCount,
    unchangedCount,
    netDeltaBytes: anyNetUnknown ? null : netDelta,
    categoryDeltas,
    items,
  };
}
