import { Bell, Play, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  createDefaultRule,
  validateStorageRuleInput,
} from "../../../core/automation/rules";
import { formatBytes, formatTimestamp, getMessages } from "../../../core/i18n";
import type {
  ByteUnitSystem,
  CleanupPlan,
  LocaleCode,
  RuleExecutionRecord,
  StorageKind,
  StorageRule,
} from "../../../core/storage/types";
import { sendRequest } from "../../../core/transport/protocol";
import {
  Badge,
  Button,
  Card,
  ErrorAlert,
  InfoBanner,
  Input,
  Select,
  Switch,
} from "../../components/primitives";

export function RulesView({
  locale,
  unitSystem,
  hasAlarms,
  hasNotifications,
  pendingPlans,
  onPermissionsChanged,
}: {
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  hasAlarms: boolean;
  hasNotifications: boolean;
  pendingPlans: readonly CleanupPlan[];
  onPermissionsChanged: () => void;
}) {
  const t = getMessages(locale);
  const [rules, setRules] = useState<StorageRule[]>([]);
  const [logs, setLogs] = useState<RuleExecutionRecord[]>([]);
  const [name, setName] = useState("Cache Storage Alert (> 50 MiB)");
  const [originPattern, setOriginPattern] = useState("*");
  const [category, setCategory] = useState<StorageKind | "total">(
    "cache-storage",
  );
  const [thresholdMb, setThresholdMb] = useState("50");
  const [action, setAction] = useState<StorageRule["action"]>("notify");
  const [autoOptIn, setAutoOptIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const refresh = useCallback(async () => {
    const [rRes, lRes] = await Promise.all([
      sendRequest({ type: "LIST_RULES" }),
      sendRequest({ type: "GET_RULE_LOGS" }),
    ]);
    if (rRes.ok) setRules(rRes.data);
    if (lRes.ok) setLogs(lRes.data);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function requestOptionalPerms() {
    try {
      await chrome.permissions.request({
        permissions: ["alarms", "notifications"],
      });
      onPermissionsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreate() {
    const mb = Number(thresholdMb);
    if (!Number.isFinite(mb) || mb <= 0) {
      setError("Threshold must be a positive number.");
      return;
    }
    const validation = validateStorageRuleInput({
      name,
      originPattern,
      category,
      thresholdBytes: Math.round(mb * 1024 * 1024),
      action,
      autoCleanupOptIn:
        action === "auto-cache-cleanup" &&
        category === "cache-storage" &&
        autoOptIn,
    });
    if (!validation.valid) {
      setError(validation.errors.join(" "));
      return;
    }
    setError(null);
    try {
      const rule = createDefaultRule({
        name,
        originPattern,
        category,
        thresholdBytes: Math.round(mb * 1024 * 1024),
        action,
        autoCleanupOptIn:
          action === "auto-cache-cleanup" &&
          category === "cache-storage" &&
          autoOptIn,
      });
      const res = await sendRequest({ type: "SAVE_RULE", rule });
      if (!res.ok) setError(res.error.message);
      else await refresh();
    } catch (err) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setError(msg);
    }
  }

  async function handleRunNow() {
    setRunning(true);
    const res = await sendRequest({ type: "RUN_RULES_NOW" });
    setRunning(false);
    if (!res.ok) setError(res.error.message);
    else {
      await refresh();
      onPermissionsChanged();
    }
  }

  async function handleExecutePreparedPlan(plan: CleanupPlan) {
    if (
      !window.confirm(
        `Execute prepared Cache Cleanup plan for ${plan.origin}? Cookies will be preserved.`,
      )
    ) {
      return;
    }
    const res = await sendRequest({
      type: "EXECUTE_CLEANUP_PLAN",
      planId: plan.id,
      userConfirmed: true,
      riskAcknowledged: false,
    });
    if (!res.ok) setError(res.error.message);
    else {
      onPermissionsChanged();
      await refresh();
    }
  }

  const canSelectAutoCache =
    category === "cache-storage" && originPattern.trim() !== "*";

  return (
    <div className="space-y-4">
      <InfoBanner>{t.rulesAutoDeleteNotice}</InfoBanner>

      {(!hasAlarms || !hasNotifications) && (
        <Card className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs">
            <strong>
              Optional Permissions for Scheduled Checks &amp; Alerts:
            </strong>{" "}
            Grant <code>alarms</code> and <code>notifications</code> to enable
            opportunistic background checks (alerts are only reported delivered
            when notification permission is granted).
          </div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void requestOptionalPerms()}
          >
            <Bell className="h-3.5 w-3.5" />
            Enable Alarms &amp; Notifications
          </Button>
        </Card>
      )}

      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      {/* Prepared Cleanup Plans Ready for Review */}
      {pendingPlans.length > 0 && (
        <Card className="space-y-2 border-amber-300">
          <h3 className="text-xs font-semibold">
            Prepared Cleanup Plans Ready for Review ({pendingPlans.length})
          </h3>
          <div className="divide-y rounded border">
            {pendingPlans.map((plan) => (
              <div
                key={plan.id}
                className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-xs"
              >
                <div>
                  <div className="font-mono font-semibold">{plan.origin}</div>
                  <div className="text-[11px] fd-text-muted">
                    {plan.mode} • Targets: {plan.targets.join(", ")} • Est.
                    recoverable:{" "}
                    {formatBytes(
                      plan.estimatedRecoverableBytes,
                      unitSystem,
                      locale,
                    )}
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="danger"
                  onClick={() => void handleExecutePreparedPlan(plan)}
                >
                  Review &amp; Execute
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Create Rule */}
      <Card className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">{t.rulesCreate}</h2>
          <Button
            size="sm"
            variant="outline"
            disabled={running}
            onClick={() => void handleRunNow()}
          >
            <Play className="h-3.5 w-3.5" />
            {running ? "Evaluating..." : t.rulesRunNow}
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <Input
            placeholder="Rule name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Input
            placeholder="* or https://example.com"
            value={originPattern}
            onChange={(e) => {
              const v = e.target.value;
              setOriginPattern(v);
              if (v.trim() === "*" && action === "auto-cache-cleanup") {
                setAction("notify");
                setAutoOptIn(false);
              }
            }}
          />
          <Select
            aria-label="Rule category"
            value={category}
            onChange={(e) => {
              const next = e.target.value as StorageKind | "total";
              setCategory(next);
              if (next !== "cache-storage" && action === "auto-cache-cleanup") {
                setAction("notify");
                setAutoOptIn(false);
              }
            }}
          >
            <option value="total">Total Estimated</option>
            <option value="cache-storage">Cache Storage</option>
            <option value="opfs">OPFS</option>
            <option value="indexeddb">IndexedDB</option>
            <option value="local-storage">Local Storage</option>
          </Select>
          <Input
            type="number"
            min={1}
            placeholder="Threshold (MiB)"
            value={thresholdMb}
            onChange={(e) => setThresholdMb(e.target.value)}
          />
          <Select
            aria-label="Rule action"
            value={action}
            onChange={(e) => setAction(e.target.value as StorageRule["action"])}
          >
            <option value="notify">Notify (Default)</option>
            <option value="prepare-plan">Prepare Cleanup Plan</option>
            {canSelectAutoCache && (
              <option value="auto-cache-cleanup">
                Auto Cache Cleanup (Exact Origin Opt-In)
              </option>
            )}
          </Select>
        </div>

        {action === "auto-cache-cleanup" && canSelectAutoCache && (
          <label className="flex items-center gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-950 dark:bg-amber-950/50 dark:text-amber-100">
            <input
              type="checkbox"
              checked={autoOptIn}
              onChange={(e) => setAutoOptIn(e.target.checked)}
            />
            <span>
              I explicitly authorize automatic document-scoped Cache Storage
              cleanup for exact origin <code>{originPattern}</code> when this
              threshold is exceeded (wildcard is forbidden; cookies and user
              data stores are never deleted).
            </span>
          </label>
        )}

        <Button
          size="sm"
          variant="primary"
          disabled={action === "auto-cache-cleanup" && !autoOptIn}
          onClick={() => void handleCreate()}
        >
          <Plus className="h-3.5 w-3.5" />
          Add Rule
        </Button>
      </Card>

      {/* Rules list */}
      <Card className="space-y-2">
        <h3 className="text-xs font-semibold">
          Configured Rules ({rules.length})
        </h3>
        {rules.length === 0 ? (
          <div className="py-3 text-xs fd-text-muted">
            No rules configured yet.
          </div>
        ) : (
          <div className="divide-y rounded border">
            {rules.map((r) => (
              <div
                key={r.id}
                className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="font-semibold flex items-center gap-1.5">
                    <span>{r.name}</span>
                    <Badge variant="blue">{r.action}</Badge>
                    <Badge variant="neutral">{r.category}</Badge>
                  </div>
                  <div className="text-[11px] fd-text-muted">
                    Origin: <code>{r.originPattern}</code> • Threshold:{" "}
                    {formatBytes(r.thresholdBytes, unitSystem, locale)} • Last
                    checked: {formatTimestamp(r.lastEvaluatedAt, locale)}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={r.enabled}
                    ariaLabel={`Toggle ${r.name}`}
                    onCheckedChange={async (enabled) => {
                      await sendRequest({
                        type: "SAVE_RULE",
                        rule: { ...r, enabled },
                      });
                      await refresh();
                    }}
                  />
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={async () => {
                      await sendRequest({ type: "DELETE_RULE", ruleId: r.id });
                      await refresh();
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-red-600" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Rule Execution History */}
      <Card className="space-y-2">
        <h3 className="text-xs font-semibold">
          Rule Execution History ({logs.length})
        </h3>
        {logs.length === 0 ? (
          <div className="py-3 text-xs fd-text-muted">
            No rule evaluations logged yet.
          </div>
        ) : (
          <div className="max-h-60 overflow-auto rounded border">
            <table className="w-full text-left text-xs">
              <thead className="fd-surface-muted border-b text-[11px]">
                <tr>
                  <th className="px-2.5 py-1.5">Time</th>
                  <th className="px-2.5 py-1.5">Rule</th>
                  <th className="px-2.5 py-1.5">Origin</th>
                  <th className="px-2.5 py-1.5">Outcome</th>
                  <th className="px-2.5 py-1.5">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y text-[11px]">
                {logs.slice(0, 50).map((log) => (
                  <tr key={log.id}>
                    <td className="px-2.5 py-1.5 fd-text-muted">
                      {formatTimestamp(log.evaluatedAt, locale)}
                    </td>
                    <td className="px-2.5 py-1.5 font-medium">
                      {log.ruleName}
                    </td>
                    <td className="px-2.5 py-1.5 font-mono">{log.origin}</td>
                    <td className="px-2.5 py-1.5">
                      <Badge variant="neutral">{log.outcome}</Badge>
                    </td>
                    <td className="px-2.5 py-1.5 fd-text-muted">
                      {log.details}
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
