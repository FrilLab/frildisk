import type { ByteUnitSystem, LocaleCode, StorageKind } from "../storage/types";

export interface TranslationDictionary {
  appName: string;
  appTagline: string;
  navOverview: string;
  navSites: string;
  navInspector: string;
  navHistory: string;
  navSnapshots: string;
  navRules: string;
  navSettings: string;
  actionScanCurrent: string;
  actionScanOpenTabs: string;
  actionRefresh: string;
  actionCancel: string;
  actionInspect: string;
  actionReviewCleanup: string;
  actionOpenDashboard: string;
  actionProtect: string;
  actionUnprotect: string;
  actionDelete: string;
  actionExport: string;
  actionDownload: string;
  actionConfirm: string;
  actionClose: string;
  statusMeasured: string;
  statusEstimated: string;
  statusStale: string;
  statusNotScanned: string;
  statusUnavailable: string;
  statusProtected: string;
  labelUnknown: string;
  labelEstimatedUsage: string;
  labelMeasuredSites: string;
  labelKnownOrigins: string;
  labelScannedOrigins: string;
  labelLastScanned: string;
  labelCoverageNotice: string;
  labelNoSitesScanned: string;
  labelRestrictedPage: string;
  labelPermissionRequired: string;
  labelGrantHostPermission: string;
  labelRevokeHostPermission: string;
  cleanupTitle: string;
  cleanupModeCache: string;
  cleanupModeSelective: string;
  cleanupModeSiteReset: string;
  cleanupCookiesNotice: string;
  cleanupLoginWarning: string;
  cleanupOfflineWarning: string;
  cleanupProtectedBlocked: string;
  cleanupRiskCheckbox: string;
  cleanupConfirmButton: string;
  cleanupRecoverable: string;
  cleanupUnknownTargets: string;
  snapshotMetadataTitle: string;
  snapshotMetadataNotice: string;
  snapshotFullTitle: string;
  snapshotFullNotice: string;
  snapshotDiffTitle: string;
  snapshotRestoreTitle: string;
  snapshotRestoreWarning: string;
  rulesTitle: string;
  rulesAutoDeleteNotice: string;
  rulesCreate: string;
  rulesRunNow: string;
  settingsTitle: string;
  settingsTheme: string;
  settingsLanguage: string;
  settingsUnits: string;
  settingsPassiveScan: string;
  settingsPassiveScanDesc: string;
  settingsMaskSensitive: string;
  settingsPermissions: string;
  settingsProtectedOrigins: string;
  settingsHistoryRetention: string;
  settingsClearHistory: string;
  inspectorSelectTab: string;
  inspectorReadOnlyBanner: string;
  inspectorNoTabs: string;
  kindOpfs: string;
  kindIndexedDb: string;
  kindCacheStorage: string;
  kindLocalStorage: string;
  kindSessionStorage: string;
  kindStorageBuckets: string;
  kindServiceWorkers: string;
  kindCookies: string;
  kindHttpCache: string;
  kindOther: string;
}

