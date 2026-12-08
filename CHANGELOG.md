# Changelog

All notable changes to FrilDisk are documented in this file.

## 2.0.0-rc.3 (Release Candidate — Lossless Serialization, End-to-End Streaming & Concurrency Hardening)

### P0-1 & P0-2: Lossless IndexedDB Backup & Strict Restore Conflict Policies
- Separated read-only inspection preview serialization (`core/storage/structured-clone-preview.ts`) from the strict lossless v2 backup codec (`core/storage/structured-clone.ts` + `core/storage/structured-clone-validate.ts` + `core/storage/adapters/indexeddb-backup.ts`).
- Large IndexedDB binaries (>64 KiB `Blob`, `ArrayBuffer`, `TypedArray`, `DataView`) are exported losslessly in 256 KiB chunks to dedicated binary archive sidecar entries (`indexeddb-blobs/...`) with SHA-256 verification and re-staged in chunks on restore — never truncated to preview stubs.
- Added exact round-trip preservation for all 11 TypedArray constructors (`Int8Array` through `BigUint64Array` including `Uint8ClampedArray`), `DataView`, `Date`, `RegExp`, nested `Map`/`Set`, cyclic & shared references (`ref`), and user keys colliding with `__frildisk_sc__`; rejected preview/unknown tags and unknown TypedArray constructors fail-closed.
- Disabled `rename` conflict policy for IndexedDB and Cache Storage in both UI and core (`supportsRenameConflictPolicy` + explicit rejection in `pageIdbMutate` / `pageCachePutEntry`) so `rename` never behaves as `replace`.
- Added full IndexedDB schema validation (`version`, `keyPath`, `autoIncrement`, `indexes`), inline `keyPath` vs. key verification, payload destination identity checks, and per-mutation restore accounting (`restoredFiles`, `restoredRecords`, `restoredWebStorage`, `restoredCacheEntries`, `unsupportedCount`, `partialStores`).

### P0-3 through P0-7: Shared Mutation Coordinator, End-to-End Streaming, Complete Traversal & Cache Variants
- Added `StorageMutationCoordinator` (`background/services/mutation-coordinator.ts`) sharing canonical `(origin, partition)` locks across Cleanup, Restore, Inspector mutations, auto-cache-cleanup rules, and Snapshot exports, plus `ruleRevision` tracking to prevent concurrent rule deletion/modification races.
- Implemented true pull-based end-to-end streaming snapshot export (`START_SNAPSHOT_EXPORT_SESSION` → `NEXT_SNAPSHOT_EXPORT_CHUNK` → `streamZipToSink` + File System Access API sink / bounded Blob fallback), chunked restore staging (`START_RESTORE_STAGING` → `APPEND_RESTORE_CHUNK` → `FINALIZE_RESTORE_PLAN`), and document-bound OPFS read sessions (`START_OPFS_READ_SESSION` → `READ_OPFS_SESSION_CHUNK`).
- Replaced capped OPFS traversal with `traverseOpfsFiles` returning explicit `OpfsTraversalResult` (`complete`, `nextOffset`, `truncatedReason`, `omittedEntries`), verified beyond 10,000 entries.
- Enforced mandatory `documentId` pinning (no `frameIds: [0]` fallback) for all destructive operations and document-bound sessions, plus UI-pinned Inspector mutation context (`RESOLVE_INSPECTOR_CONTEXT`) failing closed on same-origin reload.
- Hardened Cache Storage export/restore (`core/storage/adapters/cache-storage.ts`) to preserve `Request` headers (`Vary` identity) and null-body statuses (`204`/`205`/`304`), and explicitly omit entries with `Vary: *`, Fetch-forbidden `Vary` headers, sensitive headers, or sensitive query parameters by default rather than silently stripping headers.
- P1 fixes: incognito snapshot persistence isolation, Metadata Snapshot sensitive query-param redaction, 32 MiB SQLite OPFS preflight cap, OPFS duplicate file-consistency recheck, and extended `pnpm audit:arch` (failing on >800 lines, static security checks, and backup-codec separation).
- Bumped Chrome MV3 manifest numeric version to `1.99.3` (`version_name: "2.0.0-rc.3"`). Verified with **48/48 Vitest tests** (8 suites) and **23/23 real Chromium MV3 E2E checks** (7 unmodified-prod + 16 localhost-harness).

