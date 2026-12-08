# FrilDisk Security Model

## Trust Boundaries

1. **Extension UI ↔ Background Service Worker**
   - Every `chrome.runtime.onMessage` request passes through `validateRuntimeSender(sender, chrome.runtime.id)` followed by runtime schema validation in `validateRuntimeRequest(rawMessage)` (`core/security/request-validator.ts`).
   - Messages from websites, content scripts, other extensions, or malformed/unknown request payloads are rejected fail-closed (`INVALID_SENDER` / `MALFORMED_DATA`).
2. **Unified Privileged Execution Boundary (`background/services/execution-context.ts`)**
   - All scanning, inspection, export, cleanup, restore, and automation execution shares one `ExecutionContextService` with explicit operation classes: `read-only`, `export`, and `destructive`.
   - Before injection, FrilDisk verifies live tab identity, canonical origin, host permission, incognito scope, partition state, and Protected Origin policy (for destructive classes).
   - `chrome.scripting.executeScript` binds execution to `target: { tabId, documentIds: [documentId] }` and **never** falls back to `frameIds: [0]` for destructive operations or document-bound sessions (`requirePinnedDocument: true`).
   - Inspector mutations bind to the originally inspected document (`RESOLVE_INSPECTOR_CONTEXT` → `pinnedContext`) so same-origin reload between review and confirmation fails closed (`STALE_DOCUMENT`).
   - Only compiled, allowlisted, self-contained TypeScript functions under `core/storage/adapters/` are injected. Every function re-checks `window.location.origin === expectedOrigin`, and every mutating function additionally enforces `window.top === window` (`AMBIGUOUS_PARTITION`).
   - No `eval`, `new Function`, or arbitrary string execution bridge exists anywhere in FrilDisk.
3. **Protected Origin Core Policy & Operation Lifecycle**
   - Protected origins are enforced in `core/security/guard.ts`, `core/snapshot/restore.ts`, and `ExecutionContextService` — covering cleanup plans, OPFS/IDB/Cache/WebStorage mutations, **all** restore writes (`skip`, `rename`, and `replace`), and storage rules.
   - Cleanup, Restore, Inspector mutations, auto-cache-cleanup rules, and Snapshot Exports share one `StorageMutationCoordinator` (`background/services/mutation-coordinator.ts`) keyed by `${canonicalOrigin}|${partition}` with deterministic release and monotonic rule-revision race detection. Note: extension locks coordinate extension-owned operations only; browser APIs do not allow extensions to block concurrent writes initiated by the web page itself.
   - Tab navigation/reload (`chrome.tabs.onUpdated`), tab closure (`chrome.tabs.onRemoved`), permission removal (`chrome.permissions.onRemoved`), and Protected Origin updates eagerly invalidate staged cleanup and restore plans.
4. **Trusted Restore Lifecycle (`PREPARE_RESTORE_PLAN` → `EXECUTE_RESTORE_PLAN`)**
   - Restore plans and verified payloads are owned by the background service worker, never trusted from UI-returned plan objects.
   - Every staged payload's SHA-256 digest is verified against `manifest.json` during preparation and re-verified before write.
   - Live conflict revalidation runs immediately before each OPFS, Web Storage, Cache Storage, and IndexedDB record write (checking live file/key existence, DB version, and `keyPath`), preserving files created between plan and execution under `skip`.
5. **Untrusted Content Isolation**
   - All inspected HTML, SVG, JavaScript, JSON, binary, SQLite, and AI model files render via React text escaping (`dangerouslySetInnerHTML` is unused in FrilDisk source).
   - `.svg` files are forced to inert text previews so embedded `<script>` tags never execute (verified in Chromium E2E).
   - SQLite inspection uses a pure-TypeScript B-tree parser on an immutable copy (`core/inspection/sqlite-reader.ts`), eliminating WASM attack surfaces, SQL execution, and `'wasm-unsafe-eval'` CSP relaxations.
6. **Sensitive Data & Incognito Hygiene**
   - Default Web Storage listings (`revealSensitive: false`) omit raw `value` over IPC for sensitive keys; raw values are fetched only on explicit user opt-in.
   - Full Snapshots exclude sensitive Web Storage keys by default (`sensitive-excluded-by-default` in `omittedEntries`) unless the user explicitly enables `includeSensitive`.
   - Incognito tab measurements and cleanup logs are excluded from normal persisted IndexedDB history and skipped by passive scanning.
7. **Hardened Snapshot Archive Import**
   - `inspectZipCentralDirectory()` validates both **Central Directory** headers and **Local File Headers** (detecting header/CD size and filename mismatches), blocks path traversal, case-colliding duplicate entries, entry-count floods (`>5,000`), single-entry limits (`>64 MiB`), total uncompressed limits (`>256 MiB`), and high compression ratios (`>100:1`).
   - Async streaming decompression (`Unzip` + `AsyncUnzipInflate`) enforces live actual decompressed byte ceilings per entry and in total, even if headers lie about uncompressed sizes.

## Content Security Policy

```json
"content_security_policy": {
  "extension_pages": "script-src 'self'; object-src 'none'"
}
```