const en: TranslationDictionary = {
  appName: "FrilDisk",
  appTagline: "Discover. Inspect. Reclaim.",
  navOverview: "Overview",
  navSites: "Sites",
  navInspector: "Inspector",
  navHistory: "History",
  navSnapshots: "Snapshots",
  navRules: "Rules",
  navSettings: "Settings",
  actionScanCurrent: "Scan current tab",
  actionScanOpenTabs: "Scan open tabs",
  actionRefresh: "Refresh",
  actionCancel: "Cancel",
  actionInspect: "Inspect",
  actionReviewCleanup: "Review Cleanup",
  actionOpenDashboard: "Open Dashboard",
  actionProtect: "Protect",
  actionUnprotect: "Unprotect",
  actionDelete: "Delete",
  actionExport: "Export",
  actionDownload: "Download",
  actionConfirm: "Confirm",
  actionClose: "Close",
  statusMeasured: "Measured",
  statusEstimated: "Estimated",
  statusStale: "Stale",
  statusNotScanned: "Not scanned",
  statusUnavailable: "Unavailable",
  statusProtected: "Protected",
  labelUnknown: "Unknown",
  labelEstimatedUsage: "Estimated Usage",
  labelMeasuredSites: "Measured Sites",
  labelKnownOrigins: "Known Origins",
  labelScannedOrigins: "Scanned Origins",
  labelLastScanned: "Last scanned",
  labelCoverageNotice:
    "Shows only measured authorized origins — never complete physical browser disk usage.",
  labelNoSitesScanned:
    "No sites scanned yet. Scan the current tab or open tabs to measure storage.",
  labelRestrictedPage:
    "This page is a browser-internal or restricted URL and cannot be scanned.",
  labelPermissionRequired:
    "Host access permission is required to scan this site.",
  labelGrantHostPermission: "Grant site access",
  labelRevokeHostPermission: "Revoke optional site access",
  cleanupTitle: "Safe Cleanup Review",
  cleanupModeCache: "Cache Cleanup",
  cleanupModeSelective: "Selective Cleanup",
  cleanupModeSiteReset: "Site Reset",
  cleanupCookiesNotice: "Cookies are preserved and never deleted by FrilDisk.",
  cleanupLoginWarning:
    "Preserving cookies does NOT guarantee you will stay signed in — apps may store tokens in Local Storage or IndexedDB.",
  cleanupOfflineWarning:
    "Deleting OPFS, IndexedDB, or Cache Storage may permanently remove offline documents or unsaved work.",
  cleanupProtectedBlocked:
    "This origin is protected. Remove protection in Settings before cleaning.",
  cleanupRiskCheckbox:
    "I understand Site Reset removes all supported storage for this origin and cannot be undone.",
  cleanupConfirmButton: "Execute Scoped Cleanup",
  cleanupRecoverable: "Estimated recoverable",
  cleanupUnknownTargets: "Targets with unknown size",
  snapshotMetadataTitle: "Metadata Snapshot (JSON)",
  snapshotMetadataNotice:
    "Records paths, sizes, and structure only. Not a restorable backup.",
  snapshotFullTitle: "Full Snapshot (ZIP)",
  snapshotFullNotice:
    "Includes selected files and records with SHA-256 hashes. Cookies are excluded, but exported data may still contain embedded secrets.",
  snapshotDiffTitle: "Snapshot Comparison",
  snapshotRestoreTitle: "Selective Restore",
  snapshotRestoreWarning:
    "Restoration is not atomic and rollback is not guaranteed. Cookies and live in-memory app state are not restored.",
  rulesTitle: "Storage Rules",
  rulesAutoDeleteNotice:
    "Rules default to Notify or Prepare Plan. Automatic cleanup is opt-in and strictly limited to verified Cache Storage only — never OPFS, IndexedDB, or Web Storage.",
  rulesCreate: "Create Rule",
  rulesRunNow: "Evaluate Rules Now",
  settingsTitle: "Settings & Permissions",
  settingsTheme: "Appearance",
  settingsLanguage: "Language",
  settingsUnits: "Size Units",
  settingsPassiveScan: "Opt-in passive scanning",
  settingsPassiveScanDesc:
    "Measure visited sites automatically when optional site access is granted. Stores origin-only metadata, never paths or incognito data.",
  settingsMaskSensitive: "Mask sensitive keys & headers by default",
  settingsPermissions: "Extension Permissions",
  settingsProtectedOrigins: "Protected Origins",
  settingsHistoryRetention: "History Retention (days)",
  settingsClearHistory: "Clear History",
  inspectorSelectTab: "Target tab / origin",
  inspectorReadOnlyBanner:
    "Read-only by default. All inspected content is rendered as inert data. Mutations require explicit confirmation.",
  inspectorNoTabs:
    "No inspectable HTTP(S) tabs are currently open. Open a website tab to inspect its storage.",
  kindOpfs: "OPFS",
  kindIndexedDb: "IndexedDB",
  kindCacheStorage: "Cache Storage",
  kindLocalStorage: "Local Storage",
  kindSessionStorage: "Session Storage",
  kindStorageBuckets: "Storage Buckets",
  kindServiceWorkers: "Service Workers",
  kindCookies: "Cookies",
  kindHttpCache: "HTTP Cache",
  kindOther: "Other / Unattributed",
};