## 2.0.0-rc.2 (Release Candidate — Security, Data Integrity & Architecture Hardening)

### P0 Security & Unified Privileged Execution Boundary
- Added runtime request schema validation (`core/security/request-validator.ts`) covering every `FrilDiskRequest` message type at the MV3 service worker boundary.
- Consolidated all page-context execution behind `background/services/execution-context.ts` (`ExecutionContextService`) with operation classes (`read-only`, `export`, `destructive`), `chrome.scripting.executeScript` `documentIds` pinning when available, fresh permission/protected-origin/partition checks, and operation concurrency locks (`background/services/operation-registry.ts`).
- Replaced client-supplied restore plans with background-owned, expiring, single-use trusted restore plans (`PREPARE_RESTORE_PLAN` → `EXECUTE_RESTORE_PLAN`) with SHA-256 verification before write, live conflict revalidation across OPFS, Web Storage, Cache Storage, and record-level IndexedDB (plus DB version and `keyPath` validation), and consistent Protected Origin blocking for all writes.

### P0 Snapshot Completeness, Real Streaming & Resource Safety
- Removed 500-file OPFS and 100-record IndexedDB truncation caps with full paginated traversal; added full Cache Storage export and semantic restore for non-opaque entries.
- Excluded sensitive Local/Session Storage keys from snapshots by default (`includeSensitive` opt-in), and added honest `completeness: "complete" | "partial"` plus structured `omittedEntries` and `counts` in `manifest.json`.
- Implemented pure-TypeScript FIPS 180-4 incremental hashing (`core/security/sha256.ts`), true streaming ZIP output (`core/snapshot/zip-writer.ts`) with File System Access API sink support and bounded backpressure, and hardened async streaming ZIP import (`core/snapshot/archive.ts`) validating both Central Directory and Local File Headers plus live decompressed byte caps.
- Verified bounded-memory streaming with automated tests at 32 MiB, 128 MiB, and >1 GiB (1,056 MiB incremental SHA-256).

### P0 Rules Engine, Safe Cleanup & SQLite Hardening
- Fixed Storage Rules Engine origin validation (rejects invalid patterns instead of falling back to `*`), disallowed wildcard `*` for `auto-cache-cleanup`, added independent per-origin deduplication (`lastDedupeByOrigin`), category-specific growth tracking, single-flight execution locks, honest `skipped-permission` reporting when notifications are ungranted, and reviewable pending plans in UI.
- Hardened Safe Cleanup Engine with plan TTL expiration, single-use consumption, separated `estimatedUsageDeltaBytes`, `logicalRemovedBytes`, and `physicalDiskRecovery: "unknown"`, and honest `pending` / `pendingBrowserDeletion` reporting for blocked IndexedDB deletions.
- Omitted raw sensitive Web Storage values over IPC unless explicitly revealed; added `WITHOUT ROWID`, virtual table, and overflow-page cycle detection to `core/inspection/sqlite-reader.ts`.

### P0 Architecture Decomposition & Release Versioning
- Decomposed oversized modules: `page-bridge.ts` (2,695 lines → deleted, split into 8 focused `core/storage/adapters/` modules), `entrypoints/background.ts` (1,688 → 99 lines), `ui/inspector/StorageInspectorApp.tsx` (1,927 → 230 lines + 6 feature panels), `entrypoints/dashboard/main.tsx` (1,054 → 7 lines + `ui/dashboard/`).
- Added `pnpm audit:arch` (`scripts/arch-audit.mjs`) enforcing unidirectional layer dependencies, zero circular imports, and file-size budgets in CI.
- Updated Chrome MV3 numeric manifest `version` to `1.99.2` with `version_name: "2.0.0-rc.2"` so future final `2.0.0` Chrome Web Store submission is strictly increasing.
- Expanded automated verification to 40 Vitest tests (7 suites) and 20 real Chromium MV3 E2E tests (6 unmodified production-manifest + 14 localhost harness).

