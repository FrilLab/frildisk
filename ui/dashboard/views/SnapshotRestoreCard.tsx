import { CheckCircle2, RotateCcw, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { formatBytes, getMessages } from "../../../core/i18n";
import { importAndVerifySnapshotFile } from "../../../core/snapshot/archive";
import { supportsRenameConflictPolicy } from "../../../core/snapshot/restore";
import type {
  ByteUnitSystem,
  LocaleCode,
  RestoreConflictPolicy,
  RestorePlan,
  RestoreResult,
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

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function SnapshotRestoreCard({
  activeTab,
  locale,
  unitSystem,
  onError,
}: {
  activeTab: OpenTabTarget | null;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  onError: (msg: string | null) => void;
}) {
  const t = getMessages(locale);
  const [busy, setBusy] = useState(false);
  const [importedArchive, setImportedArchive] = useState<{
    manifest: SnapshotManifest;
    files: ReadonlyMap<string, Uint8Array>;
  } | null>(null);
  const [conflictPolicy, setConflictPolicy] =
    useState<RestoreConflictPolicy>("skip");
  const [overwriteAck, setOverwriteAck] = useState(false);
  const [restorePlan, setRestorePlan] = useState<RestorePlan | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreResult | null>(
    null,
  );

  // Invalidate any reviewed restore plan whenever target tab changes
  const activeTabId = activeTab?.tabId;
  useEffect(() => {
    setRestorePlan((prev) =>
      prev && prev.context?.tabId !== activeTabId ? null : prev,
    );
    setOverwriteAck(false);
  }, [activeTabId]);

  const renameUnsupported = Boolean(
    importedArchive?.manifest.entries.some(
      (entry) => !supportsRenameConflictPolicy(entry.kind),
    ),
  );

  async function handleImportZip(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    onError(null);
    setRestorePlan(null);
    setRestoreResult(null);
    setOverwriteAck(false);
    try {
      const parsed = await importAndVerifySnapshotFile(file);
      const allowRename = parsed.manifest.entries.every((entry) =>
        supportsRenameConflictPolicy(entry.kind),
      );
      if (!allowRename && conflictPolicy === "rename") {
        setConflictPolicy("skip");
      }
      setImportedArchive({ manifest: parsed.manifest, files: parsed.files });
    } catch (err) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      onError(msg);
    }
  }

  async function handleDryRunRestore() {
    if (!importedArchive || !activeTab) return;
    setBusy(true);
    onError(null);
    setRestoreResult(null);
    setOverwriteAck(false);
    try {
      const startRes = await sendRequest({
        type: "START_RESTORE_STAGING",
        tabId: activeTab.tabId,
        origin: activeTab.origin,
        manifest: importedArchive.manifest,
        conflictPolicy,
      });
      if (!startRes.ok) throw new Error(startRes.error.message);
      const { sessionId } = startRes.data;

      const chunkBytes = 256 * 1024;
      for (const entry of importedArchive.manifest.entries) {
        if (!entry.archivePath) continue;
        const data = importedArchive.files.get(entry.archivePath);
        if (!data) {
          throw new Error(`Missing archive payload for ${entry.archivePath}`);
        }
        if (data.byteLength === 0) {
          const ap = await sendRequest({
            type: "APPEND_RESTORE_CHUNK",
            sessionId,
            archivePath: entry.archivePath,
            base64: "",
            done: true,
          });
          if (!ap.ok) throw new Error(ap.error.message);
          continue;
        }
        for (let off = 0; off < data.byteLength; off += chunkBytes) {
          const end = Math.min(off + chunkBytes, data.byteLength);
          const ap = await sendRequest({
            type: "APPEND_RESTORE_CHUNK",
            sessionId,
            archivePath: entry.archivePath,
            base64: bytesToB64(data.subarray(off, end)),
            done: end >= data.byteLength,
          });
          if (!ap.ok) throw new Error(ap.error.message);
        }
      }

      const finRes = await sendRequest({
        type: "FINALIZE_RESTORE_PLAN",
        sessionId,
      });
      if (!finRes.ok) throw new Error(finRes.error.message);
      setRestorePlan(finRes.data);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleExecuteRestore() {
    if (!restorePlan) return;
    setBusy(true);
    onError(null);
    const res = await sendRequest({
      type: "EXECUTE_RESTORE_PLAN",
      planId: restorePlan.id,
      userConfirmed: true,
      overwriteRiskAcknowledged: overwriteAck,
    });
    setBusy(false);
    if (!res.ok) onError(res.error.message);
    else {
      setRestoreResult(res.data);
      setRestorePlan(null);
    }
  }

  return (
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
                  setRestorePlan(null);
                  setOverwriteAck(false);
                }}
              >
                <option value="skip">On Conflict: Skip</option>
                <option value="rename" disabled={renameUnsupported}>
                  On Conflict: Rename
                  {renameUnsupported ? " (Unsupported for IDB/Cache)" : ""}
                </option>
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
                <ErrorAlert message={restorePlan.validationErrors.join(" ")} />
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
                        I understand conflict policy &ldquo;Replace&rdquo; will
                        overwrite existing entries on {restorePlan.targetOrigin}{" "}
                        and cannot be rolled back.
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
            <div className="space-y-1 rounded border p-2 text-xs">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                <span>
                  Restore <strong>{restoreResult.status}</strong>:{" "}
                  {restoreResult.restoredCount} restored (
                  {restoreResult.restoredFiles ?? 0} files,{" "}
                  {restoreResult.restoredRecords ?? 0} IDB records,{" "}
                  {restoreResult.restoredCacheEntries ?? 0} cache,{" "}
                  {restoreResult.restoredWebStorage ?? 0} web storage),{" "}
                  {restoreResult.skippedCount} skipped,{" "}
                  {restoreResult.failedCount} failed
                  {(restoreResult.unsupportedCount ?? 0) > 0
                    ? `, ${restoreResult.unsupportedCount} unsupported`
                    : ""}
                  .
                </span>
              </div>
              {restoreResult.partialStores &&
                restoreResult.partialStores.length > 0 && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-300">
                    Partial IndexedDB stores (committed before error):{" "}
                    {restoreResult.partialStores.join(", ")}
                  </div>
                )}
              {restoreResult.errors.length > 0 && (
                <div className="text-[11px] text-red-700 dark:text-red-300">
                  {restoreResult.errors[0]?.message}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
