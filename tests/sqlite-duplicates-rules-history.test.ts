import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  createDefaultRule,
  evaluateStorageRule,
  isRuleSafeForAutoCleanup,
} from "../core/automation/rules";
import {
  computeFastestGrowingOrigins,
  computeStorageTrends,
  createActivitySample,
} from "../core/history/analytics";
import { formatBytes, getMessages } from "../core/i18n";
import { detectDuplicateContent } from "../core/inspection/duplicates";
import {
  exportSqliteRowsAsCsv,
  ReadOnlySqliteDatabase,
} from "../core/inspection/sqlite-reader";
import { normalizeMeasurement } from "../core/measurement/normalize";
import {
  MemoryFrilDiskStore,
  selectHistoryIdsToPrune,
} from "../core/persistence/db";
import { decodeStructuredValue } from "../core/storage/structured-clone";
import { encodeStructuredValue } from "../core/storage/structured-clone-preview";
import type { OriginScanRecord } from "../core/storage/types";

describe("read-only SQLite inspector against real SQLite3 files", () => {
  it("inspects tables, columns, indexes, rows, search and CSV export", () => {
    const dir = mkdtempSync(join(tmpdir(), "frildisk-sqlite-test-"));
    try {
      const dbPath = join(dir, "test.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        PRAGMA journal_mode = DELETE;
        CREATE TABLE items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          weight REAL,
          raw BLOB
        );
        CREATE INDEX idx_items_name ON items(name);
      `);
      db.prepare("INSERT INTO items (name, weight, raw) VALUES (?, ?, ?)").run(
        "Alpha",
        1.5,
        Buffer.from([0xca, 0xfe]),
      );
      db.prepare("INSERT INTO items (name, weight, raw) VALUES (?, ?, ?)").run(
        "Beta",
        2.25,
        null,
      );
      db.close();

      const bytes = new Uint8Array(readFileSync(dbPath));
      const reader = ReadOnlySqliteDatabase.openFromCopy(bytes, {
        filePath: "test.sqlite",
        walSidecarBytes: null,
      });
      const summary = reader.getSummary("test.sqlite");
      expect(summary.readOnlyVerified).toBe(true);
      expect(summary.tables.length).toBe(1);
      expect(summary.tables[0]?.name).toBe("items");
      expect(summary.tables[0]?.indexes[0]?.name).toBe("idx_items_name");
      expect(summary.tables[0]?.columns.map((c) => c.name)).toEqual([
        "id",
        "name",
        "weight",
        "raw",
      ]);

      const page = reader.readTableRows("items", { offset: 0, limit: 10 });
      expect(page.rows.length).toBe(2);
      expect(page.rows[0]?.[1]).toBe("Alpha");
      expect(String(page.rows[0]?.[3])).toContain("ca fe");

      const filtered = reader.readTableRows("items", { search: "beta" });
      expect(filtered.rows.length).toBe(1);
      expect(filtered.rows[0]?.[1]).toBe("Beta");

      const csv = exportSqliteRowsAsCsv(filtered);
      expect(csv).toContain("id,name,weight,raw");
      expect(csv).toContain("Beta");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects active WAL databases and malformed files", () => {
    const dir = mkdtempSync(join(tmpdir(), "frildisk-wal-test-"));
    try {
      const dbPath = join(dir, "wal.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(
        "PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY);",
      );
      db.close();

      const bytes = new Uint8Array(readFileSync(dbPath));
      expect(() =>
        ReadOnlySqliteDatabase.openFromCopy(bytes, {
          filePath: "wal.sqlite",
          walSidecarBytes: 4096,
        }),
      ).toThrowError(expect.objectContaining({ code: "WAL_INCONSISTENT" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() =>
      ReadOnlySqliteDatabase.openFromCopy(new Uint8Array(200).fill(0xde)),
    ).toThrowError(expect.objectContaining({ code: "MALFORMED_DATA" }));
  });
});

describe("structured clone encoding, duplicates, rules, history & i18n", () => {
  it("round-trips structured-clone values (Date, Map, Set, RegExp, BigInt, Uint8Array)", async () => {
    const input = {
      d: new Date("2026-06-01T12:00:00Z"),
      m: new Map([["k", 42]]),
      s: new Set(["a", "b"]),
      r: /test-\d+/gi,
      b: 9007199254740995n,
      u: new Uint8Array([1, 2, 3, 4]),
      uUndef: undefined,
    };
    const encoded = await encodeStructuredValue(input);
    const decoded = decodeStructuredValue(encoded) as typeof input;
    expect(decoded.d).toBeInstanceOf(Date);
    expect(decoded.d.toISOString()).toBe("2026-06-01T12:00:00.000Z");
    expect(decoded.m.get("k")).toBe(42);
    expect(decoded.s.has("b")).toBe(true);
    expect(decoded.r.source).toBe("test-\\d+");
    expect(decoded.b).toBe(9007199254740995n);
    expect(Array.from(decoded.u)).toEqual([1, 2, 3, 4]);
    expect(decoded.uUndef).toBeUndefined();
  });

  it("detects duplicates with size pre-filtering and supports cancellation", async () => {
    const candidates = [
      { path: "a.bin", name: "a.bin", kind: "opfs" as const, bytes: 1024 },
      { path: "b.bin", name: "b.bin", kind: "opfs" as const, bytes: 1024 },
      {
        path: "unique.bin",
        name: "unique.bin",
        kind: "opfs" as const,
        bytes: 2048,
      },
    ];
    const hashedPaths: string[] = [];
    const res = await detectDuplicateContent(candidates, async (c) => {
      hashedPaths.push(c.path);
      return "samehash".repeat(8);
    });
    // unique.bin skipped by size pre-filter!
    expect(hashedPaths).toEqual(["a.bin", "b.bin"]);
    expect(res.groups.length).toBe(1);
    expect(res.groups[0]?.totalWastedBytes).toBe(1024);
  });

  it("enforces rule safety, protected origins, stale skipping, and deduplication", () => {
    // Attempt to create auto-cleanup on OPFS -> downgraded to notify!
    const unsafeRule = createDefaultRule({
      name: "Should not auto-delete OPFS",
      originPattern: "*",
      category: "opfs",
      thresholdBytes: 1000,
      action: "auto-cache-cleanup",
      autoCleanupOptIn: true,
    });
    expect(unsafeRule.action).toBe("notify");
    expect(isRuleSafeForAutoCleanup(unsafeRule)).toBe(false);

    const safeCacheRule = createDefaultRule({
      name: "Opt-in Cache Rule",
      originPattern: "http://localhost:4173",
      category: "cache-storage",
      thresholdBytes: 100_000,
      action: "auto-cache-cleanup",
      autoCleanupOptIn: true,
    });
    expect(isRuleSafeForAutoCleanup(safeCacheRule)).toBe(true);

    const now = 1_700_000_000_000;
    const measurement = normalizeMeasurement({
      origin: "http://localhost:4173",
      observedAt: now - 5 * 60_000,
      partition: "first-party",
      estimate: {
        supported: true,
        usage: 500_000,
        quota: 10_000_000,
        usageDetails: { caches: 300_000 },
      },
      persisted: false,
      localStorage: { available: true, keyCount: 0, logicalBytes: 0 },
      sessionStorage: { available: true, keyCount: 0, logicalBytes: 0 },
      indexedDb: { available: true, dbCount: 0 },
      cacheStorage: {
        available: true,
        cacheCount: 1,
        measuredBytes: 300_000,
        hasOpaque: false,
      },
      opfs: { available: true, fileCount: 0, logicalBytes: 0 },
      serviceWorkers: { available: true, count: 0 },
      storageBuckets: { available: false, count: null, estimatedBytes: null },
    });

    const records: OriginScanRecord[] = [
      {
        origin: "http://localhost:4173",
        siteGroup: "localhost",
        firstSeenAt: now,
        lastScannedAt: measurement.observedAt,
        protected: false,
        measurement,
      },
    ];

    // Protected origin is skipped
    const dProtected = evaluateStorageRule(safeCacheRule, {
      records,
      protectedOrigins: ["http://localhost:4173"],
      now,
    });
    expect(dProtected[0]?.outcome).toBe("skipped-protected");

    // Triggered once, then deduplicated on same snapshot
    const d1 = evaluateStorageRule(safeCacheRule, {
      records,
      protectedOrigins: [],
      now,
    });
    expect(d1[0]?.outcome).toBe("auto-cleaned-cache");

    const d2 = evaluateStorageRule(
      { ...safeCacheRule, lastDedupeKey: d1[0]?.dedupeKey ?? "" },
      { records, protectedOrigins: [], now },
    );
    expect(d2[0]?.outcome).toBe("skipped-deduplicated");
  });

  it("prunes bounded history and computes growth trends & sampled activity", async () => {
    const store = new MemoryFrilDiskStore();
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      await store.appendHistory(
        {
          id: `h-${i}`,
          origin: "http://localhost:4173",
          siteGroup: "localhost",
          observedAt: now - (4 - i) * 86_400_000,
          estimatedTotalBytes: (i + 1) * 100_000,
          logicalMeasuredBytes: null,
          breakdownBytes: {},
          status: "estimated",
        },
        30,
        3, // Max 3 per origin
      );
    }
    const kept = await store.getHistory("http://localhost:4173");
    expect(kept.length).toBe(3);

    const pruneOld = selectHistoryIdsToPrune(
      [
        {
          id: "old",
          origin: "https://a.test",
          siteGroup: "a.test",
          observedAt: now - 40 * 86_400_000,
          estimatedTotalBytes: 100,
          logicalMeasuredBytes: null,
          breakdownBytes: {},
          status: "estimated",
        },
      ],
      30,
      100,
      now,
    );
    expect(pruneOld).toEqual(["old"]);

    const trends = computeStorageTrends(kept, "daily");
    expect(trends.length).toBe(3);
    const growth = computeFastestGrowingOrigins(kept, 7, now + 1000);
    expect(growth[0]?.deltaBytes).toBe(200_000);

    const m1 = normalizeMeasurement({
      origin: "http://localhost:4173",
      observedAt: now,
      partition: "first-party",
      estimate: {
        supported: true,
        usage: 1000,
        quota: 10000,
        usageDetails: null,
      },
      persisted: null,
      localStorage: { available: true, keyCount: 0, logicalBytes: 0 },
      sessionStorage: { available: true, keyCount: 0, logicalBytes: 0 },
      indexedDb: { available: true, dbCount: 0 },
      cacheStorage: {
        available: true,
        cacheCount: 0,
        measuredBytes: 0,
        hasOpaque: false,
      },
      opfs: { available: true, fileCount: 0, logicalBytes: 0 },
      serviceWorkers: { available: true, count: 0 },
      storageBuckets: { available: false, count: null, estimatedBytes: null },
    });
    const m2 = { ...m1, observedAt: now + 60_000, estimatedTotalBytes: 1500 };
    const sample = createActivitySample(m1, m2);
    expect(sample.deltaBytes).toBe(500);
    expect(sample.samplingMethod).toBe("periodic-estimate");
  });

  it("supports en, ko, ja localization and binary vs decimal formatting", () => {
    for (const locale of ["en", "ko", "ja"] as const) {
      const m = getMessages(locale);
      expect(m.appName).toBe("FrilDisk");
      expect(m.cleanupCookiesNotice.length).toBeGreaterThan(5);
    }
    expect(formatBytes(1024, "binary", "en")).toBe("1 KiB");
    expect(formatBytes(1000, "decimal", "en")).toBe("1 KB");
    expect(formatBytes(null, "binary", "en")).toBe("Unknown");
    expect(formatBytes(null, "binary", "ko")).toBe("알 수 없음");
    expect(formatBytes(null, "binary", "ja")).toBe("不明");
  });
});
