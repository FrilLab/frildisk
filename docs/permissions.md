# Permissions Architecture

FrilDisk follows strict least-privilege Manifest V3 design. Every permission in `manifest.json` has a verified product justification.

## Required Permissions

| Permission | Purpose | Scope |
|---|---|---|
| `storage` | Persists FrilDisk's local user preferences (`theme`, `locale`, `unitSystem`, `protectedOrigins`, retention settings) in `chrome.storage.local`. | Extension-private storage only. |
| `activeTab` | Grants temporary, user-initiated access to the currently active tab when the user clicks the FrilDisk toolbar button to scan or inspect that single site. | Single active tab on explicit user click; zero background access. |
| `scripting` | Executes FrilDisk's allowlisted, self-contained storage measurement, inspection, and verified cleanup functions inside authorized tab documents. | Only works on origins authorized by `activeTab` or granted optional host permissions. |
| `sidePanel` | Opens the shared FrilDisk Developer Inspector inside Chrome's native Side Panel. | UI presentation only; grants no host access. |

## Optional Permissions (Requested Only on Activation)

| Permission | Trigger | Revocable |
|---|---|---|
| `http://*/*`, `https://*/*` (`optional_host_permissions`) | Requested only when the user clicks **Scan open tabs** or enables **Opt-in passive scanning** in Settings. | Yes — revocable anytime in FrilDisk Settings or `chrome://extensions`. |
| `alarms` | Requested only when the user enables scheduled Storage Rules evaluation. | Yes. |
| `notifications` | Requested only when the user enables desktop alert notifications for Storage Rules. | Yes. |
| `downloads` | Reserved optional capability for enhanced export workflows; standard exports use browser-native Blob downloads with deterministic `URL.revokeObjectURL`. | Yes. |

## Permissions Intentionally Omitted

- **No mandatory `<all_urls>` or `tabs`**: Without optional host grants, Chrome does not even expose other tabs' URLs to FrilDisk (verified in real Chromium E2E Phase A).
- **No `cookies`**: FrilDisk never reads, exports, or deletes cookies.
- **No `history` or `webRequest`**: No browsing history harvesting or network interception.
- **No `debugger` (CDP)**: Avoids broad DevTools Protocol warning banners and cross-origin exposure.
- **No `browsingData`**: Document-scoped execution provides strict origin + frame + partition verification and eliminates any risk of accidental browser-wide clearing.
