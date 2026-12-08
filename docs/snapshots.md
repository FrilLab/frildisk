# Snapshots, Comparison & Selective Restore

## Snapshot Modes

1. **Metadata Snapshot (JSON)**
   - Captures canonical origin, storage scope, entry paths (with sensitive Cache URL query parameters redacted), logical sizes, database/store structure, and timestamps.
   - `restorable: false` — **not a restorable backup**. Incognito snapshots are never persisted to normal IndexedDB history.
2. **Full Snapshot (End-to-End Streaming ZIP)**
   - Uses background-owned streaming export sessions (`START_SNAPSHOT_EXPORT_SESSION` → `NEXT_SNAPSHOT_EXPORT_CHUNK`) with pull-based 256 KiB backpressure into `streamZipToSink` targeting File System Access API writable file sinks (direct-to-disk where supported) or bounded Blob fallback (`128 MiB`).
   - **OPFS**: Complete paginated traversal (`traverseOpfsFiles`, verified beyond 10,000 entries without silent truncation), file size & `lastModified` consistency checks during streaming read, and `IncrementalSha256`.
   - **IndexedDB (Lossless v2 Backup Codec)**: Completely separated from read-only inspection preview serialization (`pageIdbExportRecordsBatch` + `pageIdbReadBinaryChunk`). Preserves exact types for all 11 TypedArrays (`Int8Array` through `BigUint64Array`, including `Uint8ClampedArray`), `DataView`, `ArrayBuffer`, `Blob`, `Date`, `RegExp`, nested `Map`/`Set`, cyclic & shared object graphs (`ref`), and user keys colliding with `__frildisk_sc__`. Binaries >64 KiB are streamed into dedicated archive sidecars (`indexeddb-blobs/...`) with verified SHA-256 digests. Sensitive records and unsupported host objects are explicitly recorded in `omittedEntries`.
   - **Cache Storage (Variant-Aware)**: Preserves `Request` headers (`Vary` identity), method, status (including null-body `204`/`205`/`304`), headers, and body. Explicitly omits opaque responses, `Vary: *`, Fetch-forbidden `Vary` request headers, sensitive headers, and sensitive query parameters by default rather than silently stripping headers.
   - **Honest Completeness**: Manifests declare `completeness: "complete" | "partial"`, structured `counts`, and explicit `omittedEntries`. `manifest.json` is emitted as the final ZIP entry containing verified SHA-256 digests and exact exported byte counts.

## Trusted Selective Restore Lifecycle

`Import → Validate → Inspect → Chunked Staging (Background-Owned) → Review → Confirm → Revalidate → Execute → Verify → Report`

- **Chunked Staging (`START_RESTORE_STAGING` → `APPEND_RESTORE_CHUNK` → `FINALIZE_RESTORE_PLAN`)**: Streams verified ZIP payloads to background staging in 256 KiB chunks with incremental SHA-256 verification and a `64 MiB` staging ceiling.
- **Conflict Policies (`supportsRenameConflictPolicy`)**:
  - `skip` (default): Live-checks target existence immediately before each write so post-plan files/records are never overwritten.
  - `rename`: Enabled **only** for OPFS and Local/Session Storage where collision-free rename semantics are safe. Explicitly disabled in both UI and core for IndexedDB and Cache Storage (never silently falls through to `replace`).
  - `replace`: Requires explicit overwrite risk acknowledgement; blocked on Protected Origins.
- **Pre-Write Schema & Payload Validation**:
  - Rejects unknown or preview serialization tags (`blob-truncated`, `arraybuffer-truncated`, `typedarray-truncated`, `truncated-depth`, `circular`, etc.) and unknown TypedArray constructors.
  - Validates IndexedDB `version`, `keyPath`, `autoIncrement`, `indexes`, inline `keyPath` vs. declared key, and payload destination identity before any mutation.
- **Accurate Per-Mutation Accounting**: Reports `restoredFiles`, `restoredRecords`, `restoredWebStorage`, `restoredCacheEntries`, `skippedCount`, `failedCount`, `unsupportedCount`, and `partialStores` so committed records are never concealed if a later record in the same store fails.
