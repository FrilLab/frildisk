# FrilDisk v2.0.0-rc.1 Release & Chrome Web Store Submission Package

> **Release Status**: `v2.0.0-rc.1` (Release Candidate). Automated unit, security, build, zip, and real Chromium MV3 E2E suites pass. Final production promotion to `v2.0.0` requires completing the manual Chrome QA checklist and maintainer Chrome Web Store submission.

## Version & Artifact Details

- `package.json` version: `2.0.0-rc.1`
- Chrome MV3 `manifest.json`: `"version": "2.0.0"`, `"version_name": "2.0.0-rc.1"`
- Production ZIP: `.output/frildisk-2.0.0-rc.1-chrome.zip` (180.06 kB zipped / 594.41 kB unpacked, 27 files; also uploaded by GitHub Actions CI `verify` job as artifact `frildisk-chrome-mv3-zip`).
- SHA-256 checksum (`.output/frildisk-2.0.0-rc.1-chrome.zip`): `f5c16b343f7658215154b5f43c0961371ea44aca712435324724027517850955`

## Chrome Web Store Listing Drafts

### English (`en`) — Default
- **Title**: `FrilDisk – Browser Storage Manager`
- **Short Summary / Slogan**: `See what takes up space in your browser.`
- **Description**:
  FrilDisk is a local-first, privacy-focused browser storage manager and developer inspector. Discover, visualize, inspect, and safely reclaim website storage — without accounts, subscriptions, telemetry, or external servers.

  Features:
  • Visual Storage Treemap & Accessible List: See estimated storage across measured sites by OPFS, IndexedDB, Cache Storage, Local Storage, Session Storage, and Storage Buckets.
  • Safe Scoped Cleanup: Guided Cache Cleanup, Selective Cleanup, and Site Reset with Protected Origins. Cookies are preserved (note: preserving cookies does not guarantee continued login if an app stores tokens in Local Storage or IndexedDB).
  • Developer Storage Inspector (Dashboard, Side Panel & DevTools): Browse OPFS files with inert bounded previews and streaming ZIP export, inspect IndexedDB structured-clone records without auto-creating databases, audit Cache Storage headers (with sensitive fields masked), inspect PWA Service Workers and Local AI model artifacts (ONNX/GGUF/WASM), and browse read-only SQLite file copies.
  • Snapshots & Rules: Export metadata JSON or SHA-256 verified ZIP snapshots, diff changes, dry-run selective restore, detect OPFS duplicates, and configure threshold alerts.

  Privacy: 100% local processing. Never logs or transmits website data or credentials.

### Korean (`ko`)
- **제목**: `FrilDisk – 브라우저 저장소 관리자`
- **한 줄 요약**: `브라우저에서 어떤 사이트가 용량을 차지하는지 한눈에 확인하세요.`
- **설명**:
  FrilDisk는 계정, 구독, 원격 분석 또는 외부 서버 없이 브라우저 내 웹사이트 저장소를 로컬에서 탐색, 시각화, 검사 및 안전하게 관리하는 확장 프로그램입니다.

  주요 기능:
  • 트리맵 및 목록 시각화: 측정된 사이트별 OPFS, IndexedDB, Cache Storage, Local/Session Storage, Storage Buckets 추정 사용량을 확인합니다.
  • 안전한 범위 지정 정리: 보호된 출처(Protected Origins) 정책과 단계별 확인을 통해 캐시 정리, 선택 정리, 사이트 초기화를 수행합니다. 쿠키는 보존되지만(로그인 유지를 보장하지는 않음), 불안전한 전체 브라우저 초기화로 대체하지 않습니다.
  • 개발자 인스펙터(대시보드, 사이드 패널, DevTools): OPFS 파일 탐색 및 ZIP 내보내기, IndexedDB 레코드 검사, Cache Storage 민감 헤더 마스킹, PWA 및 로컬 AI 모델 파일 탐지, 읽기 전용 SQLite 복사본 검사를 지원합니다.
  • 스냅샷 및 규칙: 메타데이터 JSON / SHA-256 검증 ZIP 스냅샷, 비교, 드라이런 선택적 복원, 중복 파일 탐지, 임계치 알림 규칙을 제공합니다.

### Japanese (`ja`)
- **タイトル**: `FrilDisk – ブラウザストレージ管理`
- **短い説明**: `ブラウザの容量を使っているサイトをひと目で可視化。`
- **説明**:
  FrilDiskは、アカウント・サブスクリプション・テレメトリ・外部サーバーなしで、ウェブサイトのブラウザストレージをローカルで発見・可視化・検査・安全に管理できる拡張機能です。

  主な機能:
  • ツリーマップとアクセシブルな一覧: 計測済みサイトごとにOPFS、IndexedDB、Cache Storage、Local/Session Storage、Storage Bucketsの推定使用量を可視化します。
  • 安全なスコープ指定クリーンアップ: 保護オリジン機能と段階的な確認フローで安全に整理します。Cookieは保持されます（ただしログイン維持は保証されません）。
  • 開発者インスペクター（ダッシュボード／サイドパネル／DevTools）: OPFSエクスプローラーとZIPエクスポート、IndexedDB構造化クローン検査、Cache Storage機密ヘッダーマスク、PWA・ローカルAIモデル検出、読み取り専用SQLiteコピー検査に対応します。
  • スナップショットとルール: メタデータJSON／SHA-256検証済みZIPスナップショット、差分比較、ドライラン選択的復元、重複検出、しきい値通知ルールを備えています。

## Chrome Web Store Permission Justifications

- `storage`: Stores local UI preferences (theme, language, units, protected origins, retention settings) in `chrome.storage.local`.
- `activeTab`: Grants temporary access to the active tab only when the user clicks the FrilDisk extension icon to measure or inspect that tab.
- `scripting`: Runs FrilDisk's bundled, read-only measurement/inspection functions and user-confirmed scoped cleanup functions in authorized documents.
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

- [ ] Load unpacked `.output/chrome-mv3` or packed ZIP in stable desktop Google Chrome.
- [ ] Click toolbar icon on a real web page to verify `activeTab` scan without granting broad host permissions.
- [ ] Grant and revoke optional host permissions in **Settings** and verify passive scanning stops immediately upon revocation.
- [ ] Open DevTools → **FrilDisk** tab and verify inspected tab binding updates cleanly.
- [ ] Verify Side Panel opens from Popup **Inspect** button.
- [ ] Verify keyboard-only navigation across Popup, Dashboard sidebar, Treemap/List toggle, and Cleanup Dialog.
- [ ] Verify Light, Dark, and System themes and EN / KO / JA language switching.
- [ ] Verify zero unexpected outbound network requests in Chrome DevTools Network / Extension Service Worker inspector.
- [ ] Verify repository-level GitHub owner settings in issue #3 (`required_review_thread_resolution`, Actions restriction policy, maintainer review).
