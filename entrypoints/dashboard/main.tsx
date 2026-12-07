import {
  Activity,
  Camera,
  Clock,
  Globe,
  HardDrive,
  LayoutDashboard,
  Moon,
  RefreshCw,
  Search,
  Settings,
  Shield,
  SlidersHorizontal,
  Sun,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  computeFastestGrowingOrigins,
  computeStorageTrends,
} from "../../core/history/analytics";
import {
  formatBytes,
  formatNumber,
  formatTimestamp,
  getMessages,
  getStorageKindLabel,
} from "../../core/i18n";
import {
  isMeasurementStale,
  primaryDisplayBytes,
} from "../../core/measurement/normalize";
import { DEFAULT_SETTINGS } from "../../core/persistence/settings";
import { formatOriginLabel, originsEqual } from "../../core/storage/origin";
import type {
  ActivitySample,
  CleanupLogEntry,
  FrilDiskSettings,
  HistoryEntry,
  LocaleCode,
  OriginScanRecord,
  StorageKind,
} from "../../core/storage/types";
import {
  type ExtensionOverviewState,
  type OpenTabTarget,
  sendRequest,
} from "../../core/transport/protocol";
import { CleanupDialog } from "../../ui/components/CleanupDialog";
import { GrowthChart } from "../../ui/components/GrowthChart";
import {
  Badge,
  Button,
  Card,
  ErrorAlert,
  InfoBanner,
  Input,
  ProtectedBadge,
  Select,
  StatusBadge,
} from "../../ui/components/primitives";
import { StorageTreemap } from "../../ui/components/Treemap";
import { useTheme } from "../../ui/hooks/useTheme";
import { StorageInspectorApp } from "../../ui/inspector/StorageInspectorApp";
import "../../ui/theme.css";
import { RulesView } from "./RulesView";
import { SettingsView } from "./SettingsView";
import { SnapshotsView } from "./SnapshotsView";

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