const ko: TranslationDictionary = {
  appName: "FrilDisk",
  appTagline: "탐색. 분석. 정리.",
  navOverview: "개요",
  navSites: "사이트",
  navInspector: "인스펙터",
  navHistory: "기록",
  navSnapshots: "스냅샷",
  navRules: "규칙",
  navSettings: "설정",
  actionScanCurrent: "현재 탭 스캔",
  actionScanOpenTabs: "열린 탭 스캔",
  actionRefresh: "새로고침",
  actionCancel: "취소",
  actionInspect: "검사",
  actionReviewCleanup: "정리 검토",
  actionOpenDashboard: "대시보드 열기",
  actionProtect: "보호",
  actionUnprotect: "보호 해제",
  actionDelete: "삭제",
  actionExport: "내보내기",
  actionDownload: "다운로드",
  actionConfirm: "확인",
  actionClose: "닫기",
  statusMeasured: "측정됨",
  statusEstimated: "추정치",
  statusStale: "만료됨",
  statusNotScanned: "스캔 안 됨",
  statusUnavailable: "사용 불가",
  statusProtected: "보호됨",
  labelUnknown: "알 수 없음",
  labelEstimatedUsage: "추정 사용량",
  labelMeasuredSites: "측정된 사이트",
  labelKnownOrigins: "알려진 출처",
  labelScannedOrigins: "스캔된 출처",
  labelLastScanned: "마지막 스캔",
  labelCoverageNotice:
    "권한이 허용되어 측정된 출처만 표시합니다. 전체 브라우저 물리 디스크 용량이 아닙니다.",
  labelNoSitesScanned:
    "아직 스캔된 사이트가 없습니다. 현재 탭 또는 열린 탭을 스캔하세요.",
  labelRestrictedPage: "브라우저 내부 또는 제한된 URL은 스캔할 수 없습니다.",
  labelPermissionRequired:
    "이 사이트를 스캔하려면 사이트 접근 권한이 필요합니다.",
  labelGrantHostPermission: "사이트 접근 허용",
  labelRevokeHostPermission: "선택적 사이트 권한 철회",
  cleanupTitle: "안전한 정리 검토",
  cleanupModeCache: "캐시 정리",
  cleanupModeSelective: "선택 정리",
  cleanupModeSiteReset: "사이트 초기화",
  cleanupCookiesNotice: "쿠키는 보존되며 FrilDisk에서 삭제하지 않습니다.",
  cleanupLoginWarning:
    "쿠키 보존이 로그인 유지를 보장하지 않습니다. 앱이 Local Storage나 IndexedDB에 토큰을 저장할 수 있습니다.",
  cleanupOfflineWarning:
    "OPFS, IndexedDB 또는 Cache Storage를 삭제하면 오프라인 문서나 저장되지 않은 작업이 영구 손실될 수 있습니다.",
  cleanupProtectedBlocked:
    "보호된 출처입니다. 정리하려면 설정에서 보호를 해제하세요.",
  cleanupRiskCheckbox:
    "사이트 초기화가 이 출처의 지원되는 저장소를 모두 삭제하며 되돌릴 수 없음을 이해했습니다.",
  cleanupConfirmButton: "범위 지정 정리 실행",
  cleanupRecoverable: "예상 확보 용량",
  cleanupUnknownTargets: "크기를 알 수 없는 대상",
  snapshotMetadataTitle: "메타데이터 스냅샷 (JSON)",
  snapshotMetadataNotice:
    "경로, 크기 및 구조만 기록합니다. 복원 가능한 백업이 아닙니다.",
  snapshotFullTitle: "전체 스냅샷 (ZIP)",
  snapshotFullNotice:
    "선택한 파일과 레코드를 SHA-256 해시와 함께 저장합니다. 쿠키는 제외되지만 데이터 내에 민감 정보가 포함될 수 있습니다.",
  snapshotDiffTitle: "스냅샷 비교",
  snapshotRestoreTitle: "선택적 복원",
  snapshotRestoreWarning:
    "복원은 원자적이지 않으며 롤백이 보장되지 않습니다. 쿠키와 메모리 상태는 복원되지 않습니다.",
  rulesTitle: "저장소 규칙",
  rulesAutoDeleteNotice:
    "기본 동작은 알림 또는 정리 계획 준비입니다. 자동 정리는 명시적으로 허용된 Cache Storage에만 제한됩니다.",
  rulesCreate: "규칙 만들기",
  rulesRunNow: "지금 규칙 평가",
  settingsTitle: "설정 및 권한",
  settingsTheme: "테마",
  settingsLanguage: "언어",
  settingsUnits: "용량 단위",
  settingsPassiveScan: "선택적 자동 스캔",
  settingsPassiveScanDesc:
    "선택적 사이트 권한이 허용된 경우 방문한 사이트의 출처 메타데이터만 측정합니다. 시크릿 탭은 제외됩니다.",
  settingsMaskSensitive: "기본적으로 민감한 키 및 헤더 마스킹",
  settingsPermissions: "확장 프로그램 권한",
  settingsProtectedOrigins: "보호된 출처",
  settingsHistoryRetention: "기록 보관 기간 (일)",
  settingsClearHistory: "기록 삭제",
  inspectorSelectTab: "대상 탭 / 출처",
  inspectorReadOnlyBanner:
    "기본 읽기 전용 모드입니다. 모든 검사 콘텐츠는 실행되지 않는 데이터로 표시됩니다.",
  inspectorNoTabs:
    "검사할 수 있는 HTTP(S) 탭이 열려 있지 않습니다. 웹사이트 탭을 여세요.",
  kindOpfs: "OPFS",
  kindIndexedDb: "IndexedDB",
  kindCacheStorage: "Cache Storage",
  kindLocalStorage: "Local Storage",
  kindSessionStorage: "Session Storage",
  kindStorageBuckets: "Storage Buckets",
  kindServiceWorkers: "Service Workers",
  kindCookies: "쿠키",
  kindHttpCache: "HTTP 캐시",
  kindOther: "기타 / 미분류",
};

