import { useEffect, useState } from "react";
import { formatBytes } from "../../../core/i18n";
import type {
  ByteUnitSystem,
  LocaleCode,
  PwaStorageSummary,
  StorageBucketInfo,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import { Badge } from "../../components/primitives";

export function PwaBucketsPanel({
  target,
  locale,
  unitSystem,
  onError,
}: {
  target: OpenTabTarget;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  onError: (msg: string | null) => void;
}) {
  const [pwa, setPwa] = useState<PwaStorageSummary | null>(null);
  const [buckets, setBuckets] = useState<StorageBucketInfo[]>([]);

  useEffect(() => {
    void (async () => {
      onError(null);
      const [pwaRes, bRes] = await Promise.all([
        sendRequest({
          type: "INSPECT_PWA_SUMMARY",
          tabId: target.tabId,
          origin: target.origin,
        }),
        sendRequest({
          type: "INSPECT_STORAGE_BUCKETS",
          tabId: target.tabId,
          origin: target.origin,
        }),
      ]);
      if (pwaRes.ok) setPwa(pwaRes.data);
      else onError(pwaRes.error.message);
      if (bRes.ok) setBuckets(bRes.data);
    })();
  }, [target.tabId, target.origin, onError]);

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      <div className="fd-surface rounded-lg p-3 space-y-2.5">
        <h3 className="text-xs font-semibold">PWA &amp; Service Workers</h3>
        {pwa && (
          <>
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge variant={pwa.persisted ? "green" : "neutral"}>
                Storage Persisted:{" "}
                {pwa.persisted === null
                  ? "Unknown"
                  : pwa.persisted
                    ? "Yes"
                    : "No"}
              </Badge>
              <Badge variant="blue">
                Estimated:{" "}
                {formatBytes(pwa.estimatedTotalBytes, unitSystem, locale)}
              </Badge>
            </div>
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium fd-text-muted">
                Registrations ({pwa.serviceWorkers.length}) — read-only
                (automatic unregistration disabled)
              </div>
              {pwa.serviceWorkers.length === 0 ? (
                <div className="text-xs fd-text-muted">
                  No active Service Worker registrations for this origin.
                </div>
              ) : (
                pwa.serviceWorkers.map((sw) => (
                  <div key={sw.scope} className="rounded border p-2 text-xs">
                    <div className="font-mono font-medium">{sw.scope}</div>
                    <div className="text-[11px] fd-text-muted">
                      State: {sw.state} • Update via cache: {sw.updateViaCache}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>

      <div className="fd-surface rounded-lg p-3 space-y-2.5">
        <h3 className="text-xs font-semibold">
          Storage Buckets (Feature-Detected)
        </h3>
        <div className="space-y-1.5">
          {buckets.map((b) => (
            <div key={b.name} className="rounded border p-2 text-xs space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-mono font-semibold">{b.name}</span>
                <div className="flex gap-1">
                  <Badge variant={b.isDefault ? "blue" : "neutral"}>
                    {b.isDefault ? "Default" : "Named Bucket"}
                  </Badge>
                  <Badge variant={b.supported ? "green" : "yellow"}>
                    {b.supported ? b.partition : "Unsupported"}
                  </Badge>
                </div>
              </div>
              <div className="text-[11px] fd-text-muted">
                Estimated:{" "}
                {formatBytes(b.estimatedUsageBytes, unitSystem, locale)} •{" "}
                {b.notes}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
