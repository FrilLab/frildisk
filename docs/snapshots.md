# Snapshots, Comparison & Selective Restore

## Snapshot Modes

1. **Metadata Snapshot (JSON)**
   - Captures canonical origin, storage scope, entry paths, logical sizes, database/store structure, and timestamps.
   - `restorable: false` — **not a restorable backup**. Useful for auditing storage growth and before/after diffs without copying large files.
2. **Full Snapshot (Streaming ZIP)**
   - Packages explicitly selected OPFS files, Local/Session Storage entries, and IndexedDB structured-clone records into a versioned `manifest.json` (schema `1.0.0`) plus payload files with SHA-256 digests.
   - Generated via `fflate` streaming compression (`createStreamingZipArchive`) in bounded chunks.
   - **Cookies are always excluded** (`cookiesExcluded: true`). Exported app payloads may still contain embedded application tokens or sensitive data and must be stored securely.

## Snapshot Comparison (`diffSnapshots`)

- Compares two snapshots only when they share the same canonical origin and overlapping storage categories; refuses to infer changes across incompatible scopes.
- Reports added, removed, modified (by SHA-256 hash, byte size, or modification timestamp), and unchanged entries, preserving `Unknown` (`null`) byte deltas honestly.

## Selective Restore Pipeline

`Import → Validate → Inspect → Plan → Dry Run → Confirm → Execute → Verify → Report`

- Rejects Metadata Snapshots, mismatched origins, unknown/third-party partitions, path traversal, ZIP bombs, missing files, and SHA-256 mismatches.
- Conflict policies:
  - `skip` (default): Leaves existing entries untouched.
  - `rename`: Restores conflicting entries under a `.restored-<id>` suffix.
  - `replace`: Overwrites existing entries (blocked automatically on Protected Origins).
- **Explicit non-atomicity disclosure**: Browser storage APIs do not provide cross-store atomic transactions; partial failures are reported accurately rather than claiming rollback guarantees.
