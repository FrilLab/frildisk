# FrilDisk — Browser Storage Manager

**Discover. Inspect. Reclaim.**

FrilDisk is a local-first, privacy-focused Chrome extension that helps you discover, visualize, inspect, and safely manage website storage — combining DaisyDisk-style storage visualization with professional developer inspection tools.

- **100% local-first**: No accounts, subscriptions, telemetry, remote code, or external servers.
- **Read-only by default**: Inspect OPFS, IndexedDB, Cache Storage, Local/Session Storage, Service Workers, Storage Buckets, Local AI artifacts, and SQLite database copies safely.
- **Fail-closed cleanup**: Scoped, confirmed, revalidated cleanup with protected origin enforcement. Cookies are preserved (though preserving cookies does not guarantee continued login).
- **Snapshots & Automation**: Metadata JSON snapshots, SHA-256 verified ZIP full snapshots, snapshot diffing, dry-run selective restore, on-demand duplicate detection, and opt-in threshold rules.
- **Languages**: English, 한국어 ([README.ko.md](README.ko.md)), 日本語 ([README.ja.md](README.ja.md)).

> **Release status**: `v2.0.0-rc.3` (Hardened Release Candidate — pending final manual Chrome Web Store QA and maintainer release approval).

## Planned product direction

FrilDisk is evolving into a **Browser Storage Workbench** focused on storage editing, observation, data lifecycle analysis, and local development/testing. The Popup will become a launcher; the Side Panel will be page-contextual; independent database and testing tasks will use a Workspace tab. These are planned changes, not shipped RC.3 capabilities. See the [roadmap](docs/roadmap.md) and [live tracker #1](https://github.com/FrilLab/frildisk/issues/1).

## Features

| Phase | Capabilities |
|---|---|
| **Disk Manager** | Current-tab, open-tabs, and opt-in passive scanning; interactive squarified Treemap + accessible list view; origin grouping; search, sort, and filters; local bounded history & growth charts; sampled activity timeline. |
| **Safe Cleanup** | `Discover → Select → Plan → Review → Confirm → Revalidate → Execute → Verify → Report`; Cache Cleanup, Selective Cleanup, and Site Reset; core-enforced Protected Origins; navigation & permission invalidation. |
| **Developer Inspector** | Shared inspector across Dashboard, Side Panel, and DevTools Panel: OPFS Explorer (bounded inert previews, SHA-256, chunked download, streaming ZIP), IndexedDB (structured clone, no DB auto-creation), Cache Storage (header redaction, honest opaque entries), Local/Session Storage, PWA & Storage Buckets, Local AI artifact detector, and lazy-loaded structurally read-only SQLite3 reader. |
| **Snapshots & Rules** | Metadata vs. Full ZIP snapshots; SHA-256 integrity & ZIP bomb/path-traversal guards; Snapshot Diff; dry-run Selective Restore (`skip`/`rename`/`replace`); on-demand OPFS duplicate detection; threshold rules (`notify` / `prepare-plan` / opt-in Cache Storage cleanup). |

## Important Limitations

- **Coverage**: FrilDisk shows only measured, authorized origins — never complete physical browser disk usage.
- **Unknown vs. Zero**: Unavailable or opaque storage sizes are shown as `Unknown`, never coerced to `0 B`.
- **Cookies & Logins**: Cookies are never deleted by FrilDisk, but clearing Local Storage or IndexedDB can still sign you out of web apps that store tokens there.
- **HTTP Cache**: Browser extensions cannot accurately measure per-origin HTTP Cache bytes or guarantee origin-scoped HTTP Cache removal; HTTP Cache is explicitly marked unsupported rather than fabricated.

## Development

Use Node.js 22+ and pnpm 12.21.0:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm zip
pnpm test:browser   # Real Chromium MV3 E2E suite against synthetic lab
pnpm lab            # Local synthetic multi-origin test lab (:4173, :4174)
```

## Documentation

- [Architecture](docs/architecture.md)
- [Storage Capabilities Matrix](docs/storage-capabilities.md)
- [Permissions](docs/permissions.md)
- [Security Model](docs/security-model.md)
- [Testing & QA](docs/testing.md)
- [Snapshots & Restore](docs/snapshots.md)
- [Release & Store Submission](docs/release.md)
- [Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
