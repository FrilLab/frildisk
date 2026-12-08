# FrilDisk v2.0.0-rc.3 Release & Chrome Web Store Submission Package

> **Release Status**: `v2.0.0-rc.3` (Hardened Release Candidate). All automated unit, security, architecture, lossless serialization, streaming, build, zip, and real Chromium MV3 E2E suites pass (48 Vitest tests + 23 real Chromium E2E checks). Final production promotion to `v2.0.0` requires completing the manual Chrome QA checklist below and configuring the repository Merge Queue ruleset for CodeQL (issue #3).

## Version & Artifact Details

- `package.json` version: `2.0.0-rc.3`
- Chrome MV3 `manifest.json`: `"version": "1.99.3"`, `"version_name": "2.0.0-rc.3"`
  - Uses numeric version `1.99.3` so future final production `2.0.0` Chrome Web Store submission is strictly increasing per Chrome Web Store version monotonicity rules.
- Production ZIP: `.output/frildisk-2.0.0-rc.3-chrome.zip` (211.40 kB zipped / 706.23 kB unpacked, 27 files; also uploaded by GitHub Actions CI `verify` job as artifact `frildisk-chrome-mv3-zip`).
- SHA-256 checksum (`.output/frildisk-2.0.0-rc.3-chrome.zip`): `85b6995a0aa755c6db6c24731e32de9ccfc973166d4dbdfea9981ee119f7c01b`

## Merge Queue CodeQL Root Cause & Maintainer Ruleset Configuration

During PR #21 / #22 merge-queue runs (`47944442030`, `47944348752`), CodeQL `analyze (javascript-typescript)` failed at the SARIF upload step with `ref 'refs/heads/gh-readonly-queue/main/...' not found`.

- **Root cause**: GitHub repository ruleset `28956937` (`main`) currently lists only `verify` in `required_status_checks` (and has no `code_scanning` ruleset rule). When a PR enters Merge Queue (`ALLGREEN`), `CI / verify` finishes in ~35 s, causing Merge Queue to merge immediately and delete the temporary `gh-readonly-queue/main/...` ref while CodeQL (~65 s) is still completing SARIF upload.
- **Required repository owner action (issue #3)**:
  1. Open **Settings → Rules → Rulesets → `main`** (ruleset `28956937`).
  2. Under **Require status checks to pass**, add:
     - `analyze (javascript-typescript)`
     - `analyze (actions)`
     - `browser-e2e`
  3. Optionally enable **Require code scanning results** on `main` and enable `required_review_thread_resolution`.
  4. Re-verify a real Merge Queue run on a PR before closing issue #3.
- Per repository security rules, FrilDisk does **not** weaken CodeQL (`continue-on-error`) or remove `merge_group` triggers as a workaround.

## Chrome Web Store Listing Drafts

### English (`en`) — Default
- **Title**: `FrilDisk – Browser Storage Manager`
- **Short Summary / Slogan**: `See what takes up space in your browser.`
- **Description**:
  FrilDisk is a local-first, privacy-focused browser storage manager and developer inspector. Discover, visualize, inspect, and safely reclaim website storage — without accounts, subscriptions, telemetry, or external servers.

  Features:
  • Visual Storage Treemap & Accessible List: See estimated storage across measured sites by OPFS, IndexedDB, Cache Storage, Local Storage, Session Storage, and Storage Buckets.
  • Safe Scoped Cleanup: Guided Cache Cleanup, Selective Cleanup, and Site Reset with core-enforced Protected Origins, single-use expiring plans, and document-pinned execution. Cookies are preserved (note: preserving cookies does not guarantee continued login if an app stores tokens in Local Storage or IndexedDB).
  • Developer Storage Inspector (Dashboard, Side Panel & DevTools): Browse OPFS files with inert bounded previews and streaming ZIP export, inspect IndexedDB structured-clone records without auto-creating databases, audit Cache Storage headers (with sensitive fields masked), inspect PWA Service Workers and Local AI model artifacts (ONNX/GGUF/WASM), and browse read-only SQLite file copies.
  • Snapshots & Rules: Export metadata JSON or SHA-256 verified streaming ZIP snapshots with honest completeness reporting, diff changes, execute background-validated selective restore, detect OPFS duplicates, and configure threshold alerts.

  Privacy: 100% local processing. Never logs or transmits website data or credentials.

### Korean (`ko`)
- **제목**: `FrilDisk – 브라우저 저장소 관리자`
- **한 줄 요약**: `브라우저에서 어떤 사이트가 용량을 차지하는지 한눈에 확인하세요.`
- **설명**:
  FrilDisk는 계정, 구독, 원격 분석 또는 외부 서버 없이 브라우저 내 웹사이트 저장소를 로컬에서 탐색, 시각화, 검사 및 안전하게 관리하는 확장 프로그램입니다.

  주요 기능:
  • 트리맵 및 목록 시각화: 측정된 사이트별 OPFS, IndexedDB, Cache Storage, Local/Session Storage, Storage Buckets 추정 사용량을 확인합니다.
  • 안전한 범위 지정 정리: 보호된 출처(Protected Origins) 정책과 단계별 확인, 1회용 만료 계획, 문서 ID 고정을 통해 캐시 정리, 선택 정리, 사이트 초기화를 수행합니다. 쿠키는 보존되지만(로그인 유지를 보장하지는 않음), 불안전한 전체 브라우저 초기화로 대체하지 않습니다.
  • 개발자 인스펙터(대시보드, 사이드 패널, DevTools): OPFS 파일 탐색 및 스트리밍 ZIP 내보내기, IndexedDB 레코드 검사, Cache Storage 민감 헤더 마스킹, PWA 및 로컬 AI 모델 파일 탐지, 읽기 전용 SQLite 복사본 검사를 지원합니다.
  • 스냅샷 및 규칙: 메타데이터 JSON / SHA-256 검증 스트리밍 ZIP 스냅샷, 비교, 백그라운드 검증 기반 선택적 복원, 중복 파일 탐지, 임계치 알림 규칙을 제공합니다.

### Japanese (`ja`)
- **タイトル**: `FrilDisk – ブラウザストレージ管理`
- **短い説明**: `ブラウザの容量を使っているサイトをひと目で可視化。`
- **説明**:
  FrilDiskは、アカウント・サブスクリプション・テレメトリ・外部サーバーなしで、ウェブサイトのブラウザストレージをローカルで発見・可視化・検査・安全に管理できる拡張機能です。

  主な機能:
  • ツリーマップとアクセシブルな一覧: 計測済みサイトごとにOPFS、IndexedDB、Cache Storage、Local/Session Storage、Storage Bucketsの推定使用量を可視化します。
  • 安全なスコープ指定クリーンアップ: 保護オリジン機能、段階的な確認フロー、1回限りの期限付きプラン、ドキュメントID固定で安全に整理します。Cookieは保持されます（ただしログイン維持は保証されません）。
  • 開発者インスペクター（ダッシュボード／サイドパネル／DevTools）: OPFSエクスプローラーとストリーミングZIPエクスポート、IndexedDB構造化クローン検査、Cache Storage機密ヘッダーマスク、PWA・ローカルAIモデル検出、読み取り専用SQLiteコピー検査に対応します。
  • スナップショットとルール: メタデータJSON／SHA-256検証済みストリーミングZIPス냅ショット、差分比較、バックグラウンド検証付き選択的復元、重複検出、しきい値通知ルールを備えています。

## Chrome Web Store Permission Justifications

- `storage`: Stores local UI preferences (theme, language, units, protected origins, retention settings) in `chrome.storage.local`.
- `activeTab`: Grants temporary access to the active tab only when the user clicks the FrilDisk extension icon to measure or inspect that tab.
- `scripting`: Runs FrilDisk's bundled, read-only measurement/inspection functions and user-confirmed scoped cleanup/restore functions in authorized documents (pinned to `documentIds` when available).
- `sidePanel`: Displays the shared Developer Storage Inspector in Chrome's Side Panel.
- Optional `http://*/*`, `https://*/*`: Requested only when the user initiates multi-tab scanning or enables opt-in passive scanning; revocable in Settings.
- Optional `alarms`, `notifications`: Requested only when the user activates scheduled Storage Rules alerts.
- Optional `downloads`: Optional export integration capability.
- **Single Purpose**: Local discovery, inspection, snapshotting, and safe scoped management of browser-managed website storage.
- **Remote Code**: None. All JavaScript is statically bundled inside the extension package (`script-src 'self'; object-src 'none'`).

## Privacy Disclosure Summary (Chrome Web Store Data Use)

- Data collected/transmitted to developer or third parties: **None**.
- Local processing only: Origin-level storage metadata is stored locally in the user's browser profile and never leaves the device.
- No sale, transfer, advertising, or creditworthiness use of user data.

## Screenshots (Real Extension Captures Using Synthetic Lab Data)

Captured automatically from the real Chromium extension against `lab/`:
- [dashboard-overview.png](screenshots/dashboard-overview.png) — Dashboard Overview with proportional Treemap & storage distribution
- [dashboard-inspector.png](screenshots/dashboard-inspector.png) — Shared Developer Inspector (OPFS Explorer & Preview)
- [popup.png](screenshots/popup.png) — Compact Popup showing current origin, stale status indicator, breakdown bars, and quick actions

## Manual Chrome QA Checklist (Required Before Final v2.0.0 Promotion)

- [ ] Load unmodified unpacked `.output/chrome-mv3` or `.output/frildisk-2.0.0-rc.3-chrome.zip` in stable desktop Google Chrome.
- [ ] Click toolbar icon on a real web page to verify `activeTab` scan without granting broad host permissions.
- [ ] Grant and revoke optional host permissions (`http://*/*`, `https://*/*`) in **Settings** and verify passive scanning stops immediately upon revocation.
- [ ] Grant and revoke optional `notifications` and `alarms` permissions and verify Storage Rules delivery vs. `skipped-permission`.
- [ ] Open DevTools → **FrilDisk** tab and verify inspected tab binding updates cleanly.
- [ ] Verify Side Panel opens from Popup **Inspect** button.
- [ ] Verify keyboard-only navigation across Popup, Dashboard sidebar, Treemap/List toggle, Cleanup Dialog, and Restore Dialog.
- [ ] Verify Light, Dark, and System themes and EN / KO / JA language switching.
- [ ] Verify zero unexpected outbound network requests in Chrome DevTools Network / Extension Service Worker inspector.
- [ ] Update GitHub ruleset `28956937` to require `analyze (javascript-typescript)`, `analyze (actions)`, and `browser-e2e` before closing issue #3.
