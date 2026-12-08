import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { OperationRegistry } from "../background/services/operation-registry";
import {
  createDefaultRule,
  evaluateStorageRule,
  isRuleDueForEvaluation,
  isRuleSafeForAutoCleanup,
  recordOriginDedupeKey,
  validateStorageRuleInput,
} from "../core/automation/rules";
import {
  buildCleanupPlan,
  runSafeCleanupPipeline,
} from "../core/cleanup/engine";
import { ReadOnlySqliteDatabase } from "../core/inspection/sqlite-reader";
import { normalizeMeasurement } from "../core/measurement/normalize";
import { validateRuntimeRequest } from "../core/security/request-validator";
import {
  importAndVerifySnapshotFile,
  inspectZipCentralDirectory,
  sha256Hex,
} from "../core/snapshot/archive";
import {
  createSnapshotManifest,
  validateSnapshotManifest,
} from "../core/snapshot/manifest";
import {
  buildRestorePlan,
  revalidateRestoreExecution,
} from "../core/snapshot/restore";
import type {
  ExecutionContextRef,
  OriginScanRecord,
} from "../core/storage/types";

const VERIFIED_CTX: ExecutionContextRef = {
  tabId: 10,
  frameId: 0,
  documentId: "doc-verified-1",
  incognito: false,
};

function makeOriginRecord(
  origin: string,
  cacheBytes: number,
  opfsBytes: number,
  observedAt: number,
): OriginScanRecord {
  const m = normalizeMeasurement({
    origin,
    observedAt,
    partition: "first-party",
    estimate: {
      supported: true,
      usage: cacheBytes + opfsBytes,
      quota: 100_000_000,
      usageDetails: { caches: cacheBytes, fileSystem: opfsBytes },
    },
    persisted: false,
    localStorage: { available: true, keyCount: 0, logicalBytes: 0 },
    sessionStorage: { available: true, keyCount: 0, logicalBytes: 0 },
    indexedDb: { available: true, dbCount: 0 },
    cacheStorage: {
      available: true,
      cacheCount: 1,
      measuredBytes: cacheBytes,
      hasOpaque: false,
    },
    opfs: { available: true, fileCount: 1, logicalBytes: opfsBytes },
    serviceWorkers: { available: true, count: 0 },
    storageBuckets: { available: false, count: null, estimatedBytes: null },
  });
  return {
    origin,
    siteGroup: "localhost",
    firstSeenAt: observedAt,
    lastScannedAt: observedAt,
    protected: false,
    measurement: m,
  };
}

describe("P0: Runtime request validation & OperationRegistry single-use guards", () => {
  it("rejects malformed runtime messages and invalid parameters at runtime", () => {
    expect(validateRuntimeRequest(null).ok).toBe(false);
    expect(validateRuntimeRequest({ type: "UNKNOWN_OP" }).ok).toBe(false);
    expect(
      validateRuntimeRequest({
        type: "SET_ORIGIN_PROTECTED",
        origin: "chrome://settings",
        protected: true,
      }).ok,
    ).toBe(false);
    expect(
      validateRuntimeRequest({
        type: "INSPECT_OPFS_READ_CHUNK",
        tabId: 1,
        origin: "https://example.com",
        path: "a.bin",
        offset: -1,
        length: 1024,
      }).ok,
    ).toBe(false);
    expect(
      validateRuntimeRequest({
        type: "EXECUTE_RESTORE_PLAN",
        planId: "restore-123",
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      }).ok,
    ).toBe(true);
  });

  it("enforces single-use plan consumption, exclusive locking and navigation invalidation", () => {
    const reg = new OperationRegistry();
    const plan = buildCleanupPlan({
      origin: "http://localhost:4173",
      mode: "cache-cleanup",
      requestedTargets: ["cache-storage"],
      context: VERIFIED_CTX,
      partition: "first-party",
      measurement: null,
      protectedOrigins: [],
    });
    reg.saveCleanupPlan(plan);

    // First consume succeeds; second consume fails (prevents duplicate execution)
    expect(reg.consumeCleanupPlan(plan.id)?.id).toBe(plan.id);
    expect(reg.consumeCleanupPlan(plan.id)).toBeUndefined();

    // Exclusive lock prevents concurrent overlap
    expect(reg.acquireLock("cleanup:http://localhost:4173")).toBe(true);
    expect(reg.acquireLock("cleanup:http://localhost:4173")).toBe(false);
    reg.releaseLock("cleanup:http://localhost:4173");
    expect(reg.acquireLock("cleanup:http://localhost:4173")).toBe(true);

    // Tab navigation invalidates pending plans
    const plan2 = buildCleanupPlan({
      origin: "http://localhost:4173",
      mode: "cache-cleanup",
      requestedTargets: ["cache-storage"],
      context: VERIFIED_CTX,
      partition: "first-party",
      measurement: null,
      protectedOrigins: [],
    });
    reg.saveCleanupPlan(plan2);
    reg.invalidatePlansForTab(VERIFIED_CTX.tabId, "Navigated");
    expect(reg.getCleanupPlan(plan2.id)?.status).toBe("invalidated");
  });
});

