import { Archive, Camera, Download, GitCompare, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  formatBytes,
  formatTimestamp,
  getMessages,
  getStorageKindLabel,
} from "../../../core/i18n";
import {
  createChunkedBlobZipSink,
  RESOURCE_LIMITS,
  streamZipToSink,
  type WritableZipSink,
} from "../../../core/snapshot/archive";
import { diffSnapshots } from "../../../core/snapshot/diff";
import type {
  ByteUnitSystem,
  CleanableStorageKind,
  LocaleCode,
  SnapshotDiff,
  SnapshotManifest,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  type SnapshotExportChunkEvent,
  sendRequest,
} from "../../../core/transport/protocol";
import {
  Badge,
  Button,
  Card,
  ErrorAlert,
  Select,
} from "../../components/primitives";
import { SnapshotRestoreCard } from "./SnapshotRestoreCard";

const SNAPSHOT_KINDS: CleanableStorageKind[] = [
  "opfs",
  "local-storage",
  "session-storage",
  "indexeddb",
  "cache-storage",
];

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function triggerBlobDownload(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export function SnapshotsView({
  openTabs,
  locale,
  unitSystem,
}: {
  openTabs: readonly OpenTabTarget[];
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
}) {
  const t = getMessages(locale);
  const [snapshots, setSnapshots] = useState<SnapshotManifest[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<number>(
    openTabs[0]?.tabId ?? 0,
  );
  const [selectedKinds, setSelectedKinds] = useState<CleanableStorageKind[]>([
    "opfs",
    "local-storage",
    "indexeddb",
    "cache-storage",
  ]);
  const [includeSensitive, setIncludeSensitive] = useState(false);
  const [exportSessionId, setExportSessionId] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const [diff, setDiff] = useState<SnapshotDiff | null>(null);

  const refresh = useCallback(async () => {
    const res = await sendRequest({ type: "LIST_SNAPSHOTS" });
    if (res.ok) setSnapshots(res.data);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (
      openTabs.length > 0 &&
      !openTabs.some((x) => x.tabId === selectedTabId)
    ) {
      const first = openTabs[0];
      if (first) setSelectedTabId(first.tabId);
    }
  }, [openTabs, selectedTabId]);

  const activeTab = openTabs.find((x) => x.tabId === selectedTabId) ?? null;

  function toggleKind(kind: CleanableStorageKind) {
    setSelectedKinds((prev) =>
      prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind],
    );
  }

  async function handleCreateMetadata() {
    if (!activeTab) return;
    setBusy(true);
    setError(null);
    const res = await sendRequest({
      type: "CREATE_METADATA_SNAPSHOT",
      tabId: activeTab.tabId,
      origin: activeTab.origin,
      kinds: selectedKinds,
    });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else await refresh();
  }

  async function handleExportFullZip() {
    if (!activeTab) return;
    setBusy(true);
    setError(null);
    setExportProgress("Starting streaming export session...");
    let activeSessionId: string | null = null;
    try {
      let sink: WritableZipSink;
      let fallbackBlobGetter: (() => Blob) | null = null;
      const suggestedName = `frildisk-snapshot-${Date.now()}.zip`;
      const picker = (
        window as Window & {
          showSaveFilePicker?: (opts: {
            suggestedName: string;
            types: { description: string; accept: Record<string, string[]> }[];
          }) => Promise<{ createWritable: () => Promise<WritableZipSink> }>;
        }
      ).showSaveFilePicker;

      if (typeof picker === "function") {
        try {
          const handle = await picker({
            suggestedName,
            types: [
              {
                description: "FrilDisk Snapshot ZIP",
                accept: { "application/zip": [".zip"] },
              },
            ],
          });
          sink = await handle.createWritable();
        } catch (pickerErr) {
          if (
            pickerErr instanceof DOMException &&
            pickerErr.name === "AbortError"
          ) {
            return;
          }
          const fb = createChunkedBlobZipSink(
            RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES,
          );
          sink = fb.sink;
          fallbackBlobGetter = fb.getBlob;
        }
      } else {
        const fb = createChunkedBlobZipSink(
          RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES,
        );
        sink = fb.sink;
        fallbackBlobGetter = fb.getBlob;
      }

      const startRes = await sendRequest({
        type: "START_SNAPSHOT_EXPORT_SESSION",
        tabId: activeTab.tabId,
        origin: activeTab.origin,
        kinds: selectedKinds,
        includeSensitive,
        maxTotalBytes: fallbackBlobGetter
          ? RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES
          : RESOURCE_LIMITS.MAX_ZIP_IMPORT_TOTAL_BYTES,
      });
      if (!startRes.ok) throw new Error(startRes.error.message);
      activeSessionId = startRes.data.sessionId;
      setExportSessionId(activeSessionId);

      const sid = activeSessionId;
      let finalManifest: SnapshotManifest | null = null;
      let pendingEvent: SnapshotExportChunkEvent | null = null;

      const pullEvent = async (): Promise<SnapshotExportChunkEvent> => {
        if (pendingEvent) {
          const ev = pendingEvent;
          pendingEvent = null;
          return ev;
        }
        const res = await sendRequest({
          type: "NEXT_SNAPSHOT_EXPORT_CHUNK",
          sessionId: sid,
        });
        if (!res.ok) throw new Error(res.error.message);
        return res.data;
      };

      async function* streamEntries() {
        while (true) {
          const ev = await pullEvent();
          if (ev.event === "manifest" || ev.event === "cancelled") {
            finalManifest = ev.manifest;
            const manifestBytes = new TextEncoder().encode(
              JSON.stringify(ev.manifest, null, 2),
            );
            yield {
              archivePath: "manifest.json",
              chunks: [manifestBytes],
            };
            return;
          }
          const entryPath = ev.archivePath;
          const firstEvent = ev;
          async function* entryChunks(): AsyncGenerator<Uint8Array> {
            let cur = firstEvent;
            while (true) {
              setExportProgress(
                `Streaming ${cur.entriesCompleted} entries (${formatBytes(cur.bytesExported, unitSystem, locale)})...`,
              );
              if (cur.base64.length > 0) {
                yield b64ToBytes(cur.base64);
              }
              if (cur.entryDone) return;
              const next = await pullEvent();
              if (
                next.event !== "entry-chunk" ||
                next.archivePath !== entryPath
              ) {
                pendingEvent = next;
                return;
              }
              cur = next;
            }
          }
          yield {
            archivePath: entryPath,
            chunks: entryChunks(),
          };
        }
      }

      await streamZipToSink(streamEntries(), sink);
      if (fallbackBlobGetter) {
        const snapId =
          (finalManifest as SnapshotManifest | null)?.id ?? Date.now();
        triggerBlobDownload(
          `frildisk-snapshot-${snapId}.zip`,
          fallbackBlobGetter(),
        );
      }
      await refresh();
    } catch (err) {
      if (activeSessionId) {
        void sendRequest({
          type: "CLOSE_SNAPSHOT_EXPORT_SESSION",
          sessionId: activeSessionId,
        });
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportSessionId(null);
      setExportProgress(null);
      setBusy(false);
    }
  }

  function handleRunDiff() {
    const b = snapshots.find((s) => s.id === beforeId);
    const a = snapshots.find((s) => s.id === afterId);
    if (!b || !a) return;
    setDiff(diffSnapshots(b, a));
  }

  return (
    <div className="space-y-4">
      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      {/* Create Snapshot */}
      <Card className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Capture Storage Snapshot</h2>
            <p className="text-xs fd-text-muted">
              {t.snapshotMetadataNotice} {t.snapshotFullNotice}
            </p>
          </div>
          <Select
            aria-label="Snapshot target tab"
            value={selectedTabId}
            onChange={(e) => setSelectedTabId(Number(e.target.value))}
          >
            {openTabs.length === 0 && <option value={0}>No open tabs</option>}
            {openTabs.map((tab) => (
              <option key={tab.tabId} value={tab.tabId}>
                {tab.origin} — {tab.title.slice(0, 30)}
              </option>
            ))}
          </Select>
        </div>

        <div className="flex flex-wrap gap-3">
          {SNAPSHOT_KINDS.map((kind) => (
            <label
              key={kind}
              className="inline-flex items-center gap-1.5 text-xs cursor-pointer"
            >
              <input
                type="checkbox"
                checked={selectedKinds.includes(kind)}
                onChange={() => toggleKind(kind)}
              />
              <span>{getStorageKindLabel(kind, locale)}</span>
            </label>
          ))}
        </div>

        <label className="flex items-start gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-950 dark:bg-amber-950/40 dark:text-amber-100 cursor-pointer">
          <input
            type="checkbox"
            checked={includeSensitive}
            onChange={(e) => setIncludeSensitive(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            <strong>Opt-in:</strong> Include detected sensitive keys/headers in
            Full Snapshot (excluded by default; cookies are ALWAYS excluded).
          </span>
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            disabled={busy || !activeTab || selectedKinds.length === 0}
            onClick={() => void handleCreateMetadata()}
          >
            <Camera className="h-3.5 w-3.5" />
            {t.snapshotMetadataTitle}
          </Button>
          {exportSessionId ? (
            <>
              <Button
                variant="danger"
                onClick={() =>
                  void sendRequest({
                    type: "ABORT_OPERATION",
                    requestId: exportSessionId,
                  })
                }
              >
                {t.actionCancel}
              </Button>
              {exportProgress && (
                <span className="text-xs fd-text-muted">{exportProgress}</span>
              )}
            </>
          ) : (
            <Button
              variant="primary"
              disabled={busy || !activeTab || selectedKinds.length === 0}
              onClick={() => void handleExportFullZip()}
            >
              <Archive className="h-3.5 w-3.5" />
              {busy ? "Working..." : t.snapshotFullTitle}
            </Button>
          )}
        </div>
      </Card>

      {/* Recorded Snapshots */}
      <Card className="space-y-2.5">
        <h3 className="text-xs font-semibold">
          Recorded Snapshots ({snapshots.length})
        </h3>
        {snapshots.length === 0 ? (
          <div className="py-4 text-xs fd-text-muted">
            No snapshots captured yet.
          </div>
        ) : (
          <div className="overflow-x-auto rounded border">
            <table className="w-full text-left text-xs">
              <thead className="fd-surface-muted border-b text-[11px]">
                <tr>
                  <th className="px-2.5 py-1.5">Origin</th>
                  <th className="px-2.5 py-1.5">Mode &amp; Completeness</th>
                  <th className="px-2.5 py-1.5">Entries</th>
                  <th className="px-2.5 py-1.5">Exported Size</th>
                  <th className="px-2.5 py-1.5">Captured</th>
                  <th className="px-2.5 py-1.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {snapshots.map((s) => (
                  <tr key={s.id}>
                    <td className="px-2.5 py-1.5 font-mono">{s.origin}</td>
                    <td className="px-2.5 py-1.5 space-x-1">
                      <Badge variant={s.restorable ? "blue" : "neutral"}>
                        {s.mode === "full"
                          ? "Full (Restorable)"
                          : "Metadata Only"}
                      </Badge>
                      <Badge
                        variant={
                          s.completeness === "partial" ? "yellow" : "green"
                        }
                      >
                        {s.completeness === "partial"
                          ? `Partial (${s.omittedEntries?.length ?? 0} omitted)`
                          : "Complete"}
                      </Badge>
                    </td>
                    <td className="px-2.5 py-1.5">{s.totalEntries}</td>
                    <td className="px-2.5 py-1.5 font-mono">
                      {formatBytes(
                        s.exportedBytes ?? s.totalMeasuredBytes,
                        unitSystem,
                        locale,
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 fd-text-muted">
                      {formatTimestamp(s.createdAt, locale)}
                    </td>
                    <td className="px-2.5 py-1.5 text-right">
                      <div className="inline-flex gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            triggerBlobDownload(
                              `${s.id}-manifest.json`,
                              new Blob([JSON.stringify(s, null, 2)], {
                                type: "application/json",
                              }),
                            )
                          }
                        >
                          <Download className="h-3 w-3" />
                          JSON
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={async () => {
                            await sendRequest({
                              type: "DELETE_SNAPSHOT",
                              snapshotId: s.id,
                            });
                            await refresh();
                          }}
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Snapshot Diff */}
      <Card className="space-y-3">
        <div className="flex items-center gap-2">
          <GitCompare className="h-4 w-4 text-[#1186CE]" />
          <h3 className="text-xs font-semibold">Compare Two Snapshots</h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Before snapshot"
            value={beforeId}
            onChange={(e) => setBeforeId(e.target.value)}
          >
            <option value="">Before snapshot...</option>
            {snapshots.map((s) => (
              <option key={s.id} value={s.id}>
                {s.origin} ({s.mode}) — {formatTimestamp(s.createdAt, locale)}
              </option>
            ))}
          </Select>
          <Select
            aria-label="After snapshot"
            value={afterId}
            onChange={(e) => setAfterId(e.target.value)}
          >
            <option value="">After snapshot...</option>
            {snapshots.map((s) => (
              <option key={s.id} value={s.id}>
                {s.origin} ({s.mode}) — {formatTimestamp(s.createdAt, locale)}
              </option>
            ))}
          </Select>
          <Button
            size="xs"
            variant="secondary"
            disabled={!beforeId || !afterId || beforeId === afterId}
            onClick={handleRunDiff}
          >
            Run Diff
          </Button>
        </div>

        {diff && (
          <div className="space-y-2">
            {!diff.compatible ? (
              <ErrorAlert
                message={diff.incompatibilityReason ?? "Incompatible snapshots"}
              />
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  <Badge variant="green">+{diff.addedCount} added</Badge>
                  <Badge variant="red">-{diff.removedCount} removed</Badge>
                  <Badge variant="yellow">~{diff.modifiedCount} modified</Badge>
                  <Badge variant="neutral">
                    ={diff.unchangedCount} unchanged
                  </Badge>
                  <Badge variant="blue">
                    Net Delta:{" "}
                    {formatBytes(diff.netDeltaBytes, unitSystem, locale)}
                  </Badge>
                </div>
                <div className="max-h-52 overflow-auto rounded border">
                  <table className="w-full text-left text-xs">
                    <thead className="fd-surface-muted border-b text-[11px]">
                      <tr>
                        <th className="px-2 py-1">Change</th>
                        <th className="px-2 py-1">Kind</th>
                        <th className="px-2 py-1">Path</th>
                        <th className="px-2 py-1">Delta</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y font-mono text-[11px]">
                      {diff.items
                        .filter((i) => i.change !== "unchanged")
                        .map((i) => (
                          <tr key={i.id}>
                            <td className="px-2 py-1 capitalize">{i.change}</td>
                            <td className="px-2 py-1">{i.kind}</td>
                            <td className="px-2 py-1">{i.path}</td>
                            <td className="px-2 py-1">
                              {formatBytes(i.deltaBytes, unitSystem, locale)}
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </Card>

      <SnapshotRestoreCard
        activeTab={activeTab}
        locale={locale}
        unitSystem={unitSystem}
        onError={setError}
      />
    </div>
  );
}
