import { Shield, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { formatBytes, formatTimestamp, getMessages } from "../../../core/i18n";
import {
  isMeasurementStale,
  primaryDisplayBytes,
} from "../../../core/measurement/normalize";
import { originsEqual } from "../../../core/storage/origin";
import type {
  FrilDiskSettings,
  OriginScanRecord,
  StorageKind,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import {
  Button,
  Card,
  ProtectedBadge,
  Select,
  StatusBadge,
} from "../../components/primitives";

export function SitesView({
  origins,
  openTabs,
  search,
  settings,
  onInspectOrigin,
  onOpenCleanup,
  onRefresh,
}: {
  origins: readonly OriginScanRecord[];
  openTabs: readonly OpenTabTarget[];
  search: string;
  settings: FrilDiskSettings;
  onInspectOrigin: (origin: string) => void;
  onOpenCleanup: (target: { origin: string; tabId: number | null }) => void;
  onRefresh: () => Promise<void>;
}) {
  const t = getMessages(settings.locale);
  const [kindFilter, setKindFilter] = useState<StorageKind | "all">("all");
  const [sortBy, setSortBy] = useState<"size" | "origin" | "time">("size");
  const [selectedOrigins, setSelectedOrigins] = useState<Set<string>>(
    new Set(),
  );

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

  function findTabForOrigin(origin: string): number | null {
    return openTabs.find((x) => originsEqual(x.origin, origin))?.tabId ?? null;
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
    await onRefresh();
  }

  return (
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
                <td colSpan={6} className="px-3 py-6 text-center fd-text-muted">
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
                      {formatTimestamp(rec.lastScannedAt, settings.locale)}
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={tabId === null}
                          onClick={() => onInspectOrigin(rec.origin)}
                        >
                          {t.actionInspect}
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={tabId === null || rec.protected}
                          onClick={() =>
                            onOpenCleanup({ origin: rec.origin, tabId })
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
  );
}
