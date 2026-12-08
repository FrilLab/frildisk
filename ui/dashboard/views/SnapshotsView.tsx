import {
  Archive,
  Camera,
  CheckCircle2,
  Download,
  GitCompare,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  formatBytes,
  formatTimestamp,
  getMessages,
  getStorageKindLabel,
} from "../../../core/i18n";
import {
  createChunkedBlobZipSink,
  importAndVerifySnapshotFile,
  streamZipToSink,
} from "../../../core/snapshot/archive";
import { diffSnapshots } from "../../../core/snapshot/diff";
import type {
  ByteUnitSystem,
  CleanableStorageKind,
  LocaleCode,
  RestoreConflictPolicy,
  RestorePlan,
  RestoreResult,
  SnapshotDiff,
  SnapshotManifest,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import {
  Badge,
  Button,
  Card,
  ErrorAlert,
  InfoBanner,
  Select,
} from "../../components/primitives";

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

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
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
  const [exportReqId, setExportReqId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Diff state
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const [diff, setDiff] = useState<SnapshotDiff | null>(null);

  // Trusted Restore state (background-owned plan; changing tab/policy invalidates review!)
  const [importedArchive, setImportedArchive] = useState<{
    manifest: SnapshotManifest;
    payloads: Record<string, string>;
  } | null>(null);
  const [conflictPolicy, setConflictPolicy] =
    useState<RestoreConflictPolicy>("skip");
  const [overwriteAck, setOverwriteAck] = useState(false);
  const [restorePlan, setRestorePlan] = useState<RestorePlan | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreResult | null>(
    null,
  );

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
      if (first) {
        setSelectedTabId(first.tabId);
        setRestorePlan(null);
      }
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
    const reqId = `snap-exp-${Date.now()}`;
    setExportReqId(reqId);
    setBusy(true);
    setError(null);
    try {
      const res = await sendRequest({
        type: "EXPORT_FULL_SNAPSHOT_DATA",
        tabId: activeTab.tabId,
        origin: activeTab.origin,
        kinds: selectedKinds,
        includeSensitive,
        requestId: reqId,
      });
      if (!res.ok) throw new Error(res.error.message);
      const { manifest, filesBase64 } = res.data;
      const manifestBytes = new TextEncoder().encode(
        JSON.stringify(manifest, null, 2),
      );
      const fb = createChunkedBlobZipSink(256 * 1024 * 1024);
      const streamEntries = [
        { archivePath: "manifest.json", chunks: [manifestBytes] },
        ...Object.entries(filesBase64).map(([archivePath, b64]) => ({
          archivePath,
          chunks: [b64ToBytes(b64)],
        })),
      ];
      await streamZipToSink(streamEntries, fb.sink);
      triggerBlobDownload(`frildisk-snapshot-${manifest.id}.zip`, fb.getBlob());
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportReqId(null);
      setBusy(false);
    }
  }

  function handleRunDiff() {
    const b = snapshots.find((s) => s.id === beforeId);
    const a = snapshots.find((s) => s.id === afterId);
    if (!b || !a) return;
    setDiff(diffSnapshots(b, a));
  }

  async function handleImportZip(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setRestorePlan(null);
    setRestoreResult(null);
    setOverwriteAck(false);
    try {
      const parsed = await importAndVerifySnapshotFile(file);
      const payloads: Record<string, string> = {};
      for (const [k, v] of parsed.files.entries()) {
        payloads[k] = bytesToB64(v);
      }
      setImportedArchive({ manifest: parsed.manifest, payloads });
    } catch (err) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setError(msg);
    }
  }

  async function handleDryRunRestore() {
    if (!importedArchive || !activeTab) return;
    setBusy(true);
    setError(null);
    setRestoreResult(null);
    setOverwriteAck(false);
    const res = await sendRequest({
      type: "PREPARE_RESTORE_PLAN",
      tabId: activeTab.tabId,
      origin: activeTab.origin,
      manifest: importedArchive.manifest,
      conflictPolicy,
      payloads: importedArchive.payloads,
    });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else setRestorePlan(res.data);
  }

  async function handleExecuteRestore() {
    if (!restorePlan) return;
    setBusy(true);
    setError(null);
    const res = await sendRequest({
      type: "EXECUTE_RESTORE_PLAN",
      planId: restorePlan.id,
      userConfirmed: true,
      overwriteRiskAcknowledged: overwriteAck,
    });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else {
      setRestoreResult(res.data);
      setRestorePlan(null); // single-use consumed
    }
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
            onChange={(e) => {
              setSelectedTabId(Number(e.target.value));
              setRestorePlan(null); // Invalidate any previously reviewed restore plan
            }}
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

        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={busy || !activeTab || selectedKinds.length === 0}
            onClick={() => void handleCreateMetadata()}
          >
            <Camera className="h-3.5 w-3.5" />
            {t.snapshotMetadataTitle}
          </Button>
          {exportReqId ? (
            <Button
              variant="danger"
              onClick={() =>
                void sendRequest({
                  type: "ABORT_OPERATION",
                  requestId: exportReqId,
                })
              }
            >
              {t.actionCancel}
            </Button>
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
                          <Trash2 className="h-3 w-3 text-red-600" />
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
          <h3 className="text-xs font-semibold">{t.snapshotDiffTitle}</h3>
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
                {s.origin} ({s.mode}, {formatTimestamp(s.createdAt, locale)})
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
                {s.origin} ({s.mode}, {formatTimestamp(s.createdAt, locale)})
              </option>
            ))}
          </Select>
          <Button
            size="sm"
            variant="primary"
            disabled={!beforeId || !afterId || beforeId === afterId}
            onClick={handleRunDiff}
          >
            Compare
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

      {/* Trusted Selective Restore */}
      <Card className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <RotateCcw className="h-4 w-4 text-[#1186CE]" />
            <h3 className="text-xs font-semibold">{t.snapshotRestoreTitle}</h3>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--fd-surface-muted)]">
            <Upload className="h-3.5 w-3.5" />
            Import Full Snapshot ZIP
            <input
              type="file"
              accept=".zip"
              className="hidden"
              onChange={handleImportZip}
            />
          </label>
        </div>

        <InfoBanner tone="warning">{t.snapshotRestoreWarning}</InfoBanner>

        {importedArchive && (
          <div className="space-y-2.5 rounded-md border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="space-x-1.5">
                <span>
                  Verified Archive:{" "}
                  <strong>{importedArchive.manifest.origin}</strong> (
                  {importedArchive.manifest.totalEntries} entries, SHA-256
                  verified)
                </span>
                {importedArchive.manifest.completeness === "partial" && (
                  <Badge variant="yellow">Partial Snapshot</Badge>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Select
                  aria-label="Conflict policy"
                  value={conflictPolicy}
                  onChange={(e) => {
                    setConflictPolicy(e.target.value as RestoreConflictPolicy);
                    setRestorePlan(null); // Invalidate prior dry-run plan!
                    setOverwriteAck(false);
                  }}
                >
                  <option value="skip">On Conflict: Skip</option>
                  <option value="rename">On Conflict: Rename</option>
                  <option value="replace">On Conflict: Replace</option>
                </Select>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!activeTab || busy}
                  onClick={() => void handleDryRunRestore()}
                >
                  Dry Run Plan
                </Button>
              </div>
            </div>

            {restorePlan && (
              <div className="space-y-2 border-t pt-2">
                {!restorePlan.valid ? (
                  <ErrorAlert
                    message={restorePlan.validationErrors.join(" ")}
                  />
                ) : (
                  <>
                    <div className="text-xs">
                      Trusted Dry Run ({restorePlan.id}):{" "}
                      {
                        restorePlan.items.filter((i) => i.action !== "skip")
                          .length
                      }{" "}
                      entries to restore (
                      {formatBytes(
                        restorePlan.totalRestoreBytes,
                        unitSystem,
                        locale,
                      )}
                      ),{" "}
                      {
                        restorePlan.items.filter((i) => i.action === "skip")
                          .length
                      }{" "}
                      skipped. Single-use plan bound to active document.
                    </div>
                    {restorePlan.requiresOverwriteAcknowledgement && (
                      <label className="flex items-start gap-2 rounded border border-amber-400 bg-amber-50 p-2 text-xs text-amber-950 dark:bg-amber-950/60 dark:text-amber-100">
                        <input
                          type="checkbox"
                          checked={overwriteAck}
                          onChange={(e) => setOverwriteAck(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span>
                          I understand conflict policy &ldquo;Replace&rdquo;
                          will overwrite existing entries on{" "}
                          {restorePlan.targetOrigin} and cannot be rolled back.
                        </span>
                      </label>
                    )}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={
                        busy ||
                        (restorePlan.requiresOverwriteAcknowledgement &&
                          !overwriteAck)
                      }
                      onClick={() => void handleExecuteRestore()}
                    >
                      Confirm &amp; Execute Restore
                    </Button>
                  </>
                )}
              </div>
            )}

            {restoreResult && (
              <div className="flex items-center gap-2 rounded border p-2 text-xs">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                <span>
                  Restore {restoreResult.status}: {restoreResult.restoredCount}{" "}
                  restored, {restoreResult.skippedCount} skipped,{" "}
                  {restoreResult.failedCount} failed.
                  {restoreResult.errors.length > 0 &&
                    ` (${restoreResult.errors[0]?.message})`}
                </span>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
