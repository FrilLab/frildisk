# Testing & Quality Assurance

FrilDisk combines fast unit, security, lossless serialization, and bounded-memory streaming tests with real Chromium MV3 browser automation against a local synthetic multi-origin Storage Test Lab.

## Commands

```sh
pnpm lint            # Biome formatting & lint rules
pnpm typecheck       # WXT type generation + strict TypeScript (noUncheckedIndexedAccess, exactOptionalPropertyTypes)
pnpm audit:arch      # Unidirectional layer dependencies, circular imports, <=800-line ceiling & static security/codec invariants
pnpm test            # Vitest unit, security & streaming regression suite (48 tests across 8 files)
pnpm build           # Production Chrome MV3 build (.output/chrome-mv3)
pnpm zip             # Production Chrome Web Store ZIP (.output/frildisk-2.0.0-rc.3-chrome.zip)
pnpm audit:security  # pnpm high-severity dependency vulnerability audit
pnpm test:browser    # Real Chromium MV3 E2E suite via Playwright persistent context (23 assertions)
pnpm lab             # Manual interactive synthetic lab on :4173 & :4174
```

## Unmodified Production Build vs. Authorized Localhost Test Harness

Because headless Playwright Chromium cannot click Chrome's native toolbar `activeTab` button or OS `chrome.permissions.request()` grant/deny dialog without hanging, `tests/e2e/chromium-extension.mjs` explicitly separates two phases:

1. **Phase A — Unmodified Production Build (`PROD-UNMODIFIED`, 7 checks)**:
   - Loads `.output/chrome-mv3` with **zero modifications** to `manifest.json`.
   - Verifies manifest `version` (`1.99.3`), `version_name` (`2.0.0-rc.3`), zero mandatory `host_permissions`, no `<all_urls>`, no `wasm-unsafe-eval`, optional permissions ungranted by default, idempotent ungranted `chrome.permissions.remove()`, passive scanning remaining blocked on ungranted origins even when enabled in Settings, post-SW-restart fail-closed plan checks, runtime request schema validation, least-privilege isolation, and clean rendering of Popup, Side Panel, and DevTools Panel HTML.
2. **Phase B — Authorized Localhost Test Harness (`HARNESS-LOCALHOST`, 16 checks)**:
   - Copies `.output/chrome-mv3` into an isolated temp directory with localhost-only `host_permissions` (`http://localhost:4173/*`, `http://localhost:4174/*`) to exercise post-grant measurement, inspection, cleanup, document-bound OPFS sessions, complete pagination, lossless >256 KiB IndexedDB & multi-variant Cache Storage streaming backup + chunked restore, partial IndexedDB restore accounting, and rules execution against real Chromium APIs.

Interactive toolbar `activeTab` clicks, OS `chrome.permissions.request()` grant/deny prompts, and DevTools panel attachment remain part of the Manual Chrome QA Checklist in [release.md](release.md).

## Empirical Streaming & Transfer Measurements (Measured Separately)

| Measurement Category | Verified Size | Notes |
|---|---|---|
| Unit-test streaming ZIP writer (`streamZipToSink`) | **32 MiB & 128 MiB** | Backpressure + abort cleanup in Node Vitest |
| Unit-test incremental SHA-256 (`IncrementalSha256`) | **1,056 MiB (>1 GiB)** | Pure hashing throughput/memory bound — does **not** claim 1 GiB end-to-end browser ZIP backup |
| Real Chromium OPFS document-bound chunked download | **4 MiB (`4,194,304 B`)** | Verified via `START_OPFS_READ_SESSION` → 256 KiB chunks in Chromium 1255 |
| Real Chromium streaming snapshot export (`START_SNAPSHOT_EXPORT_SESSION`) | **1.39 MiB (`1,456,579 B`)** | Rich IndexedDB (>256 KiB Blob, ArrayBuffer, Float64Array, DataView, BigInt64Array, cycles/shared refs) + multi-variant Cache Storage |
| Real Chromium chunked restore (`START_RESTORE_STAGING` → `EXECUTE_RESTORE_PLAN`) | **1.39 MiB (`1,456,579 B`)** | Actual restored Chromium IndexedDB values & Cache variants verified bit-for-bit |
| Observed E2E runner memory | **RSS 165.2 MiB, Heap 61.1 MiB** | Node Playwright runner process after full 23-scenario suite |

## Test Coverage Breakdown

| Suite | Scope | Status |
|---|---|---|
| `tests/origin.test.ts` | Canonical origin, ports, credentials rejection, site grouping, restricted URLs | Passed (5/5) |
| `tests/measurement-capabilities.test.ts` | Capability matrix, unknown vs. zero, no double-counting, opaque cache, staleness, registry | Passed (5/5) |
| `tests/security-cleanup.test.ts` | Sender guard, partition/document scope, protected origin core enforcement, risk ack, partial failure, redaction, path traversal | Passed (6/6) |
| `tests/snapshots-restore.test.ts` | Manifest validation, streaming ZIP round-trip, SHA-256 tamper rejection, path traversal & ZIP bomb blocking, diff, restore policies | Passed (5/5) |
| `tests/sqlite-duplicates-rules-history.test.ts` | Real SQLite3 parsing & WAL rejection, structured clone preview, duplicates, rules engine & deduplication, history retention & trends, en/ko/ja i18n | Passed (7/7) |
| `tests/hardening-p0-regressions.test.ts` | Runtime request validator, cleanup TTL & single-use & pending IDB status, restore tamper/expiry/protected-skip/overwrite-ack, ZIP Local File Header mismatch & case-collision & live decompressed byte cap, strict rule origin/wildcard/per-origin dedupe/category growth, SQLite `WITHOUT ROWID` & UTF-16 & overflow-cycle detection | Passed (9/9) |
| `tests/rc3-data-integrity.test.ts` | Lossless >256 KiB IndexedDB codec (Blob, ArrayBuffer, Float64Array, DataView, Uint8ClampedArray, BigInt64Array, BigUint64Array, Map, Set, Date, cycles, shared refs, `__frildisk_sc__` collision, preview/unknown tag & ctor rejection), `rename` policy enforcement, shared `StorageMutationCoordinator`, OPFS traversal beyond 10,000 entries + budget/cancel honesty, Metadata URL query-param redaction | Passed (8/8) |
| `tests/streaming-large-files.test.ts` | Bounded-memory streaming ZIP writer at 32 MiB & 128 MiB with backpressure, abort cleanup, and bit-for-bit incremental SHA-256 across 1,056 MiB | Passed (3/3) |
| `tests/e2e/chromium-extension.mjs` | Real Chromium MV3: 7 unmodified-prod checks + 16 localhost-harness checks | Passed (23/23) |
