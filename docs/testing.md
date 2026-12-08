# Testing & Quality Assurance

FrilDisk combines fast unit, security, and bounded-memory streaming tests with real Chromium MV3 browser automation against a local synthetic multi-origin Storage Test Lab.

## Commands

```sh
pnpm lint            # Biome formatting & lint rules
pnpm typecheck       # WXT type generation + strict TypeScript (noUncheckedIndexedAccess, exactOptionalPropertyTypes)
pnpm audit:arch      # Unidirectional layer dependencies, circular imports, and file-size budgets
pnpm test            # Vitest unit, security & streaming regression suite (40 tests across 7 files)
pnpm build           # Production Chrome MV3 build (.output/chrome-mv3)
pnpm zip             # Production Chrome Web Store ZIP (.output/frildisk-2.0.0-rc.2-chrome.zip)
pnpm audit:security  # pnpm high-severity dependency vulnerability audit
pnpm test:browser    # Real Chromium MV3 E2E suite via Playwright persistent context (20 assertions)
pnpm lab             # Manual interactive synthetic lab on :4173 & :4174
```

## Synthetic Storage Test Lab (`lab/`)

- Serves two distinct local origins (`http://localhost:4173`, `http://localhost:4174`) plus cross-site iframe origin (`http://127.0.0.1:4173/frame.html`).
- Generates real SQLite3 files via Node's `node:sqlite` (`sample.sqlite` in DELETE mode and `wal-sample.sqlite` + `-wal` sidecar in WAL mode).
- Seeds synthetic OPFS nested directories, 4 MiB large binary file, >500-file pagination fixtures, duplicate files, malformed JSON/SQLite, untrusted SVG with `<script>`, GGUF/ONNX/WASM binary headers, Worker-locked OPFS file (`createSyncAccessHandle`), IndexedDB structured-clone & Blob records (>130-record cursor pagination fixtures), Cache Storage (with synthetic `Authorization` header and cross-origin opaque `no-cors` entry), Local/Session Storage (including synthetic sensitive JWT key), synthetic cookie (`frildisk_lab_session`), Service Worker, and Storage Bucket.
- Never uses real user accounts or production websites.

## Unmodified Production Build vs. Authorized Localhost Test Harness

Because headless Playwright Chromium cannot click Chrome's native toolbar `activeTab` or OS `chrome.permissions.request()` prompt, `tests/e2e/chromium-extension.mjs` explicitly separates two phases:

1. **Phase A — Unmodified Production Build (`PROD-UNMODIFIED`, 6 checks)**:
   - Loads `.output/chrome-mv3` with **zero modifications** to `manifest.json`.
   - Verifies manifest `version` (`1.99.2`), `version_name` (`2.0.0-rc.2`), zero mandatory `host_permissions`, no `<all_urls>`, no `wasm-unsafe-eval`, optional permissions ungranted by default, runtime request schema validation rejecting malformed/unknown requests, least-privilege isolation (no ungranted tab URL access), and clean rendering of Popup, Side Panel, and DevTools Panel HTML.
2. **Phase B — Authorized Localhost Test Harness (`HARNESS-LOCALHOST`, 14 checks)**:
   - Copies `.output/chrome-mv3` into an isolated temp directory with localhost-only `host_permissions` (`http://localhost:4173/*`, `http://localhost:4174/*`) to exercise post-grant measurement, inspection, cleanup, pagination, trusted restore, and rules execution against real Chromium APIs.

Interactive toolbar `activeTab` clicks and `chrome.permissions.request()`/`remove()` dialogs remain part of the Manual Chrome QA Checklist in [release.md](release.md).

## Test Coverage Breakdown

| Suite | Scope | Status |
|---|---|---|
| `tests/origin.test.ts` | Canonical origin, ports, credentials rejection, site grouping, restricted URLs | Passed (5/5) |
| `tests/measurement-capabilities.test.ts` | Capability matrix, unknown vs. zero, no double-counting, opaque cache, staleness, registry | Passed (5/5) |
| `tests/security-cleanup.test.ts` | Sender guard, partition/document scope, protected origin core enforcement, risk ack, partial failure, redaction, path traversal | Passed (6/6) |
| `tests/snapshots-restore.test.ts` | Manifest validation, streaming ZIP round-trip, SHA-256 tamper rejection, path traversal & ZIP bomb blocking, diff, restore policies | Passed (5/5) |
| `tests/sqlite-duplicates-rules-history.test.ts` | Real SQLite3 parsing & WAL rejection, structured clone, duplicates, rules engine & deduplication, history retention & trends, en/ko/ja i18n | Passed (7/7) |
| `tests/hardening-p0-regressions.test.ts` | Runtime request validator, cleanup TTL & single-use & pending IDB status, restore tamper/expiry/protected-skip/overwrite-ack, ZIP Local File Header mismatch & case-collision & live decompressed byte cap, strict rule origin/wildcard/per-origin dedupe/category growth, SQLite `WITHOUT ROWID` & UTF-16 & overflow-cycle detection | Passed (9/9) |
| `tests/streaming-large-files.test.ts` | Bounded-memory streaming ZIP writer at 32 MiB & 128 MiB with backpressure, abort cleanup, and bit-for-bit incremental SHA-256 across >1 GiB (1,056 MiB) | Passed (3/3) |
| `tests/e2e/chromium-extension.mjs` | Real Chromium MV3: 6 unmodified-prod checks + 14 localhost-harness checks (multi-origin scan, OPFS/IDB/Cache/WebStorage sensitive IPC omission, PWA/Buckets/AI/Duplicates, live SQLite UI & WAL rejection, risk-ack & single-use cleanup + cookie preservation, same-origin reload `documentId` invalidation, >500 OPFS & >100 IDB & Cache snapshot pagination, trusted restore tamper/post-plan skip/single-use/protected/reload, rules validation & honest `skipped-permission` & `prepare-plan`) | Passed (20/20) |
