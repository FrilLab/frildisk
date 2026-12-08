# Product roadmap and working agreements

> Planning document, not a description of shipped capabilities. The canonical live tracker is [issue #1](https://github.com/FrilLab/frildisk/issues/1). Existing RC.3 capabilities and limitations remain documented in the README and release notes. No release or implementation is implied by this document.

## FrilDisk — Browser Storage Workbench

**Understand your browser's data lifecycle.**

Local-first developer tool for exploring, editing, monitoring, testing and safely managing browser storage. Preserve existing storage management; shift the primary value from disk cleanup to data lifecycle and frontend development. Baseline: v2.0.0-rc.3, main b469726 (PR #23). Roadmap is incremental, not a commitment to ship all features in the next release.

## Phase 0 — Stabilize the existing product
- [x] #2
- [ ] #3 Repository security and required checks
- [ ] #4 Synthetic browser capability fixtures
- [ ] #5 Origin, document, partition and trust boundaries
- [ ] #24 Backup correctness and operation lifecycle
- [ ] #10 Manual Chrome QA and release gate (applies to every release)

Gate: proven restore round trips, safe failure/cleanup and actual browser permission lifecycle; no new product feature until blockers are addressed. Existing RC is not declared production-ready.

## Phase 1 — Explorer and interaction model
- [ ] #25 Popup launcher / contextual Side Panel / Workspace tab
- [ ] #11 Existing OPFS inspection
- [ ] #12 Existing IndexedDB, Cache and Web Storage inspection
- [ ] #26 OPFS authoring
- [ ] #27 IndexedDB record editor/import
- [ ] #28 IndexedDB schema authoring (after record editor; sandbox/localhost first)

Gate: use OPFS upload/edit and IndexedDB insert/edit in a real frontend project without an SDK; verify actual bytes and records, navigation and permission safety. No need to wait for schema authoring to test core workflow.

## Phase 2 — Monitor, Security and Lifecycle
- [ ] #6 Existing measured-origin discovery
- [ ] #9 Existing bounded history
- [ ] #29 Explicit observation sessions and timeline
- [ ] #30 Explainable growth alerts (extends #15)
- [ ] #31 Before/after residual storage analysis

Gate: reproduce intentional retained files and normal cache behavior; report measured evidence and uncertainty, not malware or confirmed leak verdicts. No all-site always-on polling.

## Phase 3 — Database Workbench (H2-like local development)
- [ ] #33 IndexedDB sandbox
- [ ] #34 SQLite WASM compatibility/security research
- [ ] #35 SQLite Studio (blocked until #34 go decision)
- [ ] #13 Existing read-only SQLite, PWA and local AI inspection

Gate: actual standalone frontend development without backend, isolation from site and extension internal storage; no custom SQL engine or required library. SQLite is conditional, not mandatory.

## Phase 4 — Testing and repeatable data lifecycle
- [ ] #14 Existing snapshots/diff/restore, hardened by #24
- [ ] #32 Repeated-operation storage regression analysis
- [ ] #36 Portable fixtures and reproducible storage profiles

Gate: repeat a real create/delete workflow and demonstrate residual growth, reproducible seed data and accurate failure reporting. Reuse snapshot format and safe mutation boundary.

## Ongoing — Maintenance (existing capabilities)
- [ ] #7 Existing aggregate overview/Treemap, moved to appropriate surface by #25
- [ ] #8 Safe selective cleanup
- [ ] #15 Opt-in threshold rules and verified cache cleanup
- [ ] #16 Storage Buckets, partitioning and bounded duplicate research

Existing open items remain open until independently accepted; no blanket closure after PR #23.

## Phase 5 — Conditional research, not delivery commitments
- [ ] #37 Optional framework-neutral storage trace / adapters (after real workflow evidence)
- [ ] #38 Optional runtime memory metrics, separate from persistent storage
- [ ] #39 DustFril read-only physical disk integration research

No React Hooks/Zustand-specific debugger, time travel, generic JS debugger, custom DB engine, mandatory SDK, native companion requirement or broad default debugger/host permissions. No new engine/library/repository until an explicit go decision. DevTools stays compatibility-only, may be retired after usage review.

## Surface architecture
- **Popup:** launcher and minimal context/permission summary; no long tasks.
- **Side Panel:** current page Explorer, Monitor, Security, Lifecycle and scoped maintenance.
- **Workspace tab:** independent Database Studio, Testing, Snapshots, aggregate Storage Manager and settings; heavy engines loaded on demand.
- **DevTools:** existing shared inspector compatibility only, no feature parity commitment. Revisit if storage-specific source evidence needs it.
- Shared core/services, one privileged boundary, verified origin/document/partition binding; never silently move an active mutation to a different tab/page.

## Development and acceptance policy
One focused issue/PR at a time. Test locally or in synthetic browser fixtures; verify actual data, not just success flags. CI/CodeQL/architecture audit, localization (en/ko/ja), bounded memory/retention, privacy, permission deny/revoke and cancellation as applicable. Use product personally after each phase; stop, reprioritize or defer if value is not proven. No automatic version bump or release date. Local-first, no telemetry/payload logging, unknown is not zero, no global deletion fallback, no automatic deletion of user-data stores. Physical disk usage is not logical usage or RAM. Preserving cookies does not guarantee login preservation.

Previous roadmap (Foundation to Storage Automation) is superseded by this organization; prior issues and implementation remain intact.

## User workflows to validate before expanding

1. Open Popup → Explorer Side Panel on a localhost application. Upload an OPFS test asset, edit a JSON file, insert an IndexedDB record, and verify the actual application reads the changes.
2. Start a scoped observation session, mark project create/delete, finish and inspect residual files/records. Repeat the operation and compare post-operation baselines. A residual observation is not proof of a leak.
3. Open Database Studio in an independent tab. Prepare a sandbox IndexedDB database or, after compatibility approval, SQLite database. Export a synthetic fixture and explicitly apply it to a selected development origin using reviewed conflict handling. The application cannot directly access extension-origin databases.
4. Review storage growth alerts with measurements, sampling coverage and evidence; use explicit inspection or cleanup. Never treat a large legitimate cache as malware.

## Scope discipline

- The existing storage adapter, execution context, mutation coordinator, operation registry, codecs and snapshot pipeline are the starting point; do not build parallel implementations.
- Treat each issue's acceptance criteria as its implementation contract. Keep issue state open until actual evidence is reviewed. Retain prior feature functionality.
- Optional integrations are research only; no new dependency, repo, native companion, or broad permission solely to prepare for hypothetical features. Prioritize a small useful workflow before adding more engines or complex test automation.
- DevTools is compatibility-only. Do not collect framework runtime state or create a general debugger. Application lifecycle markers can supplement storage measurements, but do not prove causality or capture every write.
