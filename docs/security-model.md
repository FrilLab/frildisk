# FrilDisk Security Model

## Trust Boundaries

1. **Extension UI ↔ Background Service Worker**
   - Every `chrome.runtime.onMessage` request passes through `validateRuntimeSender(sender, chrome.runtime.id)`.
   - Messages from websites, content scripts, or other extensions are rejected (`INVALID_SENDER`).
2. **Background Service Worker ↔ Target Web Document**
   - No arbitrary string execution bridge (`eval`, `new Function`, or user-provided code) exists anywhere in FrilDisk.
   - Only compiled, allowlisted, self-contained TypeScript functions in `core/storage/adapters/page-bridge.ts` are executed via `chrome.scripting.executeScript`.
   - Every page-bridge function re-checks `window.location.origin === expectedOrigin` before any read or write.
   - Every mutating function additionally checks `window.top === window` so ambiguous or third-party partitioned frames fail closed (`AMBIGUOUS_PARTITION`).
3. **Protected Origin Core Policy**
   - Protected origins are enforced inside `validateCleanupSafety()` and `entrypoints/background.ts` (for cleanup plans, OPFS/IDB/Cache/WebStorage deletions, restore overwrites, and storage rules) — never merely disabled in the UI.
4. **Cleanup Plan Invalidation**
   - Cleanup plans bind `origin`, `tabId`, `frameId`, `documentId`, and `partition`.
   - Tab navigation (`chrome.tabs.onUpdated`), tab closure (`chrome.tabs.onRemoved`), permission removal (`chrome.permissions.onRemoved`), or adding the origin to Protected Origins automatically invalidates pending plans.
5. **Untrusted Content Isolation**
   - All inspected HTML, SVG, JavaScript, JSON, binary, SQLite, and AI model files are rendered as inert text/hex data via React text escaping — never injected as raw HTML (`dangerouslySetInnerHTML` is unused).
   - Raster image previews (`.png`, `.jpg`, `.webp`, `.gif`) render via `<img>` with Blob URLs that are revoked immediately on unmount; `.svg` files are explicitly treated as inert source text so embedded `<script>` tags never execute (verified in Chromium E2E).
   - SQLite inspection uses a pure-TypeScript B-tree parser on an immutable copy (`core/inspection/sqlite-reader.ts`), eliminating WASM attack surfaces, SQL injection, PRAGMA/extension execution, and `'wasm-unsafe-eval'` CSP relaxations.
6. **Sensitive Data & Incognito Hygiene**
   - Keys matching credential patterns (`token`, `auth`, `session`, `secret`, `password`, `jwt`, `bearer`, `api_key`, `cookie`, `csrf`) and sensitive HTTP headers (`Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`) are masked by default.
   - Incognito tab measurements and cleanup logs are excluded from normal persisted IndexedDB history and skipped by passive scanning.
7. **Snapshot Archive Security**
   - Before inflating any imported ZIP, `inspectZipCentralDirectory()` validates central-directory metadata to block path traversal (`..`, absolute paths, backslashes, null bytes), duplicate paths, entry count floods (`>5,000`), single-entry limits (`>64 MiB`), total uncompressed limits (`>256 MiB`), and high compression ratios (`>100:1` ZIP bombs).
   - Every restored file's SHA-256 hash is verified against `manifest.json` before restore planning.

## Content Security Policy

```json
"content_security_policy": {
  "extension_pages": "script-src 'self'; object-src 'none'"
}
```
