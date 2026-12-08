import { describe, expect, it } from "vitest";
import { traverseOpfsFiles } from "../background/handlers/inspection";
import { redactSensitiveUrlParams } from "../background/handlers/snapshots";
import { StorageMutationCoordinator } from "../background/services/mutation-coordinator";
import type { BackgroundContext } from "../background/types";
import { createSnapshotManifest } from "../core/snapshot/manifest";
import {
  buildRestorePlan,
  supportsRenameConflictPolicy,
} from "../core/snapshot/restore";
import {
  decodeBackupValue,
  encodeBackupValue,
  extractInlineKeyPathValue,
  idbKeysEqual,
  SC_TAG,
  validateBackupValueStrict,
} from "../core/storage/structured-clone";
import { encodeStructuredValue } from "../core/storage/structured-clone-preview";
import type { OpfsEntry } from "../core/storage/types";

describe("RC.3 P0-1: Lossless IndexedDB Backup Serialization", () => {
  it("losslessly round-trips >256 KiB Blob, ArrayBuffer, Float64Array, DataView, Uint8ClampedArray, BigInt typed arrays, Map, Set, Date, cycles, shared refs, and reserved tag collisions", async () => {
    const bigBlobBytes = new Uint8Array(320 * 1024);
    for (let i = 0; i < bigBlobBytes.length; i += 1) {
      bigBlobBytes[i] = (i * 31 + 7) & 0xff;
    }
    const bigBlob = new Blob([bigBlobBytes], {
      type: "application/x-fril-bin",
    });

    const bigAb = new ArrayBuffer(300 * 1024);
    const abView = new Uint8Array(bigAb);
    for (let i = 0; i < abView.length; i += 1) abView[i] = (i * 13) & 0xff;

    const bigF64 = new Float64Array(40 * 1024); // 320 KiB
    for (let i = 0; i < bigF64.length; i += 1) bigF64[i] = i * 1.25 - 0.5;

    const dvBuf = new ArrayBuffer(16);
    const dv = new DataView(dvBuf);
    dv.setUint32(0, 0xdeadbeef, false);
    dv.setFloat64(8, Math.PI, true);

    const clamped = new Uint8ClampedArray([0, 128, 255, 42]);
    const bi64 = new BigInt64Array([-9007199254740993n, 0n, 9007199254740995n]);
    const bu64 = new BigUint64Array([0n, 18446744073709551615n]);

    const shared = { label: "shared-node", count: 7 };
    const cyclic: Record<string, unknown> = { name: "root-cycle" };
    cyclic.self = cyclic;

    const nestedMap = new Map<unknown, unknown>([
      ["k1", new Set([1, "two", new Date(1_700_000_000_000)])],
      [shared, "by-object-key"],
    ]);
    nestedMap.set("selfMap", nestedMap);

    const reservedCollision = {
      [SC_TAG]: "user-literal-tag-value",
      nested: { [SC_TAG]: 12345, ok: true },
    };

    const original = {
      bigBlob,
      bigAb,
      bigF64,
      dv,
      clamped,
      bi64,
      bu64,
      date: new Date(1_735_000_000_000),
      nestedMap,
      cyclic,
      sharedA: shared,
      sharedB: shared,
      reservedCollision,
      specialNums: [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        -0,
      ],
      undef: undefined,
    };

    const encodedRes = await encodeBackupValue(original, {
      inlineBinaryLimit: 64 * 1024,
      binaryIdPrefix: "test-bin",
    });
    expect(encodedRes.ok).toBe(true);
    if (!encodedRes.ok) return;

    // All three >256 KiB binaries MUST be offloaded to external binary-ref entries!
    expect(encodedRes.externalBinaries.length).toBe(3);

    // Strict validation succeeds and extracts all 3 binary refs
    const refs: import("../core/storage/structured-clone").BackupBinaryRef[] =
      [];
    const strictCheck = validateBackupValueStrict(encodedRes.encoded, refs);
    expect(strictCheck.ok).toBe(true);
    expect(refs.length).toBe(3);

    const binLookup = new Map(
      encodedRes.externalBinaries.map((b) => [b.ref.binaryId, b.bytes]),
    );
    const restored = decodeBackupValue(encodedRes.encoded, {
      resolveBinary: (id) => binLookup.get(id),
    }) as typeof original;

    // Exact types & byte-for-byte equality
    expect(restored.bigBlob).toBeInstanceOf(Blob);
    expect(restored.bigBlob.type).toBe("application/x-fril-bin");
    expect(restored.bigBlob.size).toBe(bigBlobBytes.byteLength);
    expect(new Uint8Array(await restored.bigBlob.arrayBuffer())).toEqual(
      bigBlobBytes,
    );

    expect(restored.bigAb).toBeInstanceOf(ArrayBuffer);
    expect(new Uint8Array(restored.bigAb)).toEqual(abView);

    expect(restored.bigF64).toBeInstanceOf(Float64Array);
    expect(restored.bigF64.length).toBe(bigF64.length);
    expect(restored.bigF64[0]).toBe(-0.5);
    expect(restored.bigF64[1000]).toBe(1000 * 1.25 - 0.5);

    expect(restored.dv).toBeInstanceOf(DataView);
    expect(restored.dv.getUint32(0, false)).toBe(0xdeadbeef);
    expect(restored.dv.getFloat64(8, true)).toBe(Math.PI);

    expect(restored.clamped).toBeInstanceOf(Uint8ClampedArray);
    expect(Array.from(restored.clamped)).toEqual([0, 128, 255, 42]);

    expect(restored.bi64).toBeInstanceOf(BigInt64Array);
    expect(Array.from(restored.bi64)).toEqual([
      -9007199254740993n,
      0n,
      9007199254740995n,
    ]);

    expect(restored.bu64).toBeInstanceOf(BigUint64Array);
    expect(Array.from(restored.bu64)).toEqual([0n, 18446744073709551615n]);

    expect(restored.date).toBeInstanceOf(Date);
    expect(restored.date.getTime()).toBe(1_735_000_000_000);

    // Cyclic & shared reference identity preserved!
    expect(restored.cyclic.self).toBe(restored.cyclic);
    expect(restored.sharedA).toBe(restored.sharedB);
    expect(restored.nestedMap.get("selfMap")).toBe(restored.nestedMap);
    expect(restored.nestedMap.get(restored.sharedA)).toBe("by-object-key");
    const restoredSet = restored.nestedMap.get("k1") as Set<unknown>;
    expect(restoredSet).toBeInstanceOf(Set);
    expect(restoredSet.has("two")).toBe(true);

    // Reserved __frildisk_sc__ user key collision preserved!
    expect(restored.reservedCollision[SC_TAG]).toBe("user-literal-tag-value");
    expect(restored.reservedCollision.nested[SC_TAG]).toBe(12345);
    expect(Object.is(restored.specialNums[3], -0)).toBe(true);
    expect(restored.undef).toBeUndefined();
  });

  it("rejects preview truncation tags, unknown tags, unknown TypedArray ctors, and tampered binary hashes", async () => {
    // Preview encoder emits blob-truncated for >maxBinaryBytes
    const preview = await encodeStructuredValue(
      new Blob([new Uint8Array(1024)]),
      { maxBinaryBytes: 64 },
    );
    expect(validateBackupValueStrict(preview).ok).toBe(false);
    expect(() => decodeBackupValue(preview)).toThrow();

    // Reject every preview/unknown tag
    for (const badTag of [
      "blob-truncated",
      "arraybuffer-truncated",
      "typedarray-truncated",
      "truncated-depth",
      "circular",
      "unsupported",
      "arbitrary-unknown-tag",
    ]) {
      const payload = { [SC_TAG]: badTag, extra: 1 };
      expect(validateBackupValueStrict(payload).ok).toBe(false);
      expect(() => decodeBackupValue(payload)).toThrow();
    }

    // Never silently convert unknown TypedArray constructor into Uint8Array!
    const fakeTa = {
      [SC_TAG]: "typedarray",
      ctor: "Float16UnknownArray",
      byteLength: 4,
      base64: btoa("abcd"),
    };
    expect(validateBackupValueStrict(fakeTa).ok).toBe(false);
    expect(() => decodeBackupValue(fakeTa)).toThrow();

    // Tampered binary-ref bytes fail SHA-256 verification on decode
    const enc = await encodeBackupValue(new Uint8Array(100_000), {
      inlineBinaryLimit: 1024,
    });
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    const tampered = new Uint8Array(100_000);
    tampered[0] = 0xff;
    expect(() =>
      decodeBackupValue(enc.encoded, { resolveBinary: () => tampered }),
    ).toThrow();
  });

  it("validates inline keyPath extraction and strict IDB key equality", () => {
    const val = { meta: { id: "rec-42" }, ts: new Date(1_700_000_000_000) };
    expect(extractInlineKeyPathValue(val, "meta.id")).toEqual({
      found: true,
      key: "rec-42",
    });
    const compound = extractInlineKeyPathValue(val, ["meta.id", "ts"]);
    expect(compound.found).toBe(true);
    expect(
      idbKeysEqual(compound.key, ["rec-42", new Date(1_700_000_000_000)]),
    ).toBe(true);
    expect(
      idbKeysEqual(compound.key, ["rec-99", new Date(1_700_000_000_000)]),
    ).toBe(false);
  });
});