function DashboardApp() {
  const [section, setSection] = useState<Section>(parseInitialSection);
  const [overview, setOverview] = useState<ExtensionOverviewState | null>(null);
  const [openTabs, setOpenTabs] = useState<OpenTabTarget[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [cleanupLogs, setCleanupLogs] = useState<CleanupLogEntry[]>([]);
  const [activity, setActivity] = useState<ActivitySample[]>([]);

  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<StorageKind | "all">("all");
  const [sortBy, setSortBy] = useState<"size" | "origin" | "time">("size");
  const [groupBySite, setGroupBySite] = useState(false);
  const [selectedOrigins, setSelectedOrigins] = useState<Set<string>>(
    new Set(),
  );
  const [selectedTreemapId, setSelectedTreemapId] = useState<string | null>(
    null,
  );
  const [inspectorOrigin, setInspectorOrigin] = useState<string | undefined>(
    undefined,
  );
  const [cleanupTarget, setCleanupTarget] = useState<{
    origin: string;
    tabId: number | null;
  } | null>(null);
  const [granularity, setGranularity] = useState<"daily" | "weekly">("daily");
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
    // Request optional host permission if not yet granted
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
        // Proceed with whatever tabs are already permitted
      }
    }
    const reqId = `open-scan-${Date.now()}`;
    setScanReqId(reqId);
    const res = await sendRequest({ type: "SCAN_OPEN_TABS", requestId: reqId });
    setScanReqId(null);
    if (!res.ok) setError(res.error.message);
    await refreshAll();
  }

  const origins = overview?.origins ?? [];

  const totalMeasuredBytes = useMemo(() => {
    let sum = 0;
    let any = false;
    for (const r of origins) {
      const b = primaryDisplayBytes(r.measurement).bytes;
      if (b !== null) {
        sum += b;
        any = true;
      }
    }
    return any ? sum : null;
  }, [origins]);

  const scannedCount = useMemo(
    () => origins.filter((r) => r.measurement !== null).length,
    [origins],
  );

  const lastScanTime = useMemo(() => {
    const times = origins
      .map((r) => r.lastScannedAt)
      .filter((x): x is number => x !== null);
    return times.length > 0 ? Math.max(...times) : null;
  }, [origins]);

  const categoryTotals = useMemo(() => {
    const map = new Map<StorageKind, number>();
    for (const r of origins) {
      if (!r.measurement) continue;
      for (const b of r.measurement.breakdown) {
        if (b.bytes !== null && b.bytes > 0) {
          map.set(b.kind, (map.get(b.kind) ?? 0) + b.bytes);
        }
      }
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [origins]);

  const treemapItems = useMemo(() => {
    if (groupBySite) {
      const grouped = new Map<string, number>();
      for (const r of origins) {
        const b = primaryDisplayBytes(r.measurement).bytes;
        if (b !== null && b > 0) {
          grouped.set(r.siteGroup, (grouped.get(r.siteGroup) ?? 0) + b);
        }
      }
      return Array.from(grouped.entries()).map(([group, bytes], idx) => ({
        id: group,
        label: group,
        bytes,
        colorIndex: idx,
      }));
    }
    return origins
      .map((r, idx) => ({
        id: r.origin,
        label: formatOriginLabel(r.origin),
        bytes: primaryDisplayBytes(r.measurement).bytes ?? 0,
        colorIndex: idx,
      }))
      .filter((i) => i.bytes > 0);
  }, [origins, groupBySite]);

  const filteredSites = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = origins.filter((r) => {
      if (
        q &&
        !r.origin.toLowerCase().includes(q) &&
        !r.siteGroup.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (kindFilter !== "all") {
        const hasKind = r.measurement?.breakdown.some(
          (b) => b.kind === kindFilter && b.bytes !== null && b.bytes > 0,
        );
        if (!hasKind) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      if (sortBy === "origin") return a.origin.localeCompare(b.origin);
      if (sortBy === "time")
        return (b.lastScannedAt ?? 0) - (a.lastScannedAt ?? 0);
      const ab = primaryDisplayBytes(a.measurement).bytes ?? -1;
      const bb = primaryDisplayBytes(b.measurement).bytes ?? -1;
      return bb - ab;
    });
    return list;
  }, [origins, search, kindFilter, sortBy]);

  const trendBuckets = useMemo(
    () => computeStorageTrends(history, granularity),
    [history, granularity],
  );
  const fastestGrowing = useMemo(
    () => computeFastestGrowingOrigins(history, 7),
    [history],
  );

  function findTabForOrigin(origin: string): number | null {
    return openTabs.find((x) => originsEqual(x.origin, origin))?.tabId ?? null;
  }

  function openInspectorForOrigin(origin: string) {
    setInspectorOrigin(origin);
    navigate("inspector");
  }

  async function batchProtect(protect: boolean) {
    for (const origin of selectedOrigins) {
      await sendRequest({
        type: "SET_ORIGIN_PROTECTED",
        origin,
        protected: protect,
      });
    }
    setSelectedOrigins(new Set());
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
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-[#1186CE] text-white">
            <HardDrive className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-bold leading-tight">
              <span className="text-[#1186CE]">Fril</span>Disk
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
          <div>No accounts, servers, or telemetry. v2.0.0-rc.1</div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Toolbar */}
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

          {/* ======================== OVERVIEW ======================== */}
          {section === "overview" && (
            <div className="space-y-4">
              <InfoBanner>{t.labelCoverageNotice}</InfoBanner>

              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Card>
                  <div className="text-[11px] fd-text-muted">
                    {t.labelEstimatedUsage} ({t.labelMeasuredSites})
                  </div>
                  <div className="mt-1 text-xl font-bold">
                    {formatBytes(
                      totalMeasuredBytes,
                      settings.unitSystem,
                      settings.locale,
                    )}
                  </div>
                </Card>
                <Card>
                  <div className="text-[11px] fd-text-muted">
                    {t.labelScannedOrigins} / {t.labelKnownOrigins}
                  </div>
                  <div className="mt-1 text-xl font-bold">
                    {formatNumber(scannedCount, settings.locale)} /{" "}
                    {formatNumber(origins.length, settings.locale)}
                  </div>
                </Card>
                <Card>
                  <div className="text-[11px] fd-text-muted">
                    Open Authorized Tabs
                  </div>
                  <div className="mt-1 text-xl font-bold">
                    {formatNumber(openTabs.length, settings.locale)}
                  </div>
                </Card>
                <Card>
                  <div className="text-[11px] fd-text-muted">
                    {t.labelLastScanned}
                  </div>
                  <div className="mt-1 text-xs font-semibold">
                    {formatTimestamp(lastScanTime, settings.locale)}
                  </div>
                </Card>
              </div>

              <Card className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">
                    Storage Usage Treemap ({t.labelMeasuredSites})
                  </h2>
                  <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={groupBySite}
                      onChange={(e) => setGroupBySite(e.target.checked)}
                    />
                    <span>Group by domain</span>
                  </label>
                </div>
                <StorageTreemap
                  items={treemapItems}
                  selectedId={selectedTreemapId}
                  onSelect={(id) => {
                    setSelectedTreemapId(id);
                    if (!groupBySite) openInspectorForOrigin(id);
                  }}
                  unitSystem={settings.unitSystem}
                  locale={settings.locale}
                />
              </Card>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Card className="space-y-2.5">
                  <h3 className="text-xs font-semibold">
                    Storage Type Distribution
                  </h3>
                  {categoryTotals.length === 0 ? (
                    <div className="py-4 text-xs fd-text-muted">
                      {t.labelNoSitesScanned}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {categoryTotals.map(([kind, bytes]) => {
                        const max = categoryTotals[0]?.[1] ?? 1;
                        return (
                          <div key={kind} className="space-y-1 text-xs">
                            <div className="flex justify-between">
                              <span>
                                {getStorageKindLabel(kind, settings.locale)}
                              </span>
                              <span className="font-mono">
                                {formatBytes(
                                  bytes,
                                  settings.unitSystem,
                                  settings.locale,
                                )}
                              </span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded bg-[var(--fd-surface-muted)]">
                              <div
                                className="h-full rounded bg-[#1186CE]"
                                style={{
                                  width: `${Math.min(100, (bytes / max) * 100)}%`,
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>

                <Card className="space-y-2.5">
                  <h3 className="text-xs font-semibold">
                    Largest Measured Origins
                  </h3>
                  {origins.length === 0 ? (
                    <div className="py-4 text-xs fd-text-muted">
                      {t.labelNoSitesScanned}
                    </div>
                  ) : (
                    <div className="divide-y">
                      {origins
                        .slice()
                        .sort(
                          (a, b) =>
                            (primaryDisplayBytes(b.measurement).bytes ?? -1) -
                            (primaryDisplayBytes(a.measurement).bytes ?? -1),
                        )
                        .slice(0, 6)
                        .map((rec) => (
                          <div
                            key={rec.origin}
                            className="flex items-center justify-between py-2 text-xs"
                          >
                            <div className="min-w-0 truncate">
                              <div className="font-mono font-medium truncate">
                                {rec.origin}
                              </div>
                              <div className="text-[10px] fd-text-muted">
                                {formatTimestamp(
                                  rec.lastScannedAt,
                                  settings.locale,
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold">
                                {formatBytes(
                                  primaryDisplayBytes(rec.measurement).bytes,
                                  settings.unitSystem,
                                  settings.locale,
                                )}
                              </span>
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  openInspectorForOrigin(rec.origin)
                                }
                              >
                                {t.actionInspect}
                              </Button>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </Card>
              </div>
            </div>
          )}

          {/* ======================== SITES ======================== */}
          {section === "sites" && (
            <Card className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    aria-label="Filter by storage type"
                    value={kindFilter}
                    onChange={(e) =>
                      setKindFilter(e.target.value as StorageKind | "all")
                    }
                  >
                    <option value="all">All Storage Categories</option>
                    <option value="opfs">OPFS</option>
                    <option value="indexeddb">IndexedDB</option>
                    <option value="cache-storage">Cache Storage</option>
                    <option value="local-storage">Local Storage</option>
                    <option value="session-storage">Session Storage</option>
                  </Select>
                  <Select
                    aria-label="Sort origins"
                    value={sortBy}
                    onChange={(e) =>
                      setSortBy(e.target.value as "size" | "origin" | "time")
                    }
                  >
                    <option value="size">Sort: Largest First</option>
                    <option value="origin">Sort: Origin A-Z</option>
                    <option value="time">Sort: Most Recent</option>
                  </Select>
                </div>

                {selectedOrigins.size > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs fd-text-muted">
                      {selectedOrigins.size} selected
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void batchProtect(true)}
                    >
                      <Shield className="h-3 w-3" />
                      {t.actionProtect}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void batchProtect(false)}
                    >
                      {t.actionUnprotect}
                    </Button>
                  </div>
                )}
              </div>

              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-left text-xs">
                  <thead className="fd-surface-muted border-b text-[11px] fd-text-muted">
                    <tr>
                      <th className="w-8 px-2.5 py-2">
                        <input
                          type="checkbox"
                          aria-label="Select all origins"
                          checked={
                            filteredSites.length > 0 &&
                            selectedOrigins.size === filteredSites.length
                          }
                          onChange={(e) =>
                            setSelectedOrigins(
                              e.target.checked
                                ? new Set(filteredSites.map((s) => s.origin))
                                : new Set(),
                            )
                          }
                        />
                      </th>
                      <th className="px-2.5 py-2">Origin / Site Group</th>
                      <th className="px-2.5 py-2">Estimated Usage</th>
                      <th className="px-2.5 py-2">Status</th>
                      <th className="px-2.5 py-2">Last Scanned</th>
                      <th className="px-2.5 py-2 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {filteredSites.length === 0 ? (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-3 py-6 text-center fd-text-muted"
                        >
                          {t.labelNoSitesScanned}
                        </td>
                      </tr>
                    ) : (
                      filteredSites.map((rec: OriginScanRecord) => {
                        const tabId = findTabForOrigin(rec.origin);
                        const stale = isMeasurementStale(
                          rec.measurement,
                          settings.staleAfterMinutes,
                        );
                        return (
                          <tr
                            key={rec.origin}
                            className="hover:bg-[var(--fd-surface-muted)]"
                          >
                            <td className="px-2.5 py-2">
                              <input
                                type="checkbox"
                                aria-label={`Select ${rec.origin}`}
                                checked={selectedOrigins.has(rec.origin)}
                                onChange={(e) => {
                                  const next = new Set(selectedOrigins);
                                  if (e.target.checked) next.add(rec.origin);
                                  else next.delete(rec.origin);
                                  setSelectedOrigins(next);
                                }}
                              />
                            </td>
                            <td className="px-2.5 py-2">
                              <div className="flex items-center gap-1.5 font-mono font-medium">
                                <span>{rec.origin}</span>
                                {rec.protected && (
                                  <ProtectedBadge locale={settings.locale} />
                                )}
                              </div>
                              <div className="text-[11px] fd-text-muted">
                                Group: {rec.siteGroup}
                                {tabId !== null
                                  ? ` • Open in Tab #${tabId}`
                                  : " • Closed"}
                              </div>
                            </td>
                            <td className="px-2.5 py-2 font-mono font-semibold">
                              {formatBytes(
                                primaryDisplayBytes(rec.measurement).bytes,
                                settings.unitSystem,
                                settings.locale,
                              )}
                            </td>
                            <td className="px-2.5 py-2">
                              <StatusBadge
                                status={
                                  rec.measurement
                                    ? stale
                                      ? "stale"
                                      : rec.measurement.status
                                    : "not-scanned"
                                }
                                locale={settings.locale}
                              />
                            </td>
                            <td className="px-2.5 py-2 fd-text-muted">
                              {formatTimestamp(
                                rec.lastScannedAt,
                                settings.locale,
                              )}
                            </td>
                            <td className="px-2.5 py-2 text-right">
                              <div className="inline-flex items-center gap-1">
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={tabId === null}
                                  onClick={() =>
                                    openInspectorForOrigin(rec.origin)
                                  }
                                >
                                  {t.actionInspect}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="outline"
                                  disabled={tabId === null || rec.protected}
                                  onClick={() =>
                                    setCleanupTarget({
                                      origin: rec.origin,
                                      tabId,
                                    })
                                  }
                                >
                                  <Trash2 className="h-3 w-3" />
                                  Clean
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {/* ======================== INSPECTOR ======================== */}
          {section === "inspector" && (
            <StorageInspectorApp
              locale={settings.locale}
              unitSystem={settings.unitSystem}
              maskSensitiveByDefault={settings.maskSensitiveValuesByDefault}
              {...(inspectorOrigin ? { initialOrigin: inspectorOrigin } : {})}
            />
          )}

          {/* ======================== HISTORY & ACTIVITY ======================== */}
          {section === "history" && (
            <div className="space-y-4">
              <Card className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold">
                    Storage Growth Trends
                  </h2>
                  <div className="flex gap-1">
                    <Button
                      size="xs"
                      variant={granularity === "daily" ? "primary" : "outline"}
                      onClick={() => setGranularity("daily")}
                    >
                      Daily
                    </Button>
                    <Button
                      size="xs"
                      variant={granularity === "weekly" ? "primary" : "outline"}
                      onClick={() => setGranularity("weekly")}
                    >
                      Weekly
                    </Button>
                  </div>
                </div>
                <GrowthChart
                  buckets={trendBuckets}
                  unitSystem={settings.unitSystem}
                  locale={settings.locale}
                />
              </Card>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Card className="space-y-2">
                  <h3 className="text-xs font-semibold">
                    Fastest Growing Origins (7 Days)
                  </h3>
                  {fastestGrowing.length === 0 ? (
                    <div className="py-3 text-xs fd-text-muted">
                      Scan sites multiple times to compute growth deltas.
                    </div>
                  ) : (
                    <div className="divide-y text-xs">
                      {fastestGrowing.slice(0, 8).map((g) => (
                        <div
                          key={g.origin}
                          className="flex items-center justify-between py-1.5"
                        >
                          <span className="font-mono truncate">{g.origin}</span>
                          <Badge
                            variant={g.deltaBytes > 0 ? "yellow" : "green"}
                          >
                            {g.deltaBytes >= 0 ? "+" : ""}
                            {formatBytes(
                              g.deltaBytes,
                              settings.unitSystem,
                              settings.locale,
                            )}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  )}
                </Card>

                <Card className="space-y-2">
                  <h3 className="text-xs font-semibold">
                    Cleanup Execution Records ({cleanupLogs.length})
                  </h3>
                  {cleanupLogs.length === 0 ? (
                    <div className="py-3 text-xs fd-text-muted">
                      No cleanup operations executed yet.
                    </div>
                  ) : (
                    <div className="max-h-52 overflow-auto divide-y text-xs">
                      {cleanupLogs.slice(0, 20).map((log) => (
                        <div key={log.id} className="py-2 space-y-0.5">
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-medium">
                              {log.origin}
                            </span>
                            <Badge
                              variant={
                                log.status === "completed" ? "green" : "yellow"
                              }
                            >
                              {log.status}
                            </Badge>
                          </div>
                          <div className="text-[11px] fd-text-muted">
                            {log.mode} • Reclaimed:{" "}
                            {formatBytes(
                              log.reclaimedBytes,
                              settings.unitSystem,
                              settings.locale,
                            )}{" "}
                            • {formatTimestamp(log.executedAt, settings.locale)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </Card>
              </div>

              {/* Sampled Activity Monitor */}
              <Card className="space-y-2">
                <div className="flex items-center gap-2">
                  <Activity className="h-4 w-4 text-[#1186CE]" />
                  <h3 className="text-xs font-semibold">
                    Sampled Storage Activity Monitor
                  </h3>
                </div>
                <InfoBanner>
                  Displays net estimated changes observed between scans
                  (periodic sampling). FrilDisk does not globally patch website
                  APIs or claim exact read/write event tracing.
                </InfoBanner>
                {activity.length === 0 ? (
                  <div className="py-3 text-xs fd-text-muted">
                    No activity samples recorded yet.
                  </div>
                ) : (
                  <div className="max-h-56 overflow-auto rounded border">
                    <table className="w-full text-left text-xs">
                      <thead className="fd-surface-muted border-b text-[11px]">
                        <tr>
                          <th className="px-2.5 py-1.5">Observed</th>
                          <th className="px-2.5 py-1.5">Origin</th>
                          <th className="px-2.5 py-1.5">Estimated Total</th>
                          <th className="px-2.5 py-1.5">Net Change</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y font-mono text-[11px]">
                        {activity.slice(0, 40).map((sample) => (
                          <tr key={sample.id}>
                            <td className="px-2.5 py-1.5 fd-text-muted">
                              {formatTimestamp(
                                sample.observedAt,
                                settings.locale,
                              )}
                            </td>
                            <td className="px-2.5 py-1.5">{sample.origin}</td>
                            <td className="px-2.5 py-1.5">
                              {formatBytes(
                                sample.estimatedTotalBytes,
                                settings.unitSystem,
                                settings.locale,
                              )}
                            </td>
                            <td className="px-2.5 py-1.5">
                              {sample.deltaBytes === null
                                ? t.labelUnknown
                                : `${sample.deltaBytes >= 0 ? "+" : ""}${formatBytes(sample.deltaBytes, settings.unitSystem, settings.locale)}`}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </div>
          )}

          {/* ======================== SNAPSHOTS ======================== */}
          {section === "snapshots" && (
            <SnapshotsView
              openTabs={openTabs}
              locale={settings.locale}
              unitSystem={settings.unitSystem}
            />
          )}

          {/* ======================== RULES ======================== */}
          {section === "rules" && (
            <RulesView
              locale={settings.locale}
              unitSystem={settings.unitSystem}
              hasAlarms={overview?.capabilities.hasAlarms ?? false}
              hasNotifications={
                overview?.capabilities.hasNotifications ?? false
              }
              onPermissionsChanged={() => void refreshAll()}
            />
          )}

          {/* ======================== SETTINGS ======================== */}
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

const root = document.getElementById("root");
if (root) createRoot(root).render(<DashboardApp />);