const ja: TranslationDictionary = {
  appName: "FrilDisk",
  appTagline: "発見. 検査. 解放.",
  navOverview: "概要",
  navSites: "サイト",
  navInspector: "インスペクター",
  navHistory: "履歴",
  navSnapshots: "スナップショット",
  navRules: "ルール",
  navSettings: "設定",
  actionScanCurrent: "現在のタブをスキャン",
  actionScanOpenTabs: "開いているタブをスキャン",
  actionRefresh: "更新",
  actionCancel: "キャンセル",
  actionInspect: "検査",
  actionReviewCleanup: "クリーンアップ確認",
  actionOpenDashboard: "ダッシュボードを開く",
  actionProtect: "保護",
  actionUnprotect: "保護解除",
  actionDelete: "削除",
  actionExport: "エクスポート",
  actionDownload: "ダウンロード",
  actionConfirm: "確定",
  actionClose: "閉じる",
  statusMeasured: "計測済み",
  statusEstimated: "推定値",
  statusStale: "古いデータ",
  statusNotScanned: "未スキャン",
  statusUnavailable: "利用不可",
  statusProtected: "保護済み",
  labelUnknown: "不明",
  labelEstimatedUsage: "推定使用量",
  labelMeasuredSites: "計測済みサイト",
  labelKnownOrigins: "既知のオリジン",
  labelScannedOrigins: "スキャン済みオリジン",
  labelLastScanned: "最終スキャン",
  labelCoverageNotice:
    "許可され計測されたオリジンのみを表示します。ブラウザ全体の物理ディスク使用量ではありません。",
  labelNoSitesScanned:
    "まだスキャンされたサイトがありません。現在のタブまたは開いているタブをスキャンしてください。",
  labelRestrictedPage:
    "ブラウザ内部または制限されたURLのためスキャンできません。",
  labelPermissionRequired:
    "このサイトをスキャンするにはアクセス権限が必要です。",
  labelGrantHostPermission: "サイトアクセスを許可",
  labelRevokeHostPermission: "オプションのサイト権限を取り消す",
  cleanupTitle: "安全なクリーンアップ確認",
  cleanupModeCache: "キャッシュ整理",
  cleanupModeSelective: "選択クリーンアップ",
  cleanupModeSiteReset: "サイトリセット",
  cleanupCookiesNotice: "Cookieは保持され、FrilDiskによって削除されません。",
  cleanupLoginWarning:
    "Cookieを保持してもログイン維持は保証されません。トークンがLocal StorageやIndexedDBに保存されている場合があります。",
  cleanupOfflineWarning:
    "OPFS、IndexedDB、Cache Storageを削除すると、オフラインデータや未保存の作業が失われる可能性があります。",
  cleanupProtectedBlocked:
    "このオリジンは保護されています。実行するには設定で保護を解除してください。",
  cleanupRiskCheckbox:
    "サイトリセットによりこのオリジンの対応ストレージがすべて削除され、元に戻せないことを理解しました。",
  cleanupConfirmButton: "スコープ指定クリーンアップを実行",
  cleanupRecoverable: "解放見込み",
  cleanupUnknownTargets: "サイズ不明の対象",
  snapshotMetadataTitle: "メタデータスナップショット (JSON)",
  snapshotMetadataNotice:
    "パス、サイズ、構造のみを記録します。復元可能なバックアップではありません。",
  snapshotFullTitle: "フルスナップショット (ZIP)",
  snapshotFullNotice:
    "選択したファイルとレコードをSHA-256ハッシュ付きで保存します。Cookieは除外されますが、機密データが含まれる場合があります。",
  snapshotDiffTitle: "スナップショット比較",
  snapshotRestoreTitle: "選択的復元",
  snapshotRestoreWarning:
    "復元はアトミックではなくロールバックは保証されません。Cookieやメモリ上の状態は復元されません。",
  rulesTitle: "ストレージルール",
  rulesAutoDeleteNotice:
    "既定は通知または計画作成です。自動削除は明示的に許可されたCache Storageのみに限定されます。",
  rulesCreate: "ルール作成",
  rulesRunNow: "今すぐルールを評価",
  settingsTitle: "設定と権限",
  settingsTheme: "テーマ",
  settingsLanguage: "言語",
  settingsUnits: "容量単位",
  settingsPassiveScan: "オプトイン自動スキャン",
  settingsPassiveScanDesc:
    "オプションのサイト権限がある場合、訪問サイトのオリジンメタデータのみを計測します。シークレットタブは除外されます。",
  settingsMaskSensitive: "機密キーとヘッダーを既定でマスク",
  settingsPermissions: "拡張機能の権限",
  settingsProtectedOrigins: "保護されたオリジン",
  settingsHistoryRetention: "履歴の保持期間（日）",
  settingsClearHistory: "履歴を削除",
  inspectorSelectTab: "対象タブ / オリジン",
  inspectorReadOnlyBanner:
    "既定で読み取り専用です。検査コンテンツは実行されない安全なデータとして表示されます。",
  inspectorNoTabs:
    "検査可能なHTTP(S)タブが開いていません。ウェブサイトのタブを開いてください。",
  kindOpfs: "OPFS",
  kindIndexedDb: "IndexedDB",
  kindCacheStorage: "Cache Storage",
  kindLocalStorage: "Local Storage",
  kindSessionStorage: "Session Storage",
  kindStorageBuckets: "Storage Buckets",
  kindServiceWorkers: "Service Workers",
  kindCookies: "Cookie",
  kindHttpCache: "HTTPキャッシュ",
  kindOther: "その他 / 未分類",
};

