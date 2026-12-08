import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { formatBytes } from "../../../core/i18n";
import type {
  ByteUnitSystem,
  CacheStorageInfo,
  LocaleCode,
} from "../../../core/storage/types";
import {
  type CacheBodyPreview,
  type CacheEntriesPage,
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import { Badge, Button, InfoBanner } from "../../components/primitives";

export function CacheStoragePanel({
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
  const [cachesList, setCachesList] = useState<CacheStorageInfo[]>([]);
  const [selectedCache, setSelectedCache] = useState("");
  const [page, setPage] = useState<CacheEntriesPage | null>(null);
  const [preview, setPreview] = useState<CacheBodyPreview | null>(null);

  const loadEntries = useCallback(
    async (cacheName: string, offset: number) => {
      const res = await sendRequest({
        type: "INSPECT_CACHE_ENTRIES",
        tabId: target.tabId,
        origin: target.origin,
        cacheName,
        offset,
        limit: 30,
      });
      if (!res.ok) onError(res.error.message);
      else setPage(res.data);
    },
    [target.tabId, target.origin, onError],
  );

  const loadCaches = useCallback(async () => {
    onError(null);
    const res = await sendRequest({
      type: "INSPECT_CACHES_LIST",
      tabId: target.tabId,
      origin: target.origin,
    });
    if (!res.ok) {
      onError(res.error.message);
      return;
    }
    setCachesList(res.data);
    const first = res.data[0];
    if (first) {
      setSelectedCache(first.name);
      setPreview(null);
      void loadEntries(first.name, 0);
    } else {
      setSelectedCache("");
      setPage(null);
      setPreview(null);
    }
  }, [target.tabId, target.origin, loadEntries, onError]);

  useEffect(() => {
    void loadCaches();
  }, [loadCaches]);

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
      <div className="lg:col-span-4 space-y-1.5 rounded-md border p-2.5">
        <div className="text-[11px] font-semibold uppercase fd-text-muted">
          Cache Buckets ({cachesList.length})
        </div>
        {cachesList.length === 0 ? (
          <div className="py-4 text-xs fd-text-muted">
            No Cache Storage entries (separate from browser HTTP Cache).
          </div>
        ) : (
          cachesList.map((c) => (
            <div
              key={c.name}
              className={`flex items-center justify-between rounded border px-2 py-1.5 text-xs ${
                selectedCache === c.name
                  ? "border-[#1186CE] bg-sky-50 dark:bg-sky-950/40"
                  : ""
              }`}
            >
              <button
                type="button"
                className="flex-1 cursor-pointer text-left"
                onClick={() => {
                  setSelectedCache(c.name);
                  setPreview(null);
                  void loadEntries(c.name, 0);
                }}
              >
                <div className="font-mono font-semibold">{c.name}</div>
                <div className="text-[11px] fd-text-muted">
                  {c.entryCount} items •{" "}
                  {formatBytes(c.measuredBytes, unitSystem, locale)}
                  {c.opaqueCount > 0 ? ` • ${c.opaqueCount} opaque` : ""}
                </div>
              </button>
              <Button
                size="xs"
                variant="ghost"
                onClick={async () => {
                  if (!window.confirm(`Delete entire cache "${c.name}"?`))
                    return;
                  const r = await sendRequest({
                    type: "INSPECT_CACHE_DELETE_CACHE",
                    tabId: target.tabId,
                    origin: target.origin,
                    cacheName: c.name,
                    confirmed: true,
                  });
                  if (!r.ok) onError(r.error.message);
                  else void loadCaches();
                }}
              >
                <Trash2 className="h-3 w-3 text-red-600" />
              </Button>
            </div>
          ))
        )}
      </div>

      <div className="lg:col-span-8 space-y-2">
        {page && (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="fd-surface-muted border-b text-[11px]">
                <tr>
                  <th className="px-2.5 py-1.5">URL</th>
                  <th className="px-2.5 py-1.5">Status</th>
                  <th className="px-2.5 py-1.5">Type</th>
                  <th className="px-2.5 py-1.5">Size</th>
                  <th className="px-2.5 py-1.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {page.entries.map((entry) => (
                  <tr
                    key={`${entry.method}:${entry.url}`}
                    className="hover:bg-[var(--fd-surface-muted)]"
                  >
                    <td className="max-w-[240px] truncate px-2.5 py-1.5 font-mono">
                      <button
                        type="button"
                        className="cursor-pointer text-left hover:text-[#1186CE]"
                        onClick={async () => {
                          const r = await sendRequest({
                            type: "INSPECT_CACHE_PREVIEW",
                            tabId: target.tabId,
                            origin: target.origin,
                            cacheName: entry.cacheName,
                            url: entry.url,
                          });
                          if (r.ok) setPreview(r.data);
                          else onError(r.error.message);
                        }}
                      >
                        {entry.url}
                      </button>
                    </td>
                    <td className="px-2.5 py-1.5">
                      {entry.opaque ? (
                        <Badge variant="yellow">Opaque</Badge>
                      ) : (
                        <Badge variant="green">{entry.status}</Badge>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 fd-text-muted">
                      {entry.contentType ?? "Unknown"}
                    </td>
                    <td className="px-2.5 py-1.5 font-mono">
                      {formatBytes(entry.contentLength, unitSystem, locale)}
                    </td>
                    <td className="px-2.5 py-1.5 text-right">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={async () => {
                          if (
                            !window.confirm(
                              `Delete cache entry "${entry.url}"?`,
                            )
                          )
                            return;
                          const r = await sendRequest({
                            type: "INSPECT_CACHE_DELETE_ENTRY",
                            tabId: target.tabId,
                            origin: target.origin,
                            cacheName: entry.cacheName,
                            url: entry.url,
                            confirmed: true,
                          });
                          if (!r.ok) onError(r.error.message);
                          else void loadEntries(selectedCache, 0);
                        }}
                      >
                        <Trash2 className="h-3 w-3 text-red-600" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {preview && (
          <div className="fd-surface rounded-md p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-mono text-xs font-semibold truncate">
                {preview.url}
              </span>
              <Badge variant={preview.opaque ? "yellow" : "blue"}>
                {preview.mode}
              </Badge>
            </div>
            {preview.opaque ? (
              <InfoBanner tone="warning">
                Opaque cross-origin response: browser security prevents reading
                response headers, body contents, or exact payload byte length.
              </InfoBanner>
            ) : (
              <pre className="max-h-56 overflow-auto rounded border bg-[var(--fd-surface-muted)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                {preview.textContent ??
                  preview.hexDump ??
                  "[Binary/Image preview]"}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
