# Security Policy

## Reporting a Vulnerability

Report security vulnerabilities privately via GitHub Security Advisories (**Security → Advisories → Report a vulnerability** on `FrilLab/frildisk`), or contact `support@frillab.com`.

- Do **not** include real authentication tokens, cookies, personal website data, or production credentials in issue reports.
- Provide the affected FrilDisk version, synthetic reproduction steps (using the local Test Lab if possible), impact assessment, and suggested mitigation.

## Security Architecture

- **Least privilege**: No mandatory `<all_urls>`, `cookies`, `history`, `webRequest`, or `debugger` permissions.
- **Strict MV3 CSP**: `script-src 'self'; object-src 'none'` — zero remote code, zero `eval`, zero `wasm-unsafe-eval`.
- **Validated trust boundaries**: Every background message validates extension sender ID/origin; every mutation verifies live tab origin, frame/document context, first-party partition state, granted permissions, explicit user intent, and Protected Origin policy.
- **Fail-closed cleanup**: Never silently falls back to browser-wide clearing. Ambiguous partitions, stale documents, revoked permissions, and protected origins abort before mutating.
- **Untrusted content isolation**: Inspected HTML, SVG, JS, SQLite, AI models, and snapshot archives are treated as untrusted inert data. Sensitive keys and headers are redacted by default.
- **Archive defenses**: Central-directory pre-validation rejects path traversal, duplicate entries, oversized allocations, and ZIP bombs before inflation, followed by SHA-256 verification.
