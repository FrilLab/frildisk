# Project rules

- Follow roadmap #1 and keep PRs focused.
- Keep read-only defaults; never add silent destructive operations or mandatory broad host permissions.
- Separate measured values from unknown or stale values; never coerce unknown to zero or claim complete disk coverage.
- Validate sender, origin, document, partition, protected-origin policy, and user intent before any mutation; fail closed.
- Never log or transmit site payloads or credentials. No remote executable code or `wasm-unsafe-eval`.
- Use pnpm frozen lockfile and run audit:security, lint, typecheck, audit:arch, test, build, zip, and real Chromium browser tests.
- All GitHub Actions references must be full commit SHAs. Use least privilege.
- Use synthetic fixtures and real Chromium evidence for browser claims.

## Architecture & Maintainability Rules

- Keep source files focused and cohesive: review files over 500 lines; do not introduce unexempted files over 800 lines without explicit justification.
- Preserve strict unidirectional dependency flow: `entrypoints/` → `ui/` & `background/` → `core/`.
  - `core/` must never import from `ui/`, `entrypoints/`, or `background/`.
  - `ui/` must never import from `background/` or `entrypoints/`.
  - `background/` must never import from `ui/` or `entrypoints/`.
- Avoid circular imports across modules (enforced by `pnpm audit:arch`).
- Keep `entrypoints/background.ts` as a thin MV3 listener registration bootstrap; route runtime messages through `background/router.ts`, `background/services/`, and feature-scoped `background/handlers/`.
- Keep page-injected `chrome.scripting.executeScript({ func })` functions self-contained inside focused modules under `core/storage/adapters/` (no monolithic page-bridge files).
- Keep dashboard views under `ui/dashboard/views/` and inspector feature panels under `ui/inspector/features/`.
