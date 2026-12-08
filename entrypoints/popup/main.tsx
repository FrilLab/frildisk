import {
  ExternalLink,
  HardDrive,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  formatBytes,
  formatTimestamp,
  getMessages,
  getStorageKindLabel,
} from "../../core/i18n";
import {
  isMeasurementStale,
  primaryDisplayBytes,
} from "../../core/measurement/normalize";
import { DEFAULT_SETTINGS } from "../../core/persistence/settings";
import { formatOriginLabel } from "../../core/storage/origin";
import type { FrilDiskSettings } from "../../core/storage/types";
import {
  type ActiveTabState,
  sendRequest,
} from "../../core/transport/protocol";
import { CleanupDialog } from "../../ui/components/CleanupDialog";
import {
  Button,
  ErrorAlert,
  FrilDiskWordmark,
  InfoBanner,
  ProtectedBadge,
  StatusBadge,
} from "../../ui/components/primitives";
import { useTheme } from "../../ui/hooks/useTheme";
import "./style.css";

function PopupApp() {
  const [settings, setSettings] = useState<FrilDiskSettings>(DEFAULT_SETTINGS);
  const [tabState, setTabState] = useState<ActiveTabState | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);

  useTheme(settings.theme);
  const t = getMessages(settings.locale);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [sRes, tRes] = await Promise.all([
      sendRequest({ type: "GET_SETTINGS" }),
      sendRequest({ type: "GET_ACTIVE_TAB_STATE" }),
    ]);
    if (sRes.ok) setSettings(sRes.data);
    if (tRes.ok) setTabState(tRes.data);
    else setError(tRes.error.message);
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleScan() {
    setScanning(true);
    setError(null);
    const res = await sendRequest({ type: "SCAN_CURRENT_TAB" });
    setScanning(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    await refresh();
  }

  const record = tabState?.record ?? null;
  const measurement = record?.measurement ?? null;
  const primary = primaryDisplayBytes(measurement);
  const isStale =
    measurement !== null &&
    isMeasurementStale(measurement, settings.staleAfterMinutes);
  const visibleBreakdown =
    measurement?.breakdown.filter(
      (b) => b.bytes !== null || b.status === "unavailable",
    ) ?? [];
  const maxBreakdown = Math.max(
    ...visibleBreakdown.map((b) => b.bytes ?? 0),
    1,
  );

  return (
    <main className="flex flex-col gap-3 p-3.5">
      {/* Header */}
      <header className="flex items-center justify-between border-b pb-2.5">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#1186CE] text-white">
            <HardDrive className="h-4 w-4" />
          </div>
          <div>
            <h1 className="flex items-center leading-none">
              <FrilDiskWordmark className="h-5" />
            </h1>
            <p className="text-[11px] fd-text-muted">{t.appTagline}</p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            title={t.navSettings}
            aria-label={t.navSettings}
            onClick={() =>
              void sendRequest({ type: "OPEN_DASHBOARD", hash: "settings" })
            }
          >
            <Settings className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void sendRequest({ type: "OPEN_DASHBOARD" })}
          >
            <ExternalLink className="h-3 w-3" />
            {t.actionOpenDashboard}
          </Button>
        </div>
      </header>

      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      {loading ? (
        <div className="py-8 text-center text-xs fd-text-muted">Loading...</div>
      ) : tabState?.restricted || !tabState?.tab ? (
        <InfoBanner>
          {tabState?.restrictedReason ?? t.labelRestrictedPage}
        </InfoBanner>
      ) : (
        <>
          {/* Current site card */}
          <section className="fd-surface rounded-lg p-3 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate font-mono text-xs font-semibold">
                  {formatOriginLabel(tabState.tab.origin)}
                </div>
                <div className="truncate text-[11px] fd-text-muted">
                  {tabState.tab.origin}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {record?.protected && (
                  <ProtectedBadge locale={settings.locale} />
                )}
                <StatusBadge
                  status={
                    measurement
                      ? isStale
                        ? "stale"
                        : measurement.status
                      : "not-scanned"
                  }
                  locale={settings.locale}
                />
              </div>
            </div>

            <div className="flex items-baseline justify-between border-t pt-2">
              <div>
                <div className="text-[11px] fd-text-muted">
                  {t.labelEstimatedUsage}
                </div>
                <div className="text-xl font-bold tracking-tight">
                  {formatBytes(
                    primary.bytes,
                    settings.unitSystem,
                    settings.locale,
                  )}
                </div>
              </div>
              <div className="text-right text-[11px] fd-text-muted">
                <div>{t.labelLastScanned}</div>
                <div>
                  {formatTimestamp(record?.lastScannedAt, settings.locale)}
                </div>
              </div>
            </div>

            {isStale && (
              <InfoBanner tone="warning">
                Measurement is stale. Refresh to read current site storage.
              </InfoBanner>
            )}

            {/* Breakdown bars */}
            {measurement ? (
              <div className="space-y-1.5 border-t pt-2">
                {visibleBreakdown.slice(0, 6).map((b) => {
                  const pct =
                    b.bytes !== null
                      ? Math.min(100, (b.bytes / maxBreakdown) * 100)
                      : 0;
                  return (
                    <div key={b.kind} className="space-y-0.5 text-[11px]">
                      <div className="flex justify-between">
                        <span>
                          {getStorageKindLabel(b.kind, settings.locale)}
                        </span>
                        <span className="font-mono">
                          {formatBytes(
                            b.bytes,
                            settings.unitSystem,
                            settings.locale,
                          )}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded bg-[var(--fd-surface-muted)]">
                        <div
                          className="h-full rounded bg-[#1186CE]"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="rounded bg-[var(--fd-surface-muted)] p-2.5 text-xs fd-text-muted">
                Click <strong>{t.actionScanCurrent}</strong> to measure this
                site&apos;s browser storage locally.
              </div>
            )}
          </section>

          {/* Action buttons */}
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="primary"
              disabled={scanning}
              onClick={() => void handleScan()}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`}
              />
              {measurement ? t.actionRefresh : t.actionScanCurrent}
            </Button>
            <Button
              variant="secondary"
              onClick={() =>
                void sendRequest({
                  type: "OPEN_SIDE_PANEL",
                  tabId: tabState.tab!.tabId,
                })
              }
            >
              <Search className="h-3.5 w-3.5" />
              {t.actionInspect}
            </Button>
            <Button
              variant="outline"
              disabled={!measurement || Boolean(record?.protected)}
              onClick={() => setCleanupOpen(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t.actionReviewCleanup}
            </Button>
            <Button
              variant="outline"
              onClick={async () => {
                await sendRequest({
                  type: "SET_ORIGIN_PROTECTED",
                  origin: tabState.tab!.origin,
                  protected: !record?.protected,
                });
                await refresh();
              }}
            >
              <Shield className="h-3.5 w-3.5" />
              {record?.protected ? t.actionUnprotect : t.actionProtect}
            </Button>
          </div>
        </>
      )}

      <footer className="border-t pt-2 text-[10px] fd-text-muted">
        {t.labelCoverageNotice}
      </footer>

      {tabState?.tab && (
        <CleanupDialog
          open={cleanupOpen}
          onClose={() => setCleanupOpen(false)}
          origin={tabState.tab.origin}
          tabId={tabState.tab.tabId}
          locale={settings.locale}
          unitSystem={settings.unitSystem}
          onCompleted={() => void refresh()}
        />
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Popup root is missing");
createRoot(root).render(<PopupApp />);