describe("RC.3 P0-2: Restore Conflict Policies", () => {
  it("disables rename for IndexedDB & Cache Storage while allowing it for OPFS & Web Storage", () => {
    expect(supportsRenameConflictPolicy("opfs")).toBe(true);
    expect(supportsRenameConflictPolicy("local-storage")).toBe(true);
    expect(supportsRenameConflictPolicy("session-storage")).toBe(true);
    expect(supportsRenameConflictPolicy("indexeddb")).toBe(false);
    expect(supportsRenameConflictPolicy("cache-storage")).toBe(false);

    const idbManifest = createSnapshotManifest({
      mode: "full",
      origin: "http://localhost:4174",
      partition: "first-party",
      includedKinds: ["indexeddb"],
      extensionVersion: "2.0.0-rc.3",
      entries: [
        {
          id: "idb:db:store",
          kind: "indexeddb",
          path: "db/store",
          bytes: 128,
          sha256: "a".repeat(64),
          archivePath: "indexeddb/store-0.json",
        },
      ],
    });

    const renamePlan = buildRestorePlan({
      manifest: idbManifest,
      targetOrigin: "http://localhost:4174",
      partition: "first-party",
      existingPaths: new Set(),
      conflictPolicy: "rename",
      protectedOrigins: [],
    });
    expect(renamePlan.valid).toBe(false);
    expect(renamePlan.validationErrors.some((e) => e.includes("rename"))).toBe(
      true,
    );
  });
});

