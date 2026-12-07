# FrilDisk Architecture

## High-Level Data Flow

```
Popup / Dashboard / Side Panel / DevTools Panel
        │  (Typed FrilDiskRequest via chrome.runtime.sendMessage)
        ▼
Background Service Worker (entrypoints/background.ts)
        │  1. validateRuntimeSender(sender, chrome.runtime.id)
        │  2. Policy & scope guards (Protected Origins, partition, documentId)
        │  3. ScanCoordinator / CleanupEngine / RulesEngine / SnapshotEngine
        │
        ├──► Local Persistence (IndexedDB `frildisk-internal` v2 + chrome.storage.local)
        │      - Origin metadata registry (no paths, tokens, or incognito data)
        │      - Bounded history, cleanup logs, metadata snapshots, rules, activity samples
        │
        └──► Validated Document-Scoped Execution (chrome.scripting.executeScript)
               - Self-contained allowlisted functions in core/storage/adapters/page-bridge.ts
               - Re-verifies window.location.origin === expectedOrigin & window.top === window
               - Native browser APIs: navigator.storage, OPFS, IndexedDB, Cache Storage,
                 localStorage, sessionStorage, ServiceWorkerContainer, navigator.storageBuckets
```

## Module Boundaries (`core/`)

| Module | Responsibility |
|---|---|
| `core/storage/types.ts` | Canonical type system separating storage identity (`OriginIdentity`, `StorageKey`, `StoragePartitionState`) from execution context (`ExecutionContextRef`). |
| `core/storage/origin.ts` | Canonical HTTP(S) origin normalization, site grouping, restricted URL filtering, and origin-only redaction. |
| `core/storage/structured-clone.ts` | Structured-clone encoder/decoder (`Date`, `RegExp`, `Map`, `Set`, `BigInt`, `ArrayBuffer`, `TypedArray`, `Blob`, circular refs). |
| `core/storage/adapters/page-bridge.ts` | Self-contained document-scoped page bridge functions for measurement, inspection, and verified cleanup. |
| `core/storage/registry/registry.ts` | `StorageAdapterRegistry` supporting capability-checked measurement and `AbortSignal` cancellation. |
| `core/capabilities/matrix.ts` | Explicit capability table (`STORAGE_CAPABILITIES`) and runtime permission detection. |
| `core/measurement/normalize.ts` | Raw-to-canonical measurement normalization enforcing `unknown !== 0` and preventing quota double-counting. |
| `core/security/guard.ts` | Runtime sender guard, document/partition scope verification, core cleanup safety gate, secret/header redaction, path traversal sanitizer. |
| `core/discovery/scanner.ts` | `ScanCoordinator` managing current-tab, bounded-concurrency open-tab, and opt-in passive scanning with deduplication, cancellation, and staleness tracking. |
| `core/cleanup/engine.ts` | Guided `Plan → Review → Confirm → Revalidate → Execute → Verify → Report` cleanup pipeline. |
| `core/persistence/db.ts` & `settings.ts` | Native IndexedDB persistence (versioned v1 → v2 migrations, retention pruning) and `chrome.storage.local` settings. |
| `core/history/analytics.ts` | Daily/weekly trend aggregation, fastest-growing origin ranking, and sampled activity delta creation. |
| `core/inspection/sqlite-reader.ts` | Lazy-loaded, structurally read-only pure-TypeScript SQLite3 B-tree & record parser operating on immutable file copies with WAL consistency rejection. |
| `core/inspection/duplicates.ts` | On-demand size pre-filtered, bounded-concurrency SHA-256 duplicate content grouper. |
| `core/snapshot/` | Manifest schema validation, streaming `fflate` ZIP creation, central-directory security pre-checks, Snapshot Diff, and dry-run Selective Restore. |
| `core/automation/rules.ts` | Deterministic Storage Rules Engine (`notify`, `prepare-plan`, opt-in Cache Storage-only auto-cleanup). |
| `core/i18n/index.ts` | English (`en`), Korean (`ko`), and Japanese (`ja`) translations plus locale-aware binary (`KiB/MiB`) vs. decimal (`KB/MB`) formatting. |

## Shared Inspector Reuse

`ui/inspector/StorageInspectorApp.tsx` is a single React application mounted identically in:
1. **Dashboard** (`dashboard.html#inspector`)
2. **Chrome Side Panel** (`sidepanel.html`)
3. **Chrome DevTools Panel** (`devtools.html` → `devtools-panel.html`, pinned to `chrome.devtools.inspectedWindow.tabId`)
