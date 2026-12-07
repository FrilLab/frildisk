# Contributing to FrilDisk

1. Check [Roadmap #1](https://github.com/FrilLab/frildisk/issues/1) and open issues before starting work; keep pull requests focused against `main`.
2. Use Node.js 22+ and `pnpm@12.21.0` with `--frozen-lockfile`.
3. Run the full verification suite before opening a PR:
   ```sh
   pnpm install --frozen-lockfile
   pnpm audit:security
   pnpm lint
   pnpm typecheck
   pnpm test
   pnpm build
   pnpm zip
   pnpm test:browser
   ```
4. Never use real personal accounts or production website data in tests — use the synthetic multi-origin `lab/` server.
5. Pin all GitHub Actions to full 40-character commit SHAs with least-privilege permissions.
6. New extension permissions, mutation paths, or dependencies require explicit security justification and tests.
7. Report vulnerabilities privately per [SECURITY.md](SECURITY.md).
