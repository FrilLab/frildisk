# Project rules

- Follow roadmap #1 and keep PRs focused.
- Keep read-only defaults; never add silent destructive operations or mandatory broad host permissions.
- Separate measured values from unknown or stale values; never coerce unknown to zero or claim complete disk coverage.
- Validate sender, origin, document, partition, protected-origin policy, and user intent before any mutation; fail closed.
- Never log or transmit site payloads or credentials. No remote executable code or `wasm-unsafe-eval`.
- Use pnpm frozen lockfile and run audit:security, lint, typecheck, test, build, zip, and real Chromium browser tests.
- All GitHub Actions references must be full commit SHAs. Use least privilege.
- Use synthetic fixtures and real Chromium evidence for browser claims.
