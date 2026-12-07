# FrilDisk — Browser Storage Manager

Discover. Inspect. Reclaim.

FrilDisk is an early-stage, local-first Chrome extension for analyzing web storage. No account or server is required. **Not yet released.** The current foundation is read-only and does not scan or delete live site data.

## Development

Use Node.js 22 (current patch) and pnpm 12.21.0.

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm zip
pnpm lab
```

The local test lab runs on http://localhost:4173 and http://localhost:4174. It creates synthetic fixtures only when requested.

## Roadmap

See [roadmap #1](https://github.com/FrilLab/frildisk/issues/1). Phase 0: foundation; Phase 1: disk manager; Phase 2: developer inspector; Phase 3: snapshots and automation.

Storage estimates are not physical disk usage or complete browser-wide totals. Cookie preservation does not guarantee continued login. Origin and storage partition scope must be verified before any deletion.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Privacy](PRIVACY.md) · [MIT](LICENSE)
