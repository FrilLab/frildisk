import {
  Camera,
  Clock,
  Globe,
  HardDrive,
  LayoutDashboard,
  Moon,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Sun,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { getMessages } from "../../core/i18n";
import { DEFAULT_SETTINGS } from "../../core/persistence/settings";
import type {
  ActivitySample,
  CleanupLogEntry,
  FrilDiskSettings,
  HistoryEntry,
  LocaleCode,
} from "../../core/storage/types";
import {
  type ExtensionOverviewState,
  type OpenTabTarget,
  sendRequest,
} from "../../core/transport/protocol";
import { CleanupDialog } from "../components/CleanupDialog";
import {
  Button,
  ErrorAlert,
  FrilDiskWordmark,
  Input,
  Select,
} from "../components/primitives";
import { useTheme } from "../hooks/useTheme";
import { StorageInspectorApp } from "../inspector/StorageInspectorApp";
import { HistoryView } from "./views/HistoryView";
import { OverviewView } from "./views/OverviewView";
import { RulesView } from "./views/RulesView";
import { SettingsView } from "./views/SettingsView";
import { SitesView } from "./views/SitesView";
import { SnapshotsView } from "./views/SnapshotsView";

type Section =
  | "overview"
  | "sites"
  | "inspector"
  | "history"
  | "snapshots"
  | "rules"
  | "settings";

function parseInitialSection(): Section {
  const hash = window.location.hash.replace(/^#/, "");
  const valid: Section[] = [
    "overview",
    "sites",
    "inspector",
    "history",
    "snapshots",
    "rules",
    "settings",
  ];
  return valid.includes(hash as Section) ? (hash as Section) : "overview";
}

export function DashboardApp() {
  const [section, setSection] = useState<Section>(parseInitialSection);
  const [overview, setOverview] = useState<ExtensionOverviewState | null>(null);
  const [openTabs, setOpenTabs] = useState<OpenTabTarget[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [cleanupLogs, setCleanupLogs] = useState<CleanupLogEntry[]>([]);
  const [activity, setActivity] = useState<ActivitySample[]>([]);
  const [search, setSearch] = useState("");
  const [inspectorOrigin, setInspectorOrigin] = useState<string | undefined>(
    undefined,
  );
  const [cleanupTarget, setCleanupTarget] = useState<{
    origin: string;
    tabId: number | null;
  } | null>(null);
  const [scanReqId, setScanReqId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const settings: FrilDiskSettings = overview?.settings ?? DEFAULT_SETTINGS;
  useTheme(settings.theme);
  const t = getMessages(settings.locale);

  const refreshAll = useCallback(async () => {
    const [stateRes, tabsRes, histRes, clogRes, actRes] = await Promise.all([
      sendRequest({ type: "GET_STATE" }),
      sendRequest({ type: "LIST_OPEN_TABS" }),
      sendRequest({ type: "GET_HISTORY" }),
      sendRequest({ type: "GET_CLEANUP_LOGS" }),
      sendRequest({ type: "GET_ACTIVITY_SAMPLES" }),
    ]);
    if (stateRes.ok) setOverview(stateRes.data);
    else setError(stateRes.error.message);
    if (tabsRes.ok) setOpenTabs(tabsRes.data);
    if (histRes.ok) setHistory(histRes.data);
    if (clogRes.ok) setCleanupLogs(clogRes.data);
    if (actRes.ok) setActivity(actRes.data);
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  function navigate(next: Section) {
    setSection(next);
    window.location.hash = next;
  }

  async function updateSettings(patch: Partial<FrilDiskSettings>) {
    const res = await sendRequest({ type: "UPDATE_SETTINGS", patch });
    if (res.ok) await refreshAll();
    else setError(res.error.message);
  }

  async function handleScanOpenTabs() {
    setError(null);
    if (!overview?.capabilities.hasHostPermission) {
      try {
        const granted = await chrome.permissions.request({
          origins: ["http://*/*", "https://*/*"],
        });
        if (!granted) {
          setError(
            "Site access permission was declined. You can still scan the active tab from the popup.",
          );
          return;
        }
      } catch {
        // Proceed with already permitted tabs
      }
    }
    const reqId = `open-scan-${Date.now()}`;
    setScanReqId(reqId);
    const res = await sendRequest({ type: "SCAN_OPEN_TABS", requestId: reqId });
    setScanReqId(null);
    if (!res.ok) setError(res.error.message);
    await refreshAll();
  }

  const navItems: {
    id: Section;
    label: string;
    icon: typeof LayoutDashboard;
  }[] = [
    { id: "overview", label: t.navOverview, icon: LayoutDashboard },
    { id: "sites", label: t.navSites, icon: Globe },
    { id: "inspector", label: t.navInspector, icon: Search },
    { id: "history", label: t.navHistory, icon: Clock },
    { id: "snapshots", label: t.navSnapshots, icon: Camera },
    { id: "rules", label: t.navRules, icon: SlidersHorizontal },
    { id: "settings", label: t.navSettings, icon: Settings },
  ];

  return (
    <div className="flex min-h-screen">
      {/* Left Sidebar */}
      <aside className="fd-surface flex w-52 shrink-0 flex-col border-r p-3">
        <div className="mb-4 flex items-center gap-2 px-1">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#1186CE] text-white">
            <HardDrive className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center leading-none">
              <FrilDiskWordmark className="h-5" />
            </div>
            <div className="text-[10px] fd-text-muted">{t.appTagline}</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1" aria-label="Main navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.id)}
                className={`flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-xs font-medium transition-colors ${
                  active
                    ? "bg-[#1186CE] text-white"
                    : "hover:bg-[var(--fd-surface-muted)]"
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="mt-4 rounded-md border p-2 text-[10px] fd-text-muted space-y-1">
          <div className="font-semibold text-[var(--fd-text)]">Local-First</div>
          <div>No accounts, servers, or telemetry. v2.0.0-rc.2</div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="fd-surface sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Input
              placeholder="Search measured origins..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                if (section === "overview" && e.target.value.trim()) {
                  navigate("sites");
                }
              }}
              className="w-56"
            />
            {scanReqId ? (
              <Button
                size="sm"
                variant="danger"
                onClick={() =>
                  void sendRequest({
                    type: "ABORT_OPERATION",
                    requestId: scanReqId,
                  })
                }
              >
                {t.actionCancel}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                onClick={() => void handleScanOpenTabs()}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t.actionScanOpenTabs} ({openTabs.length})
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => void refreshAll()}
            >
              {t.actionRefresh}
            </Button>
          </div>

          <div className="flex items-center gap-1.5">
            <Select
              aria-label="Language"
              value={settings.locale}
              onChange={(e) =>
                void updateSettings({ locale: e.target.value as LocaleCode })
              }
            >
              <option value="en">EN</option>
              <option value="ko">KO</option>
              <option value="ja">JA</option>
            </Select>
            <Button
              size="sm"
              variant="ghost"
              aria-label="Toggle dark mode"
              onClick={() =>
                void updateSettings({
                  theme: settings.theme === "dark" ? "light" : "dark",
                })
              }
            >
              {settings.theme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>
          </div>
        </header>

        <main className="flex-1 p-4 space-y-4">
          {error && (
            <ErrorAlert message={error} onDismiss={() => setError(null)} />
          )}

          {section === "overview" && (
            <OverviewView
              origins={overview?.origins ?? []}
              openTabs={openTabs}
              settings={settings}
              onInspectOrigin={(origin) => {
                setInspectorOrigin(origin);
                navigate("inspector");
              }}
            />
          )}

          {section === "sites" && (
            <SitesView
              origins={overview?.origins ?? []}
              openTabs={openTabs}
              search={search}
              settings={settings}
              onInspectOrigin={(origin) => {
                setInspectorOrigin(origin);
                navigate("inspector");
              }}
              onOpenCleanup={setCleanupTarget}
              onRefresh={refreshAll}
            />
          )}

          {section === "inspector" && (
            <StorageInspectorApp
              locale={settings.locale}
              unitSystem={settings.unitSystem}
              maskSensitiveByDefault={settings.maskSensitiveValuesByDefault}
              {...(inspectorOrigin ? { initialOrigin: inspectorOrigin } : {})}
            />
          )}

          {section === "history" && (
            <HistoryView
              history={history}
              cleanupLogs={cleanupLogs}
              activity={activity}
              settings={settings}
            />
          )}

          {section === "snapshots" && (
            <SnapshotsView
              openTabs={openTabs}
              locale={settings.locale}
              unitSystem={settings.unitSystem}
            />
          )}

          {section === "rules" && (
            <RulesView
              locale={settings.locale}
              unitSystem={settings.unitSystem}
              hasAlarms={overview?.capabilities.hasAlarms ?? false}
              hasNotifications={
                overview?.capabilities.hasNotifications ?? false
              }
              pendingPlans={overview?.pendingPlans ?? []}
              onPermissionsChanged={() => void refreshAll()}
            />
          )}

          {section === "settings" && (
            <SettingsView
              settings={settings}
              capabilities={
                overview?.capabilities ?? {
                  hasHostPermission: false,
                  hasAlarms: false,
                  hasNotifications: false,
                  hasDownloads: false,
                }
              }
              onUpdate={updateSettings}
              onPermissionsChanged={() => void refreshAll()}
            />
          )}
        </main>
      </div>

      {cleanupTarget && (
        <CleanupDialog
          open={true}
          onClose={() => setCleanupTarget(null)}
          origin={cleanupTarget.origin}
          tabId={cleanupTarget.tabId}
          locale={settings.locale}
          unitSystem={settings.unitSystem}
          onCompleted={() => void refreshAll()}
        />
      )}
    </div>
  );
}
