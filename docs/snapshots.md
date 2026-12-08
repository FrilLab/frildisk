# Snapshots, Comparison & Selective Restore

## Snapshot Modes

1. **Metadata Snapshot (JSON)**
   - Captures canonical origin, storage scope, entry paths, logical sizes, database/store structure, and timestamps.
   - `restorable: false` — **not a restorable backup**. Useful for auditing storage growth and before/after diffs without copying large files.
2. **Full Snapshot (Streaming ZIP)**
   - Packages explicitly selected OPFS files (full paginated traversal, verified with >500 files), IndexedDB structured-clone records (full cursor pagination, verified with >100 records), non-opaque Cache Storage entries (status, headers, body), and Local/Session Storage entries into a versioned `manifest.json` (schema `1.0.0`) plus payload files with SHA-256 digests.
   - Generated via `streamZipToSink` (`core/snapshot/zip-writer.ts`) with File System Access API streaming sink support (direct-to-disk where supported) and chunked Blob fallback with bounded backpressure.
   - **Honest Completeness**: Manifests declare `completeness: "complete" | "partial"`, structured `counts`, and explicit `omittedEntries` (e.g., `sensitive-excluded-by-default`, `opaque-response-unreadable`, `budget-exceeded`, `read-failed`). A manifest with any omissions can never claim `completeness: "complete"`.
   - **Sensitive Data Hygiene**: **Cookies are always excluded** (`cookiesExcluded: true`), and sensitive Local/Session Storage keys are excluded by default unless the user explicitly enables `includeSensitive`. Exported app payloads may still contain embedded application tokens and must be stored securely.

## Snapshot Comparison (`diffSnapshots`)

- Compares two snapshots only when they share the same canonical origin and overlapping storage categories; refuses to infer changes across incompatible scopes.
- Reports added, removed, modified (by SHA-256 hash, byte size, or modification timestamp), and unchanged entries, preserving `Unknown` (`null`) byte deltas honestly.

## Trusted Selective Restore Lifecycle

`Import → Validate → Inspect → Plan (Background-Owned) → Review → Confirm → Revalidate → Execute → Verify → Report`

- **Hardened Archive Validation**: `importAndVerifySnapshotFile` checks `File.size` before reading, validates both Central Directory and Local File Headers (blocking path traversal, case-colliding duplicates, header/CD mismatches, and ZIP bombs), enforces live actual decompressed byte ceilings during async streaming inflate, and verifies every entry's SHA-256 digest.
- **Background-Owned Restore Plans (`PREPARE_RESTORE_PLAN` → `EXECUTE_RESTORE_PLAN`)**:
  - Plans carry unique IDs, a 15-minute TTL, single-use consumption, immutable target scope/conflict policy, and binding to the verified `origin`, `tabId`, `frameId`, `documentId`, and `partition`.
  - Protected Origins block **all** restore writes (`skip`, `rename`, and `replace`) at both plan and execution time.
  - Navigation, same-origin reload, tab closure, permission revocation, or Protected Origin changes invalidate pending plans immediately.
- **Live Conflict Revalidation**:
  - `skip` (default): Re-checks live target existence immediately before each write (OPFS file, Web Storage key, Cache Storage URL, IndexedDB record key) so newly created post-plan entries are never overwritten.
  - `rename`: Restores conflicting OPFS/Web Storage entries under a `.restored-<id>` suffix.
  - `replace`: Overwrites existing entries (requires explicit overwrite risk acknowledgement; blocked on Protected Origins).
  - IndexedDB restore verifies database existence, version, and object store `keyPath` before writing records.
- **Explicit Non-Atomicity Disclosure**: Browser storage APIs do not provide cross-store atomic transactions; partial failures are reported accurately rather than claiming rollback guarantees.
