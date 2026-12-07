import { describe, expect, it } from "vitest";
import {
  getCapability,
  isCleanableKind,
  listCapabilities,
} from "../core/capabilities/matrix";
import {
  isMeasurementStale,
  markMeasurementStale,
  normalizeMeasurement,
  primaryDisplayBytes,
  type RawPageMeasurement,
} from "../core/measurement/normalize";
import {
  createUnavailableAdapter,
  StorageAdapterRegistry,
} from "../core/storage/registry/registry";

function makeBaseRaw(
  overrides?: Partial<RawPageMeasurement>,
): RawPageMeasurement {
  return {
    origin: "http://localhost:4173",
    observedAt: 1_700_000_000_000,
    partition: "first-party",
    estimate: {
      supported: true,
      usage: 2_500_000,
      quota: 100_000_000,
      usageDetails: {
        indexedDB: 1_000_000,
        caches: 500_000,
        fileSystem: 800_000,
      },
    },
    persisted: false,
    localStorage: { available: true, keyCount: 3, logicalBytes: 240 },
    sessionStorage: { available: true, keyCount: 1, logicalBytes: 80 },
    indexedDb: { available: true, dbCount: 1 },
    cacheStorage: {
      available: true,
      cacheCount: 1,
      measuredBytes: 500_000,
      hasOpaque: false,
    },
    opfs: { available: true, fileCount: 4, logicalBytes: 750_000 },
    serviceWorkers: { available: true, count: 1 },
    storageBuckets: { available: false, count: null, estimatedBytes: null },
    ...overrides,
  };
}

describe("capabilities & measurement normalization", () => {
  it("never exposes cookies or http-cache as cleanable or measurable", () => {
    expect(isCleanableKind("cookies")).toBe(false);
    expect(isCleanableKind("http-cache")).toBe(false);
    expect(isCleanableKind("cache-storage")).toBe(true);
    expect(getCapability("http-cache").canMeasure).toBe(false);
    expect(getCapability("cookies").canDeleteScoped).toBe(false);
    expect(listCapabilities().length).toBeGreaterThanOrEqual(9);
  });

  it("never coerces unknown/unavailable storage sizes to zero", () => {
    const m = normalizeMeasurement(
      makeBaseRaw({
        estimate: {
          supported: false,
          usage: null,
          quota: null,
          usageDetails: null,
        },
        indexedDb: { available: true, dbCount: 2 },
        cacheStorage: {
          available: true,
          cacheCount: 1,
          measuredBytes: null,
          hasOpaque: true,
        },
        opfs: { available: false, fileCount: null, logicalBytes: null },
      }),
    );

    const idb = m.breakdown.find((b) => b.kind === "indexeddb");
    const cache = m.breakdown.find((b) => b.kind === "cache-storage");
    const opfs = m.breakdown.find((b) => b.kind === "opfs");
    expect(idb?.bytes).toBeNull();
    expect(idb?.status).toBe("unavailable");
    expect(cache?.bytes).toBeNull();
    expect(cache?.reason).toContain("opaque");
    expect(opfs?.bytes).toBeNull();
  });

  it("computes unattributed 'other' quota without double-counting totals", () => {
    const m = normalizeMeasurement(makeBaseRaw());
    expect(m.estimatedTotalBytes).toBe(2_500_000);
    // 2_500_000 - (1_000_000 + 500_000 + 800_000) = 200_000
    const other = m.breakdown.find((b) => b.kind === "other");
    expect(other?.bytes).toBe(200_000);
    expect(primaryDisplayBytes(m)).toEqual({
      bytes: 2_500_000,
      isEstimated: true,
    });
  });

  it("tracks stale state accurately", () => {
    const m = normalizeMeasurement(makeBaseRaw());
    expect(isMeasurementStale(m, 30, m.observedAt + 10 * 60_000)).toBe(false);
    expect(isMeasurementStale(m, 30, m.observedAt + 31 * 60_000)).toBe(true);
    const stale = markMeasurementStale(m, "Tab navigated");
    expect(stale.status).toBe("stale");
    expect(isMeasurementStale(stale, 30, m.observedAt)).toBe(true);
  });

  it("handles adapter registry cancellation and unavailable adapters", async () => {
    const reg = new StorageAdapterRegistry();
    reg.register(createUnavailableAdapter("http-cache"));
    reg.register(createUnavailableAdapter("cookies"));

    const ac = new AbortController();
    const res = await reg.measureAll(
      {
        origin: "https://example.com",
        partition: "first-party",
        tabId: 1,
        documentId: "doc-1",
      },
      ac.signal,
    );
    expect(res.get("http-cache")?.status).toBe("unavailable");
    expect(res.get("cookies")?.bytes).toBeNull();
  });
});
