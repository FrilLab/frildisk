# Testing & Quality Assurance

FrilDisk combines fast unit/security regression tests with real Chromium MV3 browser automation against a local synthetic multi-origin Storage Test Lab.

## Commands

```sh
pnpm lint            # Biome formatting & lint rules
pnpm typecheck       # WXT type generation + strict TypeScript (noUncheckedIndexedAccess, exactOptionalPropertyTypes)
pnpm test            # Vitest unit & security regression suite (28 tests across 5 files)
pnpm build           # Production Chrome MV3 build (.output/chrome-mv3)
pnpm zip             # Production Chrome Web Store ZIP (.output/frildisk-2.0.0-rc.1-chrome.zip)
pnpm audit:security  # pnpm high-severity dependency vulnerability audit
pnpm test:browser    # Real Chromium MV3 E2E suite via Playwright persistent context (16 assertions)
pnpm lab             # Manual interactive synthetic lab on :4173 & :4174
```

## Synthetic Storage Test Lab (`lab/`)

- Serves two distinct local origins (`http://localhost:4173`, `http://localhost:4174`) plus cross-site iframe origin (`http://127.0.0.1:4173/frame.html`).
- Generates real SQLite3 files via Node's `node:sqlite` (`sample.sqlite` in DELETE mode and `wal-sample.sqlite` + `-wal` sidecar in WAL mode).
- Seeds synthetic OPFS nested directories, 4 MiB large binary file, duplicate files, malformed JSON/SQLite, untrusted SVG with `<script>`, GGUF/ONNX/WASM binary headers, Worker-locked OPFS file (`createSyncAccessHandle`), IndexedDB structured-clone & Blob records, Cache Storage (with synthetic `Authorization` header and cross-origin opaque `no-cors` entry), Local/Session Storage (including synthetic sensitive JWT key), synthetic cookie (`frildisk_lab_session`), Service Worker, and Storage Bucket.
- Never uses real user accounts or production websites.

## Test Coverage Breakdown

| Suite | Scope | Status |
|---|---|---|
| `tests/origin.test.ts` | Canonical origin, ports, credentials rejection, site grouping, restricted URLs | Passed (5/5) |
| `tests/measurement-capabilities.test.ts` | Capability matrix, unknown vs. zero, no double-counting, opaque cache, staleness, registry | Passed (5/5) |
| `tests/security-cleanup.test.ts` | Sender guard, partition/document scope, protected origin core enforcement, risk ack, partial failure, redaction, path traversal | Passed (6/6) |
| `tests/snapshots-restore.test.ts` | Manifest validation, streaming ZIP round-trip, SHA-256 tamper rejection, path traversal & ZIP bomb blocking, diff, restore policies | Passed (5/5) |
| `tests/sqlite-duplicates-rules-history.test.ts` | Real SQLite3 parsing & WAL rejection, structured clone, duplicates, rules engine & deduplication, history retention & trends, en/ko/ja i18n | Passed (7/7) |
| `tests/e2e/chromium-extension.mjs` | Real Chromium MV3 unmodified prod build isolation + full multi-origin measurement, OPFS/IDB/Cache/WebStorage/PWA/Buckets/AI/Duplicates/SQLite UI/Cleanup+Cookie preservation/Navigation invalidation/Snapshot Restore/Rules | Passed (16/16) |
