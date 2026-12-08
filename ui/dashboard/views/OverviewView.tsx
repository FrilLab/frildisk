import { useMemo, useState } from "react";
import {
  formatBytes,
  formatNumber,
  formatTimestamp,
  getMessages,
  getStorageKindLabel,
} from "../../../core/i18n";
import { primaryDisplayBytes } from "../../../core/measurement/normalize";
import { formatOriginLabel } from "../../../core/storage/origin";
import type {
  FrilDiskSettings,
  OriginScanRecord,
  StorageKind,
} from "../../../core/storage/types";
import type { OpenTabTarget } from "../../../core/transport/protocol";
import { Button, Card, InfoBanner } from "../../components/primitives";
import { StorageTreemap } from "../../components/Treemap";

export function OverviewView({
  origins,
  openTabs,
  settings,
  onInspectOrigin,
}: {
  origins: readonly OriginScanRecord[];
  openTabs: readonly OpenTabTarget[];
  settings: FrilDiskSettings;
  onInspectOrigin: (origin: string) => void;
}) {
  const t = getMessages(settings.locale);
  const [groupBySite, setGroupBySite] = useState(false);
  const [selectedTreemapId, setSelectedTreemapId] = useState<string | null>(
    null,
  );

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

  return (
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
          <div className="text-[11px] fd-text-muted">Open Authorized Tabs</div>
          <div className="mt-1 text-xl font-bold">
            {formatNumber(openTabs.length, settings.locale)}
          </div>
        </Card>
        <Card>
          <div className="text-[11px] fd-text-muted">{t.labelLastScanned}</div>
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
            if (!groupBySite) onInspectOrigin(id);
          }}
          unitSystem={settings.unitSystem}
          locale={settings.locale}
        />
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="space-y-2.5">
          <h3 className="text-xs font-semibold">Storage Type Distribution</h3>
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
                      <span>{getStorageKindLabel(kind, settings.locale)}</span>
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
          <h3 className="text-xs font-semibold">Largest Measured Origins</h3>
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
                        {formatTimestamp(rec.lastScannedAt, settings.locale)}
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
                        onClick={() => onInspectOrigin(rec.origin)}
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
  );
}
