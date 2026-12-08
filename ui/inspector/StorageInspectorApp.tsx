import {
  Archive,
  Box,
  Cpu,
  Database,
  Eye,
  EyeOff,
  Folder,
  HardDrive,
  Layers,
  RefreshCw,
  Shield,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getMessages } from "../../core/i18n";
import type {
  ByteUnitSystem,
  ExecutionContextRef,
  LocaleCode,
  StoragePartitionState,
} from "../../core/storage/types";
import { type OpenTabTarget, sendRequest } from "../../core/transport/protocol";
import {
  Button,
  ErrorAlert,
  InfoBanner,
  Select,
} from "../components/primitives";
import { AiDuplicatesPanel } from "./features/AiDuplicatesPanel";
import { CacheStoragePanel } from "./features/CacheStoragePanel";
import { IndexedDbPanel } from "./features/IndexedDbPanel";
import { OpfsExplorerPanel } from "./features/OpfsExplorerPanel";
import { PwaBucketsPanel } from "./features/PwaBucketsPanel";
import { WebStoragePanel } from "./features/WebStoragePanel";
import { SqlitePanel } from "./SqlitePanel";

type InspectorTab =
  | "opfs"
  | "indexeddb"
  | "cache-storage"
  | "web-storage"
  | "pwa-buckets"
  | "ai-duplicates"
  | "sqlite";

/**
 * Shared Developer Storage Inspector shell reused across Dashboard, Side Panel,
 * and DevTools Panel. Feature-specific panels live under ui/inspector/features/.
 */
