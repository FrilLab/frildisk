import { AlertTriangle, CheckCircle2, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { formatBytes, getMessages, getStorageKindLabel } from "../../core/i18n";
import type {
  ByteUnitSystem,
  CleanableStorageKind,
  CleanupMode,
  CleanupPlan,
  CleanupResult,
  LocaleCode,
} from "../../core/storage/types";
import { sendRequest } from "../../core/transport/protocol";
import { Badge, Button, ErrorAlert, InfoBanner, Modal } from "./primitives";

const ALL_CLEANABLE: CleanableStorageKind[] = [
  "cache-storage",
  "indexeddb",
  "opfs",
  "local-storage",
  "session-storage",
];

export function CleanupDialog({
  open,
  onClose,
  origin,
  tabId,
  locale,
  unitSystem,
  onCompleted,
}: {
  open: boolean;
  onClose: () => void;
  origin: string;
  tabId: number | null;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  onCompleted: () => void;
}) {
  const t = getMessages(locale);
  const [mode, setMode] = useState<CleanupMode>("cache-cleanup");
  const [selectedTargets, setSelectedTargets] = useState<
    CleanableStorageKind[]
  >(["cache-storage"]);
  const [plan, setPlan] = useState<CleanupPlan | null>(null);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const [riskAck, setRiskAck] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setPlan(null);
      setResult(null);
      setRiskAck(false);
      setError(null);
      setMode("cache-cleanup");
      setSelectedTargets(["cache-storage"]);
    }
  }, [open]);

  function handleModeChange(next: CleanupMode) {
    setMode(next);
    setPlan(null);
    setResult(null);
    setRiskAck(false);
    setError(null);
    if (next === "cache-cleanup") {
      setSelectedTargets(["cache-storage"]);
    } else if (next === "site-reset") {
      setSelectedTargets([...ALL_CLEANABLE]);
    }
  }

  function toggleTarget(kind: CleanableStorageKind) {
    setPlan(null);
    setSelectedTargets((prev) =>
      prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind],
    );
  }

  async function handleBuildPlan() {
    if (tabId === null) {
      setError(
        "Cleanup requires an open tab for this origin so FrilDisk can verify exact document and partition scope.",
      );
      return;
    }
    setLoading(true);
    setError(null);
    const res = await sendRequest({
      type: "CREATE_CLEANUP_PLAN",
      origin,
      tabId,
      mode,
      targets: selectedTargets,
    });
    setLoading(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setPlan(res.data);
  }

  async function handleExecute() {
    if (!plan) return;
    setLoading(true);
    setError(null);
    const res = await sendRequest({
      type: "EXECUTE_CLEANUP_PLAN",
      planId: plan.id,
      userConfirmed: true,
      riskAcknowledged: riskAck,
    });
    setLoading(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setResult(res.data);
    onCompleted();
  }

  return (
    <Modal open={open} onClose={onClose} title={t.cleanupTitle}>
      <div className="space-y-3">
        <div className="flex items-center justify-between rounded-md border px-3 py-2">
          <div>
            <div className="text-[11px] fd-text-muted">Target Origin</div>
            <div className="font-mono text-xs font-semibold">{origin}</div>
          </div>
          <Badge variant="green">Cookies Preserved</Badge>
        </div>

        {error && (
          <ErrorAlert message={error} onDismiss={() => setError(null)} />
        )}

        {result ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-md border p-3">
              {result.status === "completed" ? (
                <CheckCircle2 className="h-5 w-5 text-emerald-600" />
              ) : (
                <AlertTriangle className="h-5 w-5 text-amber-600" />
              )}
              <div>
                <div className="font-semibold capitalize">
                  Cleanup {result.status}
                </div>
                <div className="text-xs fd-text-muted space-y-0.5">
                  <div>
                    Estimated usage:{" "}
                    {formatBytes(result.beforeBytes, unitSystem, locale)} →{" "}
                    {formatBytes(result.afterBytes, unitSystem, locale)} (Est.
                    delta:{" "}
                    {formatBytes(
                      result.estimatedUsageDeltaBytes,
                      unitSystem,
                      locale,
                    )}
                    )
                  </div>
                  <div>
                    Logical removed:{" "}
                    {formatBytes(
                      result.logicalRemovedBytes,
                      unitSystem,
                      locale,
                    )}{" "}
                    • Physical disk recovery: <em>Unknown (browser-managed)</em>
                  </div>
                </div>
              </div>
            </div>

            {result.error && <ErrorAlert message={result.error.message} />}

            <div className="rounded-md border divide-y text-xs">
              {result.targetResults.map((tr) => (
                <div
                  key={tr.kind}
                  className="flex items-center justify-between px-3 py-2"
                >
                  <span>{getStorageKindLabel(tr.kind, locale)}</span>
                  <div className="flex items-center gap-2">
                    {tr.error && (
                      <span className="text-[11px] text-red-600">
                        {tr.error.message}
                      </span>
                    )}
                    <Badge
                      variant={
                        tr.status === "deleted"
                          ? "green"
                          : tr.status === "partial" || tr.status === "pending"
                            ? "yellow"
                            : "red"
                      }
                    >
                      {tr.pendingBrowserDeletion
                        ? "pending (browser queued)"
                        : tr.status}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex justify-end">
              <Button variant="primary" onClick={onClose}>
                {t.actionClose}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {/* Mode selector */}
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  ["cache-cleanup", t.cleanupModeCache],
                  ["selective-cleanup", t.cleanupModeSelective],
                  ["site-reset", t.cleanupModeSiteReset],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => handleModeChange(m)}
                  className={`cursor-pointer rounded-md border px-2.5 py-2 text-left text-xs font-medium ${
                    mode === m
                      ? "border-[#1186CE] bg-sky-50 text-[#0d6fab] dark:bg-sky-950/50 dark:text-sky-300"
                      : "hover:bg-[var(--fd-surface-muted)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Selective target checkboxes */}
            <div className="rounded-md border p-3 space-y-2">
              <div className="text-[11px] font-medium fd-text-muted">
                Verified Document-Scoped Targets (Cookies & HTTP Cache Excluded)
              </div>
              <div className="grid grid-cols-2 gap-2">
                {ALL_CLEANABLE.map((kind) => {
                  const checked = selectedTargets.includes(kind);
                  const disabled = mode !== "selective-cleanup";
                  return (
                    <label
                      key={kind}
                      className="flex items-center gap-2 text-xs cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => toggleTarget(kind)}
                      />
                      <span>{getStorageKindLabel(kind, locale)}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <InfoBanner tone="warning">
              <div className="space-y-1">
                <div>{t.cleanupCookiesNotice}</div>
                <div>{t.cleanupLoginWarning}</div>
                <div>{t.cleanupOfflineWarning}</div>
              </div>
            </InfoBanner>

            {plan && (
              <div className="rounded-md border p-3 space-y-2 bg-[var(--fd-surface-muted)]">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-xs">
                    Plan Ready ({plan.id})
                  </span>
                  <Badge variant={plan.status === "ready" ? "green" : "red"}>
                    {plan.status}
                  </Badge>
                </div>
                {plan.status === "invalidated" ? (
                  <div className="flex items-center gap-1.5 text-xs text-red-600">
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>{plan.invalidationReason}</span>
                  </div>
                ) : (
                  <>
                    <div className="text-xs">
                      {t.cleanupRecoverable}:{" "}
                      <strong>
                        {formatBytes(
                          plan.estimatedRecoverableBytes,
                          unitSystem,
                          locale,
                        )}
                      </strong>
                    </div>
                    {plan.unknownSizeTargets.length > 0 && (
                      <div className="text-[11px] fd-text-muted">
                        {t.cleanupUnknownTargets}:{" "}
                        {plan.unknownSizeTargets
                          .map((k) => getStorageKindLabel(k, locale))
                          .join(", ")}
                      </div>
                    )}
                    {plan.disclosures.requiresRiskAcknowledgement && (
                      <label className="mt-2 flex items-start gap-2 rounded border border-amber-400 bg-amber-50 p-2 text-xs text-amber-950 dark:bg-amber-950/60 dark:text-amber-100">
                        <input
                          type="checkbox"
                          checked={riskAck}
                          onChange={(e) => setRiskAck(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span>{t.cleanupRiskCheckbox}</span>
                      </label>
                    )}
                  </>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="outline" onClick={onClose}>
                {t.actionCancel}
              </Button>
              {!plan || plan.status === "invalidated" ? (
                <Button
                  variant="primary"
                  disabled={loading || selectedTargets.length === 0}
                  onClick={handleBuildPlan}
                >
                  {loading ? "Validating..." : "Plan & Verify Scope"}
                </Button>
              ) : (
                <Button
                  variant="danger"
                  disabled={
                    loading ||
                    (plan.disclosures.requiresRiskAcknowledgement && !riskAck)
                  }
                  onClick={handleExecute}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {loading ? "Executing..." : t.cleanupConfirmButton}
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