describe("RC.3 P0-3: Shared StorageMutationCoordinator", () => {
  it("coordinates cleanup, restore, auto-cleanup, Inspector mutations, and snapshot exports under one canonical scope lock", async () => {
    const coord = new StorageMutationCoordinator();
    const origin = "http://localhost:4174";

    // Cleanup blocks concurrent restore, auto-cleanup, Inspector delete, and snapshot export
    const cleanupLock = coord.acquireMutation(
      origin,
      "first-party",
      "cleanup:1",
    );
    expect(cleanupLock.ok).toBe(true);
    expect(coord.acquireMutation(origin, "first-party", "restore:1").ok).toBe(
      false,
    );
    expect(
      coord.acquireMutation(origin, "first-party", "auto-cleanup:r1").ok,
    ).toBe(false);
    expect(
      coord.acquireMutation(origin, "first-party", "inspector:opfs-delete").ok,
    ).toBe(false);
    expect(
      coord.acquireExport(origin, "first-party", "snapshot:export").ok,
    ).toBe(false);

    // Different origin or partition is NOT blocked
    const otherOriginLock = coord.acquireMutation(
      "http://localhost:4173",
      "first-party",
      "restore:2",
    );
    expect(otherOriginLock.ok).toBe(true);
    if (otherOriginLock.ok) otherOriginLock.handle.release();

    // Release cleanup lock -> snapshot export succeeds, and blocks concurrent Inspector delete
    if (cleanupLock.ok) cleanupLock.handle.release();
    const expLock = coord.acquireExport(
      origin,
      "first-party",
      "snapshot:export",
    );
    expect(expLock.ok).toBe(true);
    expect(
      coord.acquireMutation(origin, "first-party", "inspector:opfs-delete").ok,
    ).toBe(false);
    if (expLock.ok) expLock.handle.release();

    // Deterministic release on error
    await expect(
      coord.withMutationLock(origin, "first-party", "cleanup:err", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(coord.isLocked(origin, "first-party")).toBe(false);

    // Rule revision tracking detects concurrent saves/deletes
    const rev0 = coord.getRuleRevision();
    expect(coord.bumpRuleRevision()).toBe(rev0 + 1);
  });
});

describe("RC.3 P0-5 & P1: Complete OPFS Traversal (>10,000 entries) & URL Privacy", () => {
  function makeMockCtx(totalFiles: number): BackgroundContext {
    return {
      execution: {
        execute: async ({ args }: { args: [string, number, number] }) => {
          const [, offset, limit] = args;
          const end = Math.min(offset + limit, totalFiles);
          const entries: OpfsEntry[] = [];
          for (let i = offset; i < end; i += 1) {
            entries.push({
              name: `f-${i}.txt`,
              path: `bulk/f-${i}.txt`,
              kind: "file",
              bytes: 16,
              lastModified: 1_700_000_000_000,
              mimeType: "text/plain",
            });
          }
          return {
            entries,
            offset,
            limit,
            hasMore: end < totalFiles,
          };
        },
      },
    } as unknown as BackgroundContext;
  }

  const verified = {
    origin: "http://localhost:4174",
    context: { tabId: 1, frameId: 0, documentId: "doc-1", incognito: false },
    partition: "first-party" as const,
  };

  it("traverses beyond 10,000 entries completely without silent truncation", async () => {
    const res = await traverseOpfsFiles(makeMockCtx(10_500), verified, {
      pageSize: 1000,
    });
    expect(res.complete).toBe(true);
    expect(res.entries.length).toBe(10_500);
    expect(res.nextOffset).toBeNull();
    expect(res.truncatedReason).toBeNull();
    expect(res.omittedEntries).toHaveLength(0);
  });

  it("honestly reports budget exhaustion and cancellation during traversal", async () => {
    const capped = await traverseOpfsFiles(makeMockCtx(1200), verified, {
      maxEntries: 500,
      pageSize: 250,
    });
    expect(capped.complete).toBe(false);
    expect(capped.entries.length).toBe(500);
    expect(capped.nextOffset).toBe(500);
    expect(capped.truncatedReason).toBe("budget-exhausted");
    expect(capped.omittedEntries[0]?.reason).toBe("traversal-budget-exhausted");

    const ctrl = new AbortController();
    ctrl.abort();
    const cancelled = await traverseOpfsFiles(makeMockCtx(1200), verified, {
      signal: ctrl.signal,
    });
    expect(cancelled.complete).toBe(false);
    expect(cancelled.truncatedReason).toBe("cancelled");
    expect(cancelled.omittedEntries[0]?.reason).toBe("aborted");
  });

  it("redacts sensitive query params in Metadata Snapshot Cache URLs while preserving benign params", () => {
    const redacted = redactSensitiveUrlParams(
      "https://example.com/api/data?page=2&token=secret123&api_key=k99&lang=ko",
    );
    expect(redacted).toContain("page=2");
    expect(redacted).toContain("lang=ko");
    expect(redacted).not.toContain("secret123");
    expect(redacted).not.toContain("k99");
  });
});
