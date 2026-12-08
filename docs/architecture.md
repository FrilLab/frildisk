# FrilDisk Architecture

## High-Level Data Flow

```
Popup / Dashboard / Side Panel / DevTools Panel (entrypoints/ + ui/)
        │  (Typed FrilDiskRequest via chrome.runtime.sendMessage)
        ▼
Thin MV3 Bootstrap (entrypoints/background.ts) → Router (background/router.ts)
        │  1. validateRuntimeSender(sender, chrome.runtime.id)
        │  2. validateRuntimeRequest(rawMessage)  [runtime schema validation]
        │  3. Feature Handlers (background/handlers/{scan,settings,inspection,cleanup,snapshots,restore,rules}.ts)
        │  4. Shared Services:
        │       - ExecutionContextService (background/services/execution-context.ts)
        │       - OperationRegistry (background/services/operation-registry.ts)
        │       - PermissionService (background/services/permission-service.ts)
        │
        ├──► Local Persistence (IndexedDB `frildisk-internal` v2 + chrome.storage.local)
        │      - Origin metadata registry (no paths, tokens, or incognito data)
        │      - Bounded history, cleanup logs, metadata snapshots, rules, activity samples
        │
        └──► Validated Document-Scoped Execution (chrome.scripting.executeScript)
               - Pinned to documentIds when available; never falls back across navigation/reload
               - Self-contained allowlisted functions in core/storage/adapters/*.ts
               - Re-verifies window.location.origin === expectedOrigin & window.top === window
               - Native browser APIs: navigator.storage, OPFS, IndexedDB, Cache Storage,
                 localStorage, sessionStorage, ServiceWorkerContainer, navigator.storageBuckets
```

## Unidirectional Dependency Layers

Enforced automatically in CI via `pnpm audit:arch` (`scripts/arch-audit.mjs`):

```
entrypoints/  ──►  ui/          ──►  core/
entrypoints/  ──►  background/  ──►  core/
```

- `core/` MUST NOT import from `ui/`, `background/`, or `entrypoints/`.
- `ui/` MUST NOT import from `background/` or `entrypoints/`.
- `background/` MUST NOT import from `ui/` or `entrypoints/`.
- Zero circular dependencies across all source modules.

## Directory Structure

| Layer / Directory | Responsibility |
|---|---|
| `entrypoints/` | Thin WXT MV3 entrypoints (`background.ts` 99 lines, `dashboard/main.tsx` 7 lines, `popup/`, `sidepanel/`, `devtools/`, `devtools-panel/`). |
| `background/router.ts` | Single runtime message entrypoint enforcing sender validation and runtime request schema validation. |
| `background/services/` | `execution-context.ts` (unified privileged execution boundary with `documentIds` pinning), `operation-registry.ts` (single-use plan consumption, TTLs, locks, cancellation), `permission-service.ts`. |
| `background/handlers/` | Feature-scoped handlers: `scan.ts`, `settings.ts`, `inspection.ts`, `cleanup.ts`, `snapshots.ts`, `restore.ts`, `rules.ts`. |
| `core/storage/adapters/` | 8 focused, self-contained `executeScript` modules (`types.ts`, `measure.ts`, `cleanup.ts`, `opfs.ts`, `indexeddb.ts`, `indexeddb-mutate.ts`, `cache-storage.ts`, `web-storage.ts`, `pwa-ai-buckets.ts`). |
| `core/security/` | `guard.ts` (sender, document/partition scope, cleanup safety, redaction, path sanitization), `request-validator.ts` (runtime schema validation), `sha256.ts` (FIPS 180-4 streaming `IncrementalSha256`). |
| `core/snapshot/` | `manifest.ts` (completeness & omitted entries), `zip-writer.ts` (streaming ZIP writer & File System Access API sink), `archive.ts` (Central Directory + Local File Header verification & live streaming byte caps), `diff.ts`, `restore.ts` (trusted restore planning & revalidation). |
| `core/cleanup/engine.ts` | Guided `Plan → Review → Confirm → Revalidate → Execute → Verify → Report` cleanup pipeline with TTL, single-use plans, logical vs. estimated deltas, and `pending` IndexedDB tracking. |
| `core/automation/rules.ts` | Deterministic Storage Rules Engine with strict origin validation, per-origin deduplication, and safe auto-cleanup constraints. |
| `core/inspection/` | Lazy-loaded pure-TypeScript SQLite3 B-tree reader (`sqlite-reader.ts`, with WAL, `WITHOUT ROWID`, virtual table, and overflow-cycle checks) and duplicate detector (`duplicates.ts`). |
| `ui/dashboard/` | `DashboardApp.tsx` shell + 6 views in `ui/dashboard/views/` (`OverviewView`, `SitesView`, `HistoryView`, `SnapshotsView`, `RulesView`, `SettingsView`). |
| `ui/inspector/` | Shared `StorageInspectorApp.tsx` shell + `SqlitePanel.tsx` + 6 feature panels in `ui/inspector/features/` (`OpfsExplorerPanel`, `IndexedDbPanel`, `CacheStoragePanel`, `WebStoragePanel`, `PwaBucketsPanel`, `AiDuplicatesPanel`). |

## Shared Inspector Reuse

`ui/inspector/StorageInspectorApp.tsx` is a single React application mounted identically in:
1. **Dashboard** (`dashboard.html#inspector`)
2. **Chrome Side Panel** (`sidepanel.html`)
3. **Chrome DevTools Panel** (`devtools.html` → `devtools-panel.html`, pinned to `chrome.devtools.inspectedWindow.tabId`)
