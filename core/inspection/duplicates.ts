import type { DuplicateGroup } from "../storage/types";

export interface DuplicateCandidate {
  path: string;
  name: string;
  kind: "opfs" | "cache-storage";
  bytes: number;
}

export interface DuplicateScanOptions {
  maxConcurrency?: number;
  maxTotalBytesToHash?: number;
  signal?: AbortSignal;
  onProgress?: (progress: {
    hashedCount: number;
    totalCandidates: number;
  }) => void;
}

/**
 * On-demand duplicate detection using size pre-filtering, bounded concurrency,
 * explicit memory/byte budgets, and AbortSignal cancellation.
 *
 * Groups verified identical content by SHA-256 hash.
 * NEVER automatically deletes duplicates (matching content does not imply matching purpose).
 */
export async function detectDuplicateContent(
  candidates: readonly DuplicateCandidate[],
  hashEntry: (
    candidate: DuplicateCandidate,
    signal?: AbortSignal,
  ) => Promise<string | null>,
  options?: DuplicateScanOptions,
): Promise<{
  groups: DuplicateGroup[];
  aborted: boolean;
  budgetExceeded: boolean;
}> {
  const signal = options?.signal;
  const maxConcurrency = Math.max(1, Math.min(4, options?.maxConcurrency ?? 2));
  const maxTotalBytes = options?.maxTotalBytesToHash ?? 128 * 1024 * 1024; // 128 MiB budget

  // 1. Pre-filter strictly by identical non-zero byte size
  const bySize = new Map<number, DuplicateCandidate[]>();
  for (const item of candidates) {
    if (item.bytes <= 0) continue;
    const list = bySize.get(item.bytes) ?? [];
    list.push(item);
    bySize.set(item.bytes, list);
  }

  const toHash: DuplicateCandidate[] = [];
  for (const group of bySize.values()) {
    if (group.length >= 2) {
      toHash.push(...group);
    }
  }

  if (toHash.length === 0) {
    return { groups: [], aborted: false, budgetExceeded: false };
  }

  const byHash = new Map<string, DuplicateCandidate[]>();
  let cursor = 0;
  let hashedCount = 0;
  let totalBytesHashed = 0;
  let budgetExceeded = false;

  const worker = async (): Promise<void> => {
    while (cursor < toHash.length) {
      if (signal?.aborted) return;
      const idx = cursor;
      cursor += 1;
      const item = toHash[idx]!;
      if (totalBytesHashed + item.bytes > maxTotalBytes) {
        budgetExceeded = true;
        continue;
      }
      totalBytesHashed += item.bytes;
      const digest = await hashEntry(item, signal).catch(() => null);
      hashedCount += 1;
      options?.onProgress?.({ hashedCount, totalCandidates: toHash.length });
      if (!digest) continue;
      const bucket = byHash.get(digest) ?? [];
      bucket.push(item);
      byHash.set(digest, bucket);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, toHash.length) }, () =>
      worker(),
    ),
  );

  const groups: DuplicateGroup[] = [];
  for (const [sha256, entries] of byHash.entries()) {
    if (entries.length < 2) continue;
    const bytes = entries[0]!.bytes;
    groups.push({
      sha256,
      bytes,
      totalWastedBytes: bytes * (entries.length - 1),
      entries: entries.map((e) => ({
        path: e.path,
        name: e.name,
        kind: e.kind,
      })),
    });
  }

  groups.sort((a, b) => b.totalWastedBytes - a.totalWastedBytes);
  return {
    groups,
    aborted: Boolean(signal?.aborted),
    budgetExceeded,
  };
}