describe("P0: Storage Rules Engine correctness & safety", () => {
  it("rejects invalid origins instead of silently turning them into wildcard '*'", () => {
    const bad = validateStorageRuleInput({
      name: "Bad Rule",
      originPattern: "not-a-valid-origin",
      category: "total",
      thresholdBytes: 1024,
      action: "notify",
      autoCleanupOptIn: false,
    });
    expect(bad.valid).toBe(false);

    expect(() =>
      createDefaultRule({
        name: "Bad Rule",
        originPattern: "javascript:alert(1)",
        category: "total",
        thresholdBytes: 1024,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ORIGIN" }));
  });

  it("rejects wildcard auto-cache-cleanup while allowing explicit wildcard notifications", () => {
    const wildNotify = createDefaultRule({
      name: "Wildcard Notify",
      originPattern: "*",
      category: "total",
      thresholdBytes: 1024,
      action: "notify",
    });
    expect(wildNotify.originPattern).toBe("*");

    const wildAuto = validateStorageRuleInput({
      name: "Wildcard Auto",
      originPattern: "*",
      category: "cache-storage",
      thresholdBytes: 1024,
      action: "auto-cache-cleanup",
      autoCleanupOptIn: true,
    });
    expect(wildAuto.valid).toBe(false);

    const exactAuto = createDefaultRule({
      name: "Exact Cache Auto",
      originPattern: "http://localhost:4173",
      category: "cache-storage",
      thresholdBytes: 1024,
      action: "auto-cache-cleanup",
      autoCleanupOptIn: true,
    });
    expect(isRuleSafeForAutoCleanup(exactAuto)).toBe(true);
  });

  it("deduplicates multiple origins independently and computes category-specific growth", () => {
    const now = Date.now();
    const r4173 = makeOriginRecord(
      "http://localhost:4173",
      200_000,
      100_000,
      now - 10_000,
    );
    const r4174 = makeOriginRecord(
      "http://localhost:4174",
      300_000,
      100_000,
      now - 10_000,
    );

    const rule = createDefaultRule({
      name: "Cache Growth Rule",
      originPattern: "*",
      category: "cache-storage",
      thresholdBytes: null,
      growthThresholdBytes: 50_000,
      action: "notify",
      checkIntervalMinutes: 15,
    });

    // Previous cache bytes: 4173 grew by +100_000 (match), 4174 grew by +10_000 (no match)
    const prevScope = new Map<string, number>([
      ["http://localhost:4173|cache-storage", 100_000],
      ["http://localhost:4174|cache-storage", 290_000],
      ["http://localhost:4174|opfs", 0], // OPFS grew by 100k, must NOT trigger cache-storage rule!
    ]);

    const d1 = evaluateStorageRule(rule, {
      records: [r4173, r4174],
      protectedOrigins: [],
      previousBytesByScope: prevScope,
      now,
    });
    expect(d1.length).toBe(1);
    expect(d1[0]?.origin).toBe("http://localhost:4173");
    expect(d1[0]?.outcome).toBe("notified");

    // Deduplicate 4173 while 4174 can still trigger independently when it grows
    const deduped = recordOriginDedupeKey(
      rule.lastDedupeByOrigin,
      "http://localhost:4173",
      d1[0]!.dedupeKey!,
    );
    prevScope.set("http://localhost:4174|cache-storage", 100_000);
    const d2 = evaluateStorageRule(
      { ...rule, lastDedupeByOrigin: deduped },
      {
        records: [r4173, r4174],
        protectedOrigins: [],
        previousBytesByScope: prevScope,
        now,
      },
    );
    expect(d2.find((x) => x.origin === "http://localhost:4173")?.outcome).toBe(
      "skipped-deduplicated",
    );
    expect(d2.find((x) => x.origin === "http://localhost:4174")?.outcome).toBe(
      "notified",
    );

    // Scheduling interval check
    expect(
      isRuleDueForEvaluation(
        { ...rule, lastEvaluatedAt: now - 5 * 60_000 },
        now,
      ),
    ).toBe(false);
    expect(
      isRuleDueForEvaluation(
        { ...rule, lastEvaluatedAt: now - 16 * 60_000 },
        now,
      ),
    ).toBe(true);
  });
});

describe("P0: Trusted restore revalidation, snapshot completeness & archive security", () => {
  it("blocks restore on expiration, unacknowledged replace, newly protected origin, and stale documentId", async () => {
    const hash = await sha256Hex(new TextEncoder().encode("hello"));
    const manifest = createSnapshotManifest({
      mode: "full",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [
        {
          id: "opfs:a.txt",
          kind: "opfs",
          path: "a.txt",
          bytes: 5,
          sha256: hash,
          archivePath: "opfs/a.txt",
        },
      ],
      extensionVersion: "2.0.0-rc.2",
    });

    const now = Date.now();
    const plan = buildRestorePlan({
      manifest,
      targetOrigin: "http://localhost:4173",
      context: VERIFIED_CTX,
      partition: "first-party",
      existingPaths: new Set(["opfs:a.txt"]),
      conflictPolicy: "replace",
      protectedOrigins: [],
      now,
    });
    expect(plan.valid).toBe(true);
    expect(plan.requiresOverwriteAcknowledgement).toBe(true);

    // Missing overwrite risk acknowledgement -> blocked
    expect(
      revalidateRestoreExecution({
        plan,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
        protectedOrigins: [],
        hasPermission: true,
        liveUrl: "http://localhost:4173/",
        liveTabId: VERIFIED_CTX.tabId,
        liveDocumentId: VERIFIED_CTX.documentId,
        now,
      }).ok,
    ).toBe(false);

    // Newly protected origin after planning -> blocked
    const protCheck = revalidateRestoreExecution({
      plan,
      userConfirmed: true,
      overwriteRiskAcknowledged: true,
      protectedOrigins: ["http://localhost:4173"],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveTabId: VERIFIED_CTX.tabId,
      liveDocumentId: VERIFIED_CTX.documentId,
      now,
    });
    expect(protCheck.ok).toBe(false);
    if (!protCheck.ok) expect(protCheck.error.code).toBe("PROTECTED_ORIGIN");

    // Stale documentId (same-origin reload!) -> blocked
    const reloadCheck = revalidateRestoreExecution({
      plan,
      userConfirmed: true,
      overwriteRiskAcknowledged: true,
      protectedOrigins: [],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveTabId: VERIFIED_CTX.tabId,
      liveDocumentId: "doc-after-reload",
      now,
    });
    expect(reloadCheck.ok).toBe(false);
    if (!reloadCheck.ok) expect(reloadCheck.error.code).toBe("STALE_DOCUMENT");

    // Expired plan -> blocked
    const expiredCheck = revalidateRestoreExecution({
      plan,
      userConfirmed: true,
      overwriteRiskAcknowledged: true,
      protectedOrigins: [],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveTabId: VERIFIED_CTX.tabId,
      liveDocumentId: VERIFIED_CTX.documentId,
      now: plan.expiresAt + 1000,
    });
    expect(expiredCheck.ok).toBe(false);
  });

  it("rejects partial manifests claiming completeness='complete' and spoofed ZIP headers", async () => {
    const partial = createSnapshotManifest({
      mode: "full",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["local-storage"],
      entries: [],
      omittedEntries: [
        {
          kind: "local-storage",
          path: "authToken",
          reason: "sensitive-excluded-by-default",
          detail: "Excluded by default",
        },
      ],
      extensionVersion: "2.0.0-rc.2",
    });
    expect(partial.completeness).toBe("partial");
    expect(
      validateSnapshotManifest({ ...partial, completeness: "complete" }).valid,
    ).toBe(false);

    // Oversized File.size rejected BEFORE reading into memory
    let readCalled = false;
    await expect(
      importAndVerifySnapshotFile(
        {
          size: 512 * 1024 * 1024,
          arrayBuffer: async () => {
            readCalled = true;
            return new ArrayBuffer(0);
          },
        },
        { maxTotalUncompressedBytes: 1024 * 1024 },
      ),
    ).rejects.toMatchObject({ code: "ARCHIVE_UNSAFE" });
    expect(readCalled).toBe(false);

    // Case-colliding duplicate entry paths rejected
    const collidingZip = zipSync({
      "opfs/File.txt": new Uint8Array([1, 2]),
      "opfs/file.txt": new Uint8Array([3, 4]),
    });
    expect(inspectZipCentralDirectory(collidingZip).ok).toBe(false);
  });

  it("reports pending IndexedDB browser deletions as partial rather than completed", async () => {
    const plan = buildCleanupPlan({
      origin: "http://localhost:4173",
      mode: "selective-cleanup",
      requestedTargets: ["indexeddb", "local-storage"],
      context: VERIFIED_CTX,
      partition: "first-party",
      measurement: null,
      protectedOrigins: [],
    });
    const res = await runSafeCleanupPipeline({
      plan,
      protectedOrigins: [],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveDocumentId: VERIFIED_CTX.documentId,
      liveTabId: VERIFIED_CTX.tabId,
      userConfirmed: true,
      riskAcknowledged: true,
      beforeBytes: 500_000,
      executeTargets: async () => [
        {
          kind: "indexeddb",
          status: "pending",
          itemsRemoved: 0,
          logicalRemovedBytes: null,
          pendingBrowserDeletion: true,
        },
        {
          kind: "local-storage",
          status: "deleted",
          itemsRemoved: 2,
          logicalRemovedBytes: 120,
        },
      ],
      remeasureAfter: async () => 499_000,
    });
    expect(res.status).toBe("partial");
    expect(res.logicalRemovedBytes).toBe(120);
    expect(res.physicalDiskRecovery).toBe("unknown");
  });
});

describe("P1: SQLite reader compatibility audit (WITHOUT ROWID, UTF-16, overflow, multi-page)", () => {
  it("flags WITHOUT ROWID tables as explicitly unsupported and reads UTF-16 & overflow rows accurately", () => {
    const dir = mkdtempSync(join(tmpdir(), "frildisk-sqlite-compat-"));
    try {
      // 1. WITHOUT ROWID + overflow payload + multi-page (>250 rows)
      const dbPath = join(dir, "compat.sqlite");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        PRAGMA journal_mode = DELETE;
        PRAGMA page_size = 4096;
        CREATE TABLE kv_no_rowid (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
        INSERT INTO kv_no_rowid VALUES ('a', 'b');
        CREATE TABLE big_table (id INTEGER PRIMARY KEY, label TEXT, big_text TEXT);
      `);
      const ins = db.prepare(
        "INSERT INTO big_table (label, big_text) VALUES (?, ?)",
      );
      const longText = "X".repeat(12_000); // Forces overflow pages (>4096 bytes)
      ins.run("overflow-row", longText);
      for (let i = 0; i < 260; i += 1) {
        ins.run(`row-${i}`, `val-${i}`);
      }
      db.close();

      const reader = ReadOnlySqliteDatabase.openFromCopy(
        new Uint8Array(readFileSync(dbPath)),
        { filePath: "compat.sqlite", walSidecarBytes: null },
      );
      const noRowIdTable = reader.tables.find((t) => t.name === "kv_no_rowid");
      expect(noRowIdTable?.withoutRowId).toBe(true);
      expect(noRowIdTable?.unsupportedReason).toContain("WITHOUT ROWID");
      expect(() => reader.readTableRows("kv_no_rowid")).toThrowError(
        expect.objectContaining({ code: "UNSUPPORTED_CAPABILITY" }),
      );

      const page1 = reader.readTableRows("big_table", { offset: 0, limit: 5 });
      expect(page1.rows[0]?.[1]).toBe("overflow-row");
      expect(String(page1.rows[0]?.[2]).length).toBe(12_000);
      expect(page1.hasMore).toBe(true);

      const pageLast = reader.readTableRows("big_table", {
        offset: 255,
        limit: 20,
      });
      expect(pageLast.rows.length).toBe(6);

      // 2. UTF-16le database encoding
      const utf16Path = join(dir, "utf16.sqlite");
      const db16 = new DatabaseSync(utf16Path);
      db16.exec(`
        PRAGMA encoding = 'UTF-16le';
        PRAGMA journal_mode = DELETE;
        CREATE TABLE greetings (id INTEGER PRIMARY KEY, text TEXT);
        INSERT INTO greetings (text) VALUES ('안녕하세요 FrilDisk こんにちは');
      `);
      db16.close();

      const r16 = ReadOnlySqliteDatabase.openFromCopy(
        new Uint8Array(readFileSync(utf16Path)),
      );
      expect(r16.encodingName).toBe("UTF-16le");
      const rows16 = r16.readTableRows("greetings");
      expect(rows16.rows[0]?.[1]).toBe("안녕하세요 FrilDisk こんにちは");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
