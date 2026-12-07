# Project rules

- Follow roadmap #1 and keep PRs focused.
- Phase 0 is read-only; do not add destructive operations or broad required host permissions.
- Separate measured values from unknown or stale values; never claim complete disk coverage.
- Validate origin, document, partition and user intent before any future mutation.
- Never log or transmit site payloads or credentials. No remote executable code.
- Use pnpm frozen lockfile and run lint, typecheck, test, build and zip.
- All GitHub Actions references must be full commit SHAs. Use least privilege.
- Use synthetic fixtures and real Chromium evidence for browser claims.
