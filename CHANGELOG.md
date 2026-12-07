# Changelog

All notable changes to FrilDisk are documented in this file.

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
