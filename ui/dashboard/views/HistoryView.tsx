import { Activity } from "lucide-react";
import { useMemo, useState } from "react";
import {
  computeFastestGrowingOrigins,
  computeStorageTrends,
} from "../../../core/history/analytics";
import { formatBytes, formatTimestamp, getMessages } from "../../../core/i18n";
import type {
  ActivitySample,
  CleanupLogEntry,
  FrilDiskSettings,
  HistoryEntry,
} from "../../../core/storage/types";
import { GrowthChart } from "../../components/GrowthChart";
import { Badge, Button, Card, InfoBanner } from "../../components/primitives";

export function HistoryView({
  history,
  cleanupLogs,
  activity,
  settings,
}: {
  history: readonly HistoryEntry[];
  cleanupLogs: readonly CleanupLogEntry[];
  activity: readonly ActivitySample[];
  settings: FrilDiskSettings;
}) {
  const t = getMessages(settings.locale);
  const [granularity, setGranularity] = useState<"daily" | "weekly">("daily");

  const trendBuckets = useMemo(
    () => computeStorageTrends(history, granularity),
    [history, granularity],
  );
  const fastestGrowing = useMemo(
    () => computeFastestGrowingOrigins(history, 7),
    [history],
  );

  return (
    <div className="space-y-4">
      <Card className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Storage Growth Trends</h2>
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
                  <Badge variant={g.deltaBytes > 0 ? "yellow" : "green"}>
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
                    <span className="font-mono font-medium">{log.origin}</span>
                    <Badge
                      variant={log.status === "completed" ? "green" : "yellow"}
                    >
                      {log.status}
                    </Badge>
                  </div>
                  <div className="text-[11px] fd-text-muted">
                    {log.mode} • Est. usage delta:{" "}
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

      <Card className="space-y-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-[#1186CE]" />
          <h3 className="text-xs font-semibold">
            Sampled Storage Activity Monitor
          </h3>
        </div>
        <InfoBanner>
          Displays net estimated changes observed between scans (periodic
          sampling). FrilDisk does not globally patch website APIs or claim
          exact read/write event tracing.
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
                      {formatTimestamp(sample.observedAt, settings.locale)}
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
  );
}
