# Privacy Policy

FrilDisk operates **100% locally inside your browser**.

## Data Collection & Transmission

- FrilDisk does **not** operate any backend servers, databases, accounts, crash reporting, or analytics/telemetry services.
- FrilDisk **never** transmits website storage contents, browsing history, cookies, tokens, or snapshots over the network.
- All extension code is bundled locally with zero remote executable scripts.

## Local Data Stored by FrilDisk

FrilDisk persists bounded metadata locally inside your Chrome profile (`chrome.storage.local` and the extension's private IndexedDB `frildisk-internal`):

- **Origin-level metadata only**: Canonical origins (`scheme://host[:port]`), storage estimates/breakdowns, timestamps, protected-origin flags, cleanup result counts, snapshot manifests, and user-configured rules.
- **Never persisted**: Full URLs with paths/query strings, authentication tokens, passwords, raw website payloads, cookies, or incognito/private browsing session measurements.
- **Retention & deletion**: History is bounded by configurable retention days and per-origin caps. Users can delete all history or uninstall the extension at any time.

## User-Initiated Exports & Snapshots

- Exporting files, CSV/JSON tables, or Full Snapshot ZIP archives is strictly user-initiated and saved directly to your device.
- Cookies are excluded from snapshots automatically, but exported OPFS files, IndexedDB records, or Web Storage items may contain embedded application tokens or sensitive data. Treat exported archives securely.

## Optional Permissions

- Optional site access (`http://*/*`, `https://*/*`) is used only when you scan multiple open tabs or explicitly enable opt-in passive scanning, and may be revoked at any time in **Settings** or `chrome://extensions`.
- Optional `alarms` and `notifications` permissions are requested only when you enable scheduled rule alerts.