## 2.0.0-rc.1 (Release Candidate)

### Phase 0 — Foundation & Storage Core
- Implemented unified Storage Adapter architecture, canonical origin normalization (`scheme + host + port`), separate storage identity and execution context (`tabId`, `frameId`, `documentId`, `partition`), explicit capability matrix, and structured error codes.
- Added runtime sender validation, document/partition scope verification, sensitive key/header redaction, and path-traversal protection in `core/security/guard.ts`.
- Expanded Storage Test Lab (`lab/`) with multi-origin servers (`:4173`, `:4174`, `127.0.0.1` cross-site iframe), OPFS nested/locked/large/duplicate/malformed/untrusted SVG files, real SQLite3 (DELETE & WAL) fixtures, IndexedDB structured clone & Blob records, Cache Storage (including opaque & sensitive header responses), Service Worker, and Storage Buckets.

### Phase 1 — Browser Disk Manager
- Added current-tab, open-tabs (bounded concurrency & cancellation), and opt-in passive scanning with duplicate-scan prevention, navigation staleness, and incognito isolation.
- Built compact Popup and full-page Dashboard with squarified SVG Treemap + accessible list view, domain grouping, filters, sorting, multi-select, light/dark/system themes, and full English/Korean/Japanese (`en`, `ko`, `ja`) localization.
- Implemented Safe Cleanup Engine (`Discover → Select → Plan → Review → Confirm → Revalidate → Execute → Verify → Report`) with Cache Cleanup, Selective Cleanup, and Site Reset, core-enforced Protected Origins, cookie preservation, and automatic plan invalidation on navigation/permission revocation.
- Added bounded local IndexedDB persistence (`frildisk-internal` v2 with migrations) for measurement history, growth charts, cleanup logs, and sampled activity monitoring.

### Phase 2 — Shared Developer Inspector
- Built unified `StorageInspectorApp` shared across Dashboard, Chrome Side Panel, and DevTools Panel.
- Added OPFS Explorer (lazy traversal, bounded inert Text/JSON/Image/Hex previews, SHA-256 hashing, chunked file download, streaming ZIP folder export, explicit delete).
- Added IndexedDB Inspector (no DB auto-creation, structured-clone encoding, paginated cursor reads, sensitive masking, explicit edits/deletes), Cache Storage Inspector (header redaction, honest opaque entries), Local/Session Storage Inspector, PWA & Storage Buckets Inspector, Local AI Artifact Explorer (header-verified GGUF/ONNX/WASM/SafeTensors), and lazy-loaded structurally read-only SQLite3 B-tree Inspector with WAL consistency rejection.

### Phase 3 — Snapshots, Automation & QA
- Added Metadata (JSON, non-restorable) and Full (streaming ZIP, SHA-256 verified) Snapshots with central-directory ZIP bomb and path-traversal defenses, Snapshot Diff comparison, and dry-run Selective Restore (`skip`/`rename`/`replace`).
- Added Storage Rules Engine (`notify`, `prepare-plan`, opt-in Cache Storage-only cleanup) with optional `alarms`/`notifications` permissions, alert deduplication, stale skipping, and execution history.
- Added on-demand OPFS Duplicate Detection (size pre-filtered, bounded SHA-256 hashing, cancellable, no auto-delete).
- Verified with 28 Vitest unit/security tests and 16 real Chromium MV3 Playwright E2E tests.

## 0.1.0 (Initial Foundation)

- Initial WXT + React + TypeScript MV3 scaffold, OSS governance files, and SHA-pinned CI/CodeQL workflows.
