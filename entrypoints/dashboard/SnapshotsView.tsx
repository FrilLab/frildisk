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
} from "../../core/i18n";
import {
  createStreamingZipArchive,
  importAndVerifySnapshotArchive,
} from "../../core/snapshot/archive";
import { diffSnapshots } from "../../core/snapshot/diff";
import type {
  ByteUnitSystem,
  CleanableStorageKind,
  LocaleCode,
  RestoreConflictPolicy,
  RestorePlan,
  RestoreResult,
  SnapshotDiff,
  SnapshotManifest,
} from "../../core/storage/types";
import { type OpenTabTarget, sendRequest } from "../../core/transport/protocol";
import {
  Badge,
  Button,
  Card,
  ErrorAlert,
  InfoBanner,
  Select,
} from "../../ui/components/primitives";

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

function triggerBlobDownload(
  filename: string,
  bytes: Uint8Array,
  mime: string,
) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mime });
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
  ]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Diff state
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const [diff, setDiff] = useState<SnapshotDiff | null>(null);

  // Restore state
  const [importedArchive, setImportedArchive] = useState<{
    manifest: SnapshotManifest;
    payloads: Record<string, string>;
  } | null>(null);
  const [conflictPolicy, setConflictPolicy] =
    useState<RestoreConflictPolicy>("skip");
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
      setSelectedTabId(openTabs[0]!.tabId);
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
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    await refresh();
  }

  async function handleExportFullZip() {
    if (!activeTab) return;
    setBusy(true);
    setError(null);
    try {
      const res = await sendRequest({
        type: "EXPORT_FULL_SNAPSHOT_DATA",
        tabId: activeTab.tabId,
        origin: activeTab.origin,
        kinds: selectedKinds,
      });
      if (!res.ok) throw new Error(res.error.message);
      const { manifest, filesBase64 } = res.data;
      const manifestBytes = new TextEncoder().encode(
        JSON.stringify(manifest, null, 2),
      );
      const entries = [
        { archivePath: "manifest.json", data: manifestBytes },
        ...Object.entries(filesBase64).map(([archivePath, b64]) => ({
          archivePath,
          data: b64ToBytes(b64),
        })),
      ];
      const zipBytes = await createStreamingZipArchive(entries);
      triggerBlobDownload(
        `frildisk-snapshot-${manifest.id}.zip`,
        zipBytes,
        "application/zip",
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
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
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = await importAndVerifySnapshotArchive(bytes);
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
    const res = await sendRequest({
      type: "PLAN_RESTORE",
      tabId: activeTab.tabId,
      origin: activeTab.origin,
      manifest: importedArchive.manifest,
      conflictPolicy,
    });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else setRestorePlan(res.data);
  }

  async function handleExecuteRestore() {
    if (!importedArchive || !activeTab || !restorePlan) return;
    setBusy(true);
    setError(null);
    const res = await sendRequest({
      type: "EXECUTE_RESTORE",
      tabId: activeTab.tabId,
      origin: activeTab.origin,
      plan: restorePlan,
      payloads: importedArchive.payloads,
      confirmed: true,
    });
    setBusy(false);
    if (!res.ok) setError(res.error.message);
    else setRestoreResult(res.data);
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

        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={busy || !activeTab || selectedKinds.length === 0}
            onClick={() => void handleCreateMetadata()}
          >
            <Camera className="h-3.5 w-3.5" />
            {t.snapshotMetadataTitle}
          </Button>
          <Button
            variant="primary"
            disabled={busy || !activeTab || selectedKinds.length === 0}
            onClick={() => void handleExportFullZip()}
          >
            <Archive className="h-3.5 w-3.5" />
            {busy ? "Working..." : t.snapshotFullTitle}
          </Button>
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
                  <th className="px-2.5 py-1.5">Mode</th>
                  <th className="px-2.5 py-1.5">Entries</th>
                  <th className="px-2.5 py-1.5">Measured Size</th>
                  <th className="px-2.5 py-1.5">Captured</th>
                  <th className="px-2.5 py-1.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {snapshots.map((s) => (
                  <tr key={s.id}>
                    <td className="px-2.5 py-1.5 font-mono">{s.origin}</td>
                    <td className="px-2.5 py-1.5">
                      <Badge variant={s.restorable ? "blue" : "neutral"}>
                        {s.mode === "full"
                          ? "Full (Restorable)"
                          : "Metadata Only"}
                      </Badge>
                    </td>
                    <td className="px-2.5 py-1.5">{s.totalEntries}</td>
                    <td className="px-2.5 py-1.5 font-mono">
                      {formatBytes(s.totalMeasuredBytes, unitSystem, locale)}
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
                              new TextEncoder().encode(
                                JSON.stringify(s, null, 2),
                              ),
                              "application/json",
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

      {/* Safe Selective Restore */}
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
              <span>
                Verified Archive:{" "}
                <strong>{importedArchive.manifest.origin}</strong> (
                {importedArchive.manifest.totalEntries} entries, SHA-256
                verified)
              </span>
              <div className="flex items-center gap-2">
                <Select
                  aria-label="Conflict policy"
                  value={conflictPolicy}
                  onChange={(e) => {
                    setConflictPolicy(e.target.value as RestoreConflictPolicy);
                    setRestorePlan(null);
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
                      Dry Run:{" "}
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
                      skipped.
                    </div>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void handleExecuteRestore()}
                    >
                      Confirm & Execute Restore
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
                </span>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