const DICTIONARIES: Record<LocaleCode, TranslationDictionary> = { en, ko, ja };

export function getMessages(locale: LocaleCode): TranslationDictionary {
  return DICTIONARIES[locale] ?? en;
}

export function getStorageKindLabel(
  kind: StorageKind,
  locale: LocaleCode,
): string {
  const m = getMessages(locale);
  switch (kind) {
    case "opfs":
      return m.kindOpfs;
    case "indexeddb":
      return m.kindIndexedDb;
    case "cache-storage":
      return m.kindCacheStorage;
    case "local-storage":
      return m.kindLocalStorage;
    case "session-storage":
      return m.kindSessionStorage;
    case "storage-buckets":
      return m.kindStorageBuckets;
    case "service-workers":
      return m.kindServiceWorkers;
    case "cookies":
      return m.kindCookies;
    case "http-cache":
      return m.kindHttpCache;
    case "other":
      return m.kindOther;
  }
}

/**
 * Format a byte count using explicit binary (KiB/MiB/GiB) or decimal (KB/MB/GB) units.
 * Null/unknown values NEVER display as "0 B" — they return the localized "Unknown" label.
 */
export function formatBytes(
  bytes: number | null | undefined,
  unitSystem: ByteUnitSystem = "binary",
  locale: LocaleCode = "en",
): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return getMessages(locale).labelUnknown;
  }
  const abs = Math.abs(bytes);
  const sign = bytes < 0 ? "-" : "";
  if (abs === 0) return "0 B";

  const base = unitSystem === "binary" ? 1024 : 1000;
  const units =
    unitSystem === "binary"
      ? ["B", "KiB", "MiB", "GiB", "TiB"]
      : ["B", "KB", "MB", "GB", "TB"];

  let unitIdx = 0;
  let value = abs;
  while (value >= base && unitIdx < units.length - 1) {
    value /= base;
    unitIdx += 1;
  }

  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits:
      unitIdx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2,
  }).format(value);

  return `${sign}${formatted} ${units[unitIdx]!}`;
}

export function formatTimestamp(
  ts: number | null | undefined,
  locale: LocaleCode = "en",
): string {
  if (!ts) return getMessages(locale).labelUnknown;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "short",
      timeStyle: "medium",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString();
  }
}

export function formatNumber(
  val: number | null | undefined,
  locale: LocaleCode = "en",
): string {
  if (val === null || val === undefined || !Number.isFinite(val)) {
    return getMessages(locale).labelUnknown;
  }
  return new Intl.NumberFormat(locale).format(val);
}