export function StorageInspectorApp({
  locale,
  unitSystem,
  maskSensitiveByDefault,
  fixedTabId,
  initialOrigin,
  compact = false,
}: {
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  maskSensitiveByDefault: boolean;
  fixedTabId?: number;
  initialOrigin?: string;
  compact?: boolean;
}) {
  const t = getMessages(locale);
  const [tabs, setTabs] = useState<OpenTabTarget[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<number | null>(
    fixedTabId ?? null,
  );
  const [activeTab, setActiveTab] = useState<InspectorTab>("opfs");
  const [opfsPath, setOpfsPath] = useState("");
  const [pinnedContext, setPinnedContext] = useState<
    ExecutionContextRef | undefined
  >(undefined);
  const [pinnedPartition, setPinnedPartition] = useState<
    StoragePartitionState | undefined
  >(undefined);
  const [revealSensitive, setRevealSensitive] = useState(
    !maskSensitiveByDefault,
  );
  const [error, setError] = useState<string | null>(null);
  const [sqliteFile, setSqliteFile] = useState<{
    filePath: string;
    bytes: Uint8Array;
    walSidecarBytes: number | null;
  } | null>(null);

  const selectedTarget = useMemo(
    () => tabs.find((item) => item.tabId === selectedTabId) ?? null,
    [tabs, selectedTabId],
  );

  const refreshTargets = useCallback(async () => {
    const res = await sendRequest({ type: "LIST_OPEN_TABS" });
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setTabs(res.data);
    if (fixedTabId !== undefined) {
      setSelectedTabId(fixedTabId);
      return;
    }
    if (initialOrigin) {
      const match = res.data.find((x) => x.origin === initialOrigin);
      if (match) {
        setSelectedTabId(match.tabId);
        return;
      }
    }
    setSelectedTabId((prev) => {
      if (prev !== null && res.data.some((x) => x.tabId === prev)) {
        return prev;
      }
      const active = res.data.find((x) => x.active) ?? res.data[0] ?? null;
      return active ? active.tabId : null;
    });
  }, [fixedTabId, initialOrigin]);

  useEffect(() => {
    void refreshTargets();
  }, [refreshTargets]);

  useEffect(() => {
    if (!selectedTarget) {
      setPinnedContext(undefined);
      setPinnedPartition(undefined);
      return;
    }
    let cancelled = false;
    void sendRequest({
      type: "RESOLVE_INSPECTOR_CONTEXT",
      tabId: selectedTarget.tabId,
      origin: selectedTarget.origin,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setPinnedContext(res.data.context);
        setPinnedPartition(res.data.partition);
      } else {
        setPinnedContext(undefined);
        setPinnedPartition(undefined);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedTarget]);

  return (
    <div className="space-y-3">
      {/* Target context toolbar */}
      <div className="fd-surface flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="fd-inspector-target"
            className="text-[11px] font-medium fd-text-muted"
          >
            {t.inspectorSelectTab}:
          </label>
          <Select
            id="fd-inspector-target"
            aria-label={t.inspectorSelectTab}
            disabled={fixedTabId !== undefined}
            value={selectedTabId ?? ""}
            onChange={(e) => {
              setSelectedTabId(Number(e.target.value));
              setOpfsPath("");
              setError(null);
            }}
          >
            {tabs.length === 0 && (
              <option value="">No open HTTP(S) tabs</option>
            )}
            {tabs.map((item) => (
              <option key={item.tabId} value={item.tabId}>
                {item.origin} {item.incognito ? "(Incognito)" : ""} —{" "}
                {item.title.slice(0, 32)}
              </option>
            ))}
          </Select>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void refreshTargets()}
          >
            <RefreshCw className="h-3 w-3" />
            {t.actionRefresh}
          </Button>
        </div>

        <Button
          size="xs"
          variant="ghost"
          onClick={() => setRevealSensitive((v) => !v)}
        >
          {revealSensitive ? (
            <EyeOff className="h-3.5 w-3.5" />
          ) : (
            <Eye className="h-3.5 w-3.5" />
          )}
          {revealSensitive ? "Mask Secrets" : "Reveal Secrets"}
        </Button>
      </div>

      <InfoBanner>
        <Shield className="mr-1 inline h-3.5 w-3.5" />
        {t.inspectorReadOnlyBanner}
      </InfoBanner>

      {/* Feature tabs */}
      <div className="flex flex-wrap gap-1 border-b pb-2" role="tablist">
        {(
          [
            ["opfs", "OPFS", Folder],
            ["indexeddb", "IndexedDB", Database],
            ["cache-storage", "Cache Storage", Archive],
            ["web-storage", "Web Storage", Layers],
            ["pwa-buckets", "PWA & Buckets", Box],
            ["ai-duplicates", "Local AI & Duplicates", Cpu],
            ["sqlite", "SQLite (Read-Only)", HardDrive],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activeTab === id}
            onClick={() => {
              setError(null);
              setActiveTab(id);
            }}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
              activeTab === id
                ? "bg-[#1186CE] text-white"
                : "hover:bg-[var(--fd-surface-muted)]"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </div>

      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      {!selectedTarget && activeTab !== "sqlite" ? (
        <div className="fd-surface-muted rounded-lg border p-6 text-center text-xs fd-text-muted">
          {t.inspectorNoTabs}
        </div>
      ) : (
        <>
          {activeTab === "opfs" && selectedTarget && (
            <OpfsExplorerPanel
              key={`${selectedTarget.tabId}:${selectedTarget.origin}`}
              target={selectedTarget}
              locale={locale}
              unitSystem={unitSystem}
              compact={compact}
              opfsPath={opfsPath}
              onPathChange={setOpfsPath}
              pinnedContext={pinnedContext}
              pinnedPartition={pinnedPartition}
              onError={setError}
              onOpenSqlite={(file) => {
                setSqliteFile(file);
                setActiveTab("sqlite");
              }}
            />
          )}
          {activeTab === "indexeddb" && selectedTarget && (
            <IndexedDbPanel
              target={selectedTarget}
              locale={locale}
              unitSystem={unitSystem}
              revealSensitive={revealSensitive}
              onError={setError}
            />
          )}
          {activeTab === "cache-storage" && selectedTarget && (
            <CacheStoragePanel
              target={selectedTarget}
              locale={locale}
              unitSystem={unitSystem}
              onError={setError}
            />
          )}
          {activeTab === "web-storage" && selectedTarget && (
            <WebStoragePanel
              target={selectedTarget}
              locale={locale}
              unitSystem={unitSystem}
              revealSensitive={revealSensitive}
              onError={setError}
            />
          )}
          {activeTab === "pwa-buckets" && selectedTarget && (
            <PwaBucketsPanel
              target={selectedTarget}
              locale={locale}
              unitSystem={unitSystem}
              onError={setError}
            />
          )}
          {activeTab === "ai-duplicates" && selectedTarget && (
            <AiDuplicatesPanel
              target={selectedTarget}
              locale={locale}
              unitSystem={unitSystem}
              onError={setError}
            />
          )}
          {activeTab === "sqlite" && (
            <SqlitePanel
              initialFile={sqliteFile}
              unitSystem={unitSystem}
              locale={locale}
            />
          )}
        </>
      )}
    </div>
  );
}
