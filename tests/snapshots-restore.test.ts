import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  createStreamingZipArchive,
  importAndVerifySnapshotArchive,
  inspectZipCentralDirectory,
  sha256Hex,
} from "../core/snapshot/archive";
import { diffSnapshots } from "../core/snapshot/diff";
import {
  createSnapshotManifest,
  validateSnapshotManifest,
} from "../core/snapshot/manifest";
import { buildRestorePlan } from "../core/snapshot/restore";

describe("snapshots, archive security, diff and selective restore", () => {
  it("validates manifests and never marks metadata snapshots restorable", () => {
    const meta = createSnapshotManifest({
      mode: "metadata",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [{ id: "opfs:a.txt", kind: "opfs", path: "a.txt", bytes: 12 }],
      extensionVersion: "2.0.0-rc.1",
    });
    expect(meta.restorable).toBe(false);
    expect(validateSnapshotManifest(meta).valid).toBe(true);

    const forged = { ...meta, restorable: true };
    expect(validateSnapshotManifest(forged).valid).toBe(false);

    const badPath = {
      ...meta,
      entries: [{ id: "1", kind: "opfs", path: "../escape", bytes: 10 }],
    };
    expect(validateSnapshotManifest(badPath).valid).toBe(false);
  });

  it("round-trips full snapshot ZIP archives with SHA-256 verification and rejects tampered payloads", async () => {
    const fileData = new TextEncoder().encode(
      "synthetic snapshot file payload",
    );
    const hash = await sha256Hex(fileData);
    const manifest = createSnapshotManifest({
      mode: "full",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [
        {
          id: "opfs:docs/note.txt",
          kind: "opfs",
          path: "docs/note.txt",
          bytes: fileData.byteLength,
          sha256: hash,
          archivePath: "opfs/docs/note.txt",
        },
      ],
      extensionVersion: "2.0.0-rc.1",
    });

    const zipBytes = await createStreamingZipArchive([
      {
        archivePath: "manifest.json",
        data: new TextEncoder().encode(JSON.stringify(manifest)),
      },
      { archivePath: "opfs/docs/note.txt", data: fileData },
    ]);

    const imported = await importAndVerifySnapshotArchive(zipBytes);
    expect(imported.manifest.origin).toBe("http://localhost:4173");
    expect(
      new TextDecoder().decode(imported.files.get("opfs/docs/note.txt")),
    ).toBe("synthetic snapshot file payload");

    // Tampered file fails SHA-256 check
    const tamperedZip = await createStreamingZipArchive([
      {
        archivePath: "manifest.json",
        data: new TextEncoder().encode(JSON.stringify(manifest)),
      },
      {
        archivePath: "opfs/docs/note.txt",
        data: new TextEncoder().encode("TAMPERED CONTENT"),
      },
    ]);
    await expect(
      importAndVerifySnapshotArchive(tamperedZip),
    ).rejects.toMatchObject({ code: "ARCHIVE_UNSAFE" });
  });

  it("blocks path traversal and ZIP bombs in central directory precheck", () => {
    const traversalZip = zipSync({
      "../evil.txt": new Uint8Array([1, 2, 3]),
    });
    const traversalCheck = inspectZipCentralDirectory(traversalZip);
    expect(traversalCheck.ok).toBe(false);
    if (!traversalCheck.ok) {
      expect(traversalCheck.error.code).toBe("ARCHIVE_UNSAFE");
    }

    // Highly compressible zero buffer (ZIP bomb simulation: >100:1 ratio)
    const zeroPayload = new Uint8Array(2 * 1024 * 1024);
    const bombZip = zipSync({ "bomb.bin": zeroPayload }, { level: 9 });
    const bombCheck = inspectZipCentralDirectory(bombZip);
    expect(bombCheck.ok).toBe(false);
    if (!bombCheck.ok) {
      expect(bombCheck.error.code).toBe("ARCHIVE_UNSAFE");
    }
  });

  it("computes accurate snapshot diffs and refuses incompatible origins", () => {
    const before = createSnapshotManifest({
      mode: "metadata",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [
        {
          id: "1",
          kind: "opfs",
          path: "keep.txt",
          bytes: 100,
          sha256: "a".repeat(64),
        },
        {
          id: "2",
          kind: "opfs",
          path: "remove.txt",
          bytes: 200,
          sha256: "b".repeat(64),
        },
        {
          id: "3",
          kind: "opfs",
          path: "edit.txt",
          bytes: 50,
          sha256: "c".repeat(64),
        },
      ],
      extensionVersion: "2.0.0-rc.1",
    });

    const after = createSnapshotManifest({
      mode: "metadata",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [
        {
          id: "1",
          kind: "opfs",
          path: "keep.txt",
          bytes: 100,
          sha256: "a".repeat(64),
        },
        {
          id: "3",
          kind: "opfs",
          path: "edit.txt",
          bytes: 150,
          sha256: "d".repeat(64),
        },
        {
          id: "4",
          kind: "opfs",
          path: "added.txt",
          bytes: 300,
          sha256: "e".repeat(64),
        },
      ],
      extensionVersion: "2.0.0-rc.1",
    });

    const diff = diffSnapshots(before, after);
    expect(diff.compatible).toBe(true);
    expect(diff.addedCount).toBe(1);
    expect(diff.removedCount).toBe(1);
    expect(diff.modifiedCount).toBe(1);
    expect(diff.unchangedCount).toBe(1);
    expect(diff.netDeltaBytes).toBe(200); // +300 -200 +100

    const otherOrigin = createSnapshotManifest({
      mode: "metadata",
      origin: "http://localhost:4174",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [],
      extensionVersion: "2.0.0-rc.1",
    });
    expect(diffSnapshots(before, otherOrigin).compatible).toBe(false);
  });

  it("enforces safe restore conflict policies, origin matching, and non-restorable metadata blocking", () => {
    const full = createSnapshotManifest({
      mode: "full",
      origin: "http://localhost:4173",
      partition: "first-party",
      includedKinds: ["opfs"],
      entries: [
        {
          id: "opfs:a.txt",
          kind: "opfs",
          path: "a.txt",
          bytes: 50,
          archivePath: "opfs/a.txt",
          sha256: "a".repeat(64),
        },
      ],
      extensionVersion: "2.0.0-rc.1",
    });

    // Cross-origin blocked
    const crossOrigin = buildRestorePlan({
      manifest: full,
      targetOrigin: "http://localhost:4174",
      partition: "first-party",
      existingPaths: new Set(),
      conflictPolicy: "skip",
      protectedOrigins: [],
    });
    expect(crossOrigin.valid).toBe(false);

    // Protected origin blocks replace
    const protectedReplace = buildRestorePlan({
      manifest: full,
      targetOrigin: "http://localhost:4173",
      partition: "first-party",
      existingPaths: new Set(["opfs:a.txt"]),
      conflictPolicy: "replace",
      protectedOrigins: ["http://localhost:4173"],
    });
    expect(protectedReplace.valid).toBe(false);

    // Conflict rename works cleanly
    const renamePlan = buildRestorePlan({
      manifest: full,
      targetOrigin: "http://localhost:4173",
      partition: "first-party",
      existingPaths: new Set(["opfs:a.txt"]),
      conflictPolicy: "rename",
      protectedOrigins: [],
    });
    expect(renamePlan.valid).toBe(true);
    expect(renamePlan.atomicGuaranteed).toBe(false);
    expect(renamePlan.items[0]?.action).toBe("rename");
    expect(renamePlan.items[0]?.targetPath).toContain(".restored-");
  });
});
