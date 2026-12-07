import {
  evaluateStorageRule,
  isRuleSafeForAutoCleanup,
  RULES_ALARM_NAME,
} from "../core/automation/rules";
import { detectRuntimeCapabilities } from "../core/capabilities/matrix";
import {
  buildCleanupPlan,
  invalidateCleanupPlan,
  runSafeCleanupPipeline,
} from "../core/cleanup/engine";
import { ScanCoordinator } from "../core/discovery/scanner";
import { detectDuplicateContent } from "../core/inspection/duplicates";
import { primaryDisplayBytes } from "../core/measurement/normalize";
import { getStore } from "../core/persistence/db";
import { loadSettings, saveSettings } from "../core/persistence/settings";
import {
  sanitizeRelativePath,
  validateRuntimeSender,
} from "../core/security/guard";
import { sha256Hex } from "../core/snapshot/archive";
import { createSnapshotManifest } from "../core/snapshot/manifest";
import { buildRestorePlan } from "../core/snapshot/restore";
import {
  pageCacheDelete,
  pageCacheEntries,
  pageCachePreview,
  pageCachePutEntry,
  pageCachesList,
  pageExecuteScopedCleanup,
  pageIdbListDatabases,
  pageIdbMutate,
  pageIdbReadRecords,
  pageInspectAiArtifacts,
  pageInspectPwa,
  pageInspectStorageBuckets,
  pageOpfsDeleteEntry,
  pageOpfsHashFile,
  pageOpfsListAllFiles,
  pageOpfsListDirectory,
  pageOpfsPreviewFile,
  pageOpfsReadChunk,
  pageOpfsWriteFile,
  pageWebStorageList,
  pageWebStorageMutate,
} from "../core/storage/adapters/page-bridge";
import {
  canonicalOrigin,
  isInspectableUrl,
  originsEqual,
  parseOriginIdentity,
} from "../core/storage/origin";
import type {
  CleanableStorageKind,
  CleanupPlan,
  RestoreResult,
  RuleExecutionRecord,
  SnapshotManifestEntry,
  StorageError,
} from "../core/storage/types";
import type {
  ActiveTabState,
  ExtensionOverviewState,
  FrilDiskRequest,
  FrilDiskResponse,
  FullSnapshotExportBundle,
  OpenTabTarget,
} from "../core/transport/protocol";

const EXTENSION_VERSION = "2.0.0-rc.1";

function ok<T>(data: T): FrilDiskResponse<T> {
  return { ok: true, data };
}

function fail(error: StorageError): FrilDiskResponse<never> {
  return { ok: false, error };
}

function toStorageError(err: unknown, origin?: string): StorageError {
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    return err as StorageError;
  }
  const message = err instanceof Error ? err.message : String(err);
  const isPerm =
    message.toLowerCase().includes("cannot access") ||
    message.toLowerCase().includes("permission");
  return {
    code: isPerm ? "PERMISSION_REQUIRED" : "EXECUTION_FAILED",
    message,
    recoverable: true,
    ...(origin ? { origin } : {}),
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
  return u8;
}

export default defineBackground(() => {
  const store = getStore();
  const scanner = new ScanCoordinator(store);
  const pendingPlans = new Map<string, CleanupPlan>();
  const activeOpAborts = new Map<string, AbortController>();

  async function hasOriginPermission(origin: string): Promise<boolean> {
    try {
      return await chrome.permissions.contains({ origins: [`${origin}/*`] });
    } catch {
      return false;
    }
  }

  async function listOpenTargets(): Promise<OpenTabTarget[]> {
    const tabs = await chrome.tabs.query({});
    const out: OpenTabTarget[] = [];
    for (const tab of tabs) {
      if (tab.id === undefined || !tab.url || !isInspectableUrl(tab.url)) {
        continue;
      }
      const parsed = parseOriginIdentity(tab.url);
      if (!parsed) continue;
      const hasPerm = await hasOriginPermission(parsed.origin);
      out.push({
        tabId: tab.id,
        origin: parsed.origin,
        siteGroup: parsed.siteGroup,
        title: tab.title ?? parsed.hostname,
        active: Boolean(tab.active),
        incognito: Boolean(tab.incognito),
        hasPermission: hasPerm,
      });
    }
    return out;
  }

  async function runInVerifiedTab<T, Args extends unknown[]>(
    tabId: number,
    expectedOrigin: string,
    func: (...args: Args) => Promise<{
      ok: boolean;
      data?: T;
      errorCode?: string;
      errorMessage?: string;
    }>,
    args: Args,
  ): Promise<T> {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || !isInspectableUrl(tab.url)) {
      throw {
        code: "RESTRICTED_URL",
        message: "Target tab is not an inspectable HTTP(S) page.",
        recoverable: false,
      } satisfies StorageError;
    }
    const actualOrigin = canonicalOrigin(tab.url);
    if (!actualOrigin || !originsEqual(actualOrigin, expectedOrigin)) {
      throw {
        code: "NAVIGATION_CHANGED",
        message: `Tab navigated away from ${expectedOrigin}. Refresh target before continuing.`,
        recoverable: true,
        origin: expectedOrigin,
      } satisfies StorageError;
    }

    const res = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func,
      args,
    });
    const op = res[0]?.result;
    if (!op || !op.ok) {
      throw {
        code: (op?.errorCode as StorageError["code"]) ?? "EXECUTION_FAILED",
        message: op?.errorMessage ?? "Page operation failed.",
        recoverable: true,
        origin: expectedOrigin,
      } satisfies StorageError;
    }
    return op.data as T;
  }

  async function syncRulesAlarm(): Promise<void> {
    try {
      const hasAlarms = await chrome.permissions.contains({
        permissions: ["alarms"],
      });
      if (!hasAlarms || !chrome.alarms) return;
      const rules = await store.getRules();
      const enabled = rules.filter((r) => r.enabled);
      if (enabled.length === 0) {
        await chrome.alarms.clear(RULES_ALARM_NAME);
        return;
      }
      const minInterval = Math.max(
        5,
        Math.min(...enabled.map((r) => r.checkIntervalMinutes)),
      );
      await chrome.alarms.create(RULES_ALARM_NAME, {
        periodInMinutes: minInterval,
      });
    } catch {
      // Optional alarms permission not granted
    }
  }

  async function evaluateAllRules(): Promise<RuleExecutionRecord[]> {
    const [rules, records, settings, openTabs] = await Promise.all([
      store.getRules(),
      store.getAllOrigins(),
      loadSettings(),
      listOpenTargets(),
    ]);

    const history = await store.getHistory();
    const previousBytesByOrigin = new Map<string, number>();
    const grouped = new Map<string, typeof history>();
    for (const h of history) {
      const list = grouped.get(h.origin) ?? [];
      list.push(h);
      grouped.set(h.origin, list);
    }
    for (const [origin, list] of grouped.entries()) {
      if (list.length >= 2) {
        const prev = list[list.length - 2]!;
        const b = prev.estimatedTotalBytes ?? prev.logicalMeasuredBytes;
        if (b !== null) previousBytesByOrigin.set(origin, b);
      }
    }

    const hasNotifications = await chrome.permissions
      .contains({ permissions: ["notifications"] })
      .catch(() => false);

    const logs: RuleExecutionRecord[] = [];
    const now = Date.now();

    for (const rule of rules) {
      if (!rule.enabled) continue;
      const decisions = evaluateStorageRule(rule, {
        records,
        protectedOrigins: settings.protectedOrigins,
        previousBytesByOrigin,
        now,
      });

      let lastDedupeKey = rule.lastDedupeKey;
      let triggered = false;

      for (const decision of decisions) {
        let finalOutcome = decision.outcome;
        let finalDetails = decision.details;

        if (decision.outcome === "notified") {
          triggered = true;
          lastDedupeKey = decision.dedupeKey;
          if (hasNotifications && chrome.notifications) {
            chrome.notifications.create(`frildisk-rule-${Date.now()}`, {
              type: "basic",
              iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
              title: `FrilDisk: ${rule.name}`,
              message: `${decision.origin} — ${decision.details}`,
            });
          }
        } else if (decision.outcome === "plan-prepared") {
          triggered = true;
          lastDedupeKey = decision.dedupeKey;
          const openTab = openTabs.find((t) =>
            originsEqual(t.origin, decision.origin),
          );
          const rec = records.find((r) =>
            originsEqual(r.origin, decision.origin),
          );
          if (openTab) {
            const plan = buildCleanupPlan({
              origin: decision.origin,
              mode: "cache-cleanup",
              requestedTargets: ["cache-storage"],
              context: {
                tabId: openTab.tabId,
                frameId: 0,
                documentId: "",
                incognito: openTab.incognito,
              },
              partition: rec?.measurement?.partition ?? "first-party",
              measurement: rec?.measurement ?? null,
              protectedOrigins: settings.protectedOrigins,
            });
            pendingPlans.set(plan.id, plan);
            finalDetails = `Prepared Cache Cleanup review plan (${plan.id}).`;
          }
        } else if (
          decision.outcome === "auto-cleaned-cache" &&
          isRuleSafeForAutoCleanup(rule)
        ) {
          const openTab = openTabs.find(
            (t) => originsEqual(t.origin, decision.origin) && !t.incognito,
          );
          const hasPerm = await hasOriginPermission(decision.origin);
          if (!openTab || !hasPerm) {
            finalOutcome = "skipped-permission";
            finalDetails =
              "Auto cache cleanup requires an open authorized tab for verified document-scoped execution.";
          } else {
            try {
              await runInVerifiedTab(
                openTab.tabId,
                decision.origin,
                pageExecuteScopedCleanup,
                [decision.origin, ["cache-storage"]],
              );
              triggered = true;
              lastDedupeKey = decision.dedupeKey;
              await scanner
                .scanTab({
                  id: openTab.tabId,
                  url: decision.origin,
                  incognito: false,
                })
                .catch(() => null);
              finalDetails =
                "Executed opted-in document-scoped Cache Storage cleanup (cookies preserved).";
            } catch (err) {
              finalOutcome = "error";
              finalDetails = err instanceof Error ? err.message : String(err);
            }
          }
        }

        const logEntry: RuleExecutionRecord = {
          id: `rlog-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          ruleId: rule.id,
          ruleName: rule.name,
          origin: decision.origin,
          evaluatedAt: now,
          outcome: finalOutcome,
          measuredBytes: decision.measuredBytes,
          details: finalDetails,
        };
        await store.appendRuleLog(logEntry);
        logs.push(logEntry);
      }

      await store.putRule({
        ...rule,
        lastEvaluatedAt: now,
        ...(triggered ? { lastTriggeredAt: now } : {}),
        ...(lastDedupeKey ? { lastDedupeKey } : {}),
      });
    }

    return logs;
  }

  // Navigation & tab lifecycle invalidation
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === "loading") {
      // Invalidate any pending cleanup plan tied to this tab
      for (const [planId, plan] of pendingPlans.entries()) {
        if (plan.context.tabId === tabId) {
          pendingPlans.set(
            planId,
            invalidateCleanupPlan(
              plan,
              "Tab navigated or reloaded after cleanup plan was created.",
            ),
          );
        }
      }
      if (changeInfo.url) {
        const origin = canonicalOrigin(changeInfo.url);
        if (origin) {
          void scanner.markOriginStaleOnNavigation(
            origin,
            "Tab navigated; refresh for current measurement.",
          );
        }
      }
    }

    // Opt-in passive scanning ONLY when explicitly enabled + host permission granted + non-incognito
    if (changeInfo.status === "complete" && tab.url && !tab.incognito) {
      void (async () => {
        const settings = await loadSettings();
        if (!settings.passiveScanEnabled) return;
        const origin = canonicalOrigin(tab.url!);
        if (!origin || !isInspectableUrl(tab.url)) return;
        const hasPerm = await hasOriginPermission(origin);
        if (!hasPerm) return;
        await scanner
          .scanTab(
            { id: tabId, url: tab.url!, incognito: false },
            { isPassive: true },
          )
          .catch(() => null);
      })();
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    for (const [planId, plan] of pendingPlans.entries()) {
      if (plan.context.tabId === tabId) {
        pendingPlans.set(
          planId,
          invalidateCleanupPlan(plan, "Target tab was closed."),
        );
      }
    }
  });

  chrome.permissions.onRemoved.addListener(() => {
    for (const [planId, plan] of pendingPlans.entries()) {
      pendingPlans.set(
        planId,
        invalidateCleanupPlan(
          plan,
          "Permissions changed after cleanup plan was created.",
        ),
      );
    }
  });

  if (chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === RULES_ALARM_NAME) {
        void evaluateAllRules();
      }
    });
  }

  // Service worker startup recovery: re-sync alarms cleanly
  void syncRulesAlarm();

  async function handleMessage(
    request: FrilDiskRequest,
  ): Promise<FrilDiskResponse> {
    switch (request.type) {
      case "PING":
        return ok({ pong: true, version: EXTENSION_VERSION });

      case "GET_STATE": {
        const [origins, settings, caps] = await Promise.all([
          store.getAllOrigins(),
          loadSettings(),
          detectRuntimeCapabilities(),
        ]);
        const state: ExtensionOverviewState = {
          origins,
          activeSession: scanner.getActiveSession(),
          settings,
          pendingPlans: Array.from(pendingPlans.values()),
          capabilities: {
            hasHostPermission: caps.hasOptionalHostPermission,
            hasAlarms: caps.hasAlarms,
            hasNotifications: caps.hasNotifications,
            hasDownloads: caps.hasDownloads,
          },
        };
        return ok(state);
      }

      case "GET_SETTINGS":
        return ok(await loadSettings());

      case "UPDATE_SETTINGS": {
        const next = await saveSettings(request.patch);
        // Sync protected flags in stored origin registry & invalidate conflicting plans
        const allOrigins = await store.getAllOrigins();
        for (const rec of allOrigins) {
          const isProt = next.protectedOrigins.some((p) =>
            originsEqual(p, rec.origin),
          );
          if (rec.protected !== isProt) {
            await store.putOrigin({ ...rec, protected: isProt });
          }
        }
        for (const [planId, plan] of pendingPlans.entries()) {
          if (next.protectedOrigins.some((p) => originsEqual(p, plan.origin))) {
            pendingPlans.set(
              planId,
              invalidateCleanupPlan(
                plan,
                "Origin became protected after plan creation.",
              ),
            );
          }
        }
        return ok(next);
      }

      case "LIST_OPEN_TABS":
        return ok(await listOpenTargets());

      case "GET_ACTIVE_TAB_STATE": {
        const [activeTab] = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
        let targetTab = activeTab;
        if (
          targetTab?.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)
        ) {
          const all = await chrome.tabs.query({ lastFocusedWindow: true });
          const webTab = all.find((t) => t.url && isInspectableUrl(t.url));
          if (webTab) targetTab = webTab;
        }
        if (!targetTab || targetTab.id === undefined) {
          return ok<ActiveTabState>({
            tab: null,
            record: null,
            restricted: true,
            restrictedReason: "No active browser tab found.",
          });
        }
        if (!targetTab.url) {
          return ok<ActiveTabState>({
            tab: null,
            record: null,
            restricted: true,
            restrictedReason:
              "Site access is not granted for the active tab. Click the FrilDisk toolbar button on a web page or grant optional site access in Settings.",
          });
        }
        if (!isInspectableUrl(targetTab.url)) {
          return ok<ActiveTabState>({
            tab: null,
            record: null,
            restricted: true,
            restrictedReason:
              "Current tab uses a browser-internal or restricted URL.",
          });
        }
        const parsed = parseOriginIdentity(targetTab.url);
        if (!parsed) {
          return ok<ActiveTabState>({
            tab: null,
            record: null,
            restricted: true,
            restrictedReason: "Unable to parse active tab origin.",
          });
        }
        const [record, hasPerm] = await Promise.all([
          store.getOrigin(parsed.origin),
          hasOriginPermission(parsed.origin),
        ]);
        return ok<ActiveTabState>({
          tab: {
            tabId: targetTab.id,
            origin: parsed.origin,
            siteGroup: parsed.siteGroup,
            title: targetTab.title ?? parsed.hostname,
            active: true,
            incognito: Boolean(targetTab.incognito),
            hasPermission: hasPerm,
          },
          record: record ?? null,
          restricted: false,
        });
      }

      case "SCAN_CURRENT_TAB": {
        const [activeTab] = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
        if (!activeTab || activeTab.id === undefined) {
          return fail({
            code: "NOT_FOUND",
            message: "No active tab available to scan.",
            recoverable: true,
          });
        }
        const rec = await scanner.scanTab(
          {
            id: activeTab.id,
            ...(activeTab.url ? { url: activeTab.url } : {}),
            incognito: Boolean(activeTab.incognito),
          },
          request.requestId ? { requestId: request.requestId } : undefined,
        );
        return ok(rec);
      }

      case "SCAN_TAB": {
        const tab = await chrome.tabs.get(request.tabId);
        if (tab.id === undefined) {
          return fail({
            code: "NOT_FOUND",
            message: "Target tab not found.",
            recoverable: true,
          });
        }
        const rec = await scanner.scanTab(
          {
            id: tab.id,
            ...(tab.url ? { url: tab.url } : {}),
            incognito: Boolean(tab.incognito),
          },
          request.requestId ? { requestId: request.requestId } : undefined,
        );
        return ok(rec);
      }

      case "SCAN_OPEN_TABS":
        return ok(await scanner.scanOpenTabs("open-tabs", request.requestId));

      case "ABORT_OPERATION": {
        const abortedScan = scanner.abortOperation(request.requestId);
        const ctrl = activeOpAborts.get(request.requestId);
        if (ctrl) {
          ctrl.abort();
          activeOpAborts.delete(request.requestId);
        }
        return ok({ aborted: abortedScan || Boolean(ctrl) });
      }

      case "SET_ORIGIN_PROTECTED": {
        const canonical = canonicalOrigin(request.origin);
        if (!canonical) {
          return fail({
            code: "INVALID_ORIGIN",
            message: "Invalid origin.",
            recoverable: false,
          });
        }
        const settings = await loadSettings();
        const nextProtected = request.protected
          ? Array.from(new Set([...settings.protectedOrigins, canonical]))
          : settings.protectedOrigins.filter(
              (p) => !originsEqual(p, canonical),
            );
        await saveSettings({ protectedOrigins: nextProtected });

        const existing = await store.getOrigin(canonical);
        const parsed = parseOriginIdentity(canonical)!;
        const updated = existing
          ? { ...existing, protected: request.protected }
          : {
              origin: canonical,
              siteGroup: parsed.siteGroup,
              firstSeenAt: Date.now(),
              lastScannedAt: null,
              protected: request.protected,
              measurement: null,
            };
        await store.putOrigin(updated);

        if (request.protected) {
          for (const [planId, plan] of pendingPlans.entries()) {
            if (originsEqual(plan.origin, canonical)) {
              pendingPlans.set(
                planId,
                invalidateCleanupPlan(
                  plan,
                  "Origin was marked protected after plan creation.",
                ),
              );
            }
          }
        }
        return ok(updated);
      }

      case "CREATE_CLEANUP_PLAN": {
        const tab = await chrome.tabs.get(request.tabId);
        const canonical = canonicalOrigin(request.origin);
        if (!canonical || !tab.url || !originsEqual(tab.url, canonical)) {
          return fail({
            code: "NAVIGATION_CHANGED",
            message:
              "Target tab does not currently match the requested origin.",
            recoverable: true,
          });
        }
        const [settings, existing] = await Promise.all([
          loadSettings(),
          store.getOrigin(canonical),
        ]);
        // Probe documentId via lightweight scripting call so navigation invalidation is strict
        let documentId = existing?.measurement?.lastContext?.documentId ?? "";
        try {
          const probe = await chrome.scripting.executeScript({
            target: { tabId: request.tabId, frameIds: [0] },
            func: () => window.location.origin,
          });
          documentId = probe[0]?.documentId ?? documentId;
        } catch {
          // Will be caught by permission check if unavailable
        }

        const plan = buildCleanupPlan({
          origin: canonical,
          mode: request.mode,
          requestedTargets: request.targets,
          context: {
            tabId: request.tabId,
            frameId: 0,
            documentId,
            incognito: Boolean(tab.incognito),
          },
          partition: existing?.measurement?.partition ?? "first-party",
          measurement: existing?.measurement ?? null,
          protectedOrigins: settings.protectedOrigins,
        });
        pendingPlans.set(plan.id, plan);
        return ok(plan);
      }

      case "EXECUTE_CLEANUP_PLAN": {
        const plan = pendingPlans.get(request.planId);
        if (!plan) {
          return fail({
            code: "NOT_FOUND",
            message: "Cleanup plan not found or expired. Create a new plan.",
            recoverable: true,
          });
        }
        const [settings, existing] = await Promise.all([
          loadSettings(),
          store.getOrigin(plan.origin),
        ]);
        const tab = await chrome.tabs.get(plan.context.tabId).catch(() => null);
        let liveDocumentId: string | undefined;
        let hasPerm = false;
        if (tab?.id !== undefined && tab.url) {
          try {
            const probe = await chrome.scripting.executeScript({
              target: { tabId: tab.id, frameIds: [0] },
              func: () => window.location.origin,
            });
            liveDocumentId = probe[0]?.documentId;
            hasPerm = true;
          } catch {
            hasPerm = false;
          }
        }

        const beforeBytes = primaryDisplayBytes(existing?.measurement).bytes;
        const result = await runSafeCleanupPipeline({
          plan,
          protectedOrigins: settings.protectedOrigins,
          hasPermission: hasPerm,
          liveUrl: tab?.url,
          ...(liveDocumentId !== undefined ? { liveDocumentId } : {}),
          ...(tab?.id !== undefined ? { liveTabId: tab.id } : {}),
          userConfirmed: request.userConfirmed,
          riskAcknowledged: request.riskAcknowledged,
          beforeBytes,
          executeTargets: async (origin, targets) =>
            runInVerifiedTab(
              plan.context.tabId,
              origin,
              pageExecuteScopedCleanup,
              [origin, targets],
            ),
          remeasureAfter: async () => {
            if (!tab?.id || !tab.url) return null;
            const rescanned = await scanner.scanTab({
              id: tab.id,
              url: tab.url,
              incognito: Boolean(tab.incognito),
            });
            return primaryDisplayBytes(rescanned.measurement).bytes;
          },
        });

        pendingPlans.delete(plan.id);

        if (!plan.context.incognito) {
          await store.appendCleanupLog({
            id: `clog-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            planId: plan.id,
            origin: plan.origin,
            mode: plan.mode,
            targets: plan.targets,
            executedAt: result.finishedAt,
            status: result.status,
            beforeBytes: result.beforeBytes,
            afterBytes: result.afterBytes,
            reclaimedBytes: result.reclaimedBytes,
            failedTargets: result.targetResults
              .filter((r) => r.status === "failed" || r.status === "partial")
              .map((r) => r.kind),
          });
        }

        return ok(result);
      }

      case "GET_HISTORY":
        return ok(await store.getHistory(request.origin));

      case "GET_CLEANUP_LOGS":
        return ok(await store.getCleanupLogs());

      case "GET_ACTIVITY_SAMPLES":
        return ok(await store.getActivity(request.origin));

      case "CLEAR_HISTORY":
        await store.clearHistory(request.origin);
        return ok({ cleared: true });

      // =====================================================================
      // Phase 2: Developer Inspector
      // =====================================================================
      case "INSPECT_OPFS_LIST":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsListDirectory,
            [request.origin, request.path],
          ),
        );

      case "INSPECT_OPFS_LIST_ALL":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsListAllFiles,
            [request.origin, request.maxEntries ?? 1000],
          ),
        );

      case "INSPECT_OPFS_PREVIEW":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsPreviewFile,
            [request.origin, request.path, request.maxBytes ?? 64 * 1024],
          ),
        );

      case "INSPECT_OPFS_READ_CHUNK":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsReadChunk,
            [request.origin, request.path, request.offset, request.length],
          ),
        );

      case "INSPECT_OPFS_HASH":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsHashFile,
            [request.origin, request.path, 32 * 1024 * 1024],
          ),
        );

      case "INSPECT_OPFS_DELETE": {
        if (!request.confirmed) {
          return fail({
            code: "UNSUPPORTED_SCOPE",
            message: "Explicit confirmation required to delete OPFS entry.",
            recoverable: true,
          });
        }
        const settings = await loadSettings();
        if (
          settings.protectedOrigins.some((p) => originsEqual(p, request.origin))
        ) {
          return fail({
            code: "PROTECTED_ORIGIN",
            message: "Origin is protected. Deletion blocked.",
            recoverable: false,
            origin: request.origin,
          });
        }
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsDeleteEntry,
            [request.origin, request.path, Boolean(request.recursive)],
          ),
        );
      }

      case "INSPECT_IDB_DATABASES":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageIdbListDatabases,
            [request.origin],
          ),
        );

      case "INSPECT_IDB_RECORDS":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageIdbReadRecords,
            [
              request.origin,
              request.dbName,
              request.storeName,
              request.offset,
              request.limit,
              request.query ?? "",
            ],
          ),
        );

      case "INSPECT_IDB_PUT_RECORD":
      case "INSPECT_IDB_DELETE_RECORD":
      case "INSPECT_IDB_CLEAR_STORE":
      case "INSPECT_IDB_DELETE_DB": {
        if (!request.confirmed) {
          return fail({
            code: "UNSUPPORTED_SCOPE",
            message: "Explicit confirmation required for IndexedDB mutation.",
            recoverable: true,
          });
        }
        const settings = await loadSettings();
        if (
          settings.protectedOrigins.some((p) => originsEqual(p, request.origin))
        ) {
          return fail({
            code: "PROTECTED_ORIGIN",
            message: "Origin is protected. IndexedDB mutation blocked.",
            recoverable: false,
            origin: request.origin,
          });
        }
        const action =
          request.type === "INSPECT_IDB_PUT_RECORD"
            ? "put"
            : request.type === "INSPECT_IDB_DELETE_RECORD"
              ? "delete-record"
              : request.type === "INSPECT_IDB_CLEAR_STORE"
                ? "clear-store"
                : "delete-db";
        const storeName = "storeName" in request ? request.storeName : "";
        const encodedKey =
          "encodedKey" in request ? request.encodedKey : undefined;
        const encodedValue =
          "encodedValue" in request ? request.encodedValue : undefined;
        await runInVerifiedTab(request.tabId, request.origin, pageIdbMutate, [
          request.origin,
          action,
          request.dbName,
          storeName,
          encodedKey,
          encodedValue,
        ]);
        return ok(
          action === "put"
            ? { updated: true }
            : action === "clear-store"
              ? { cleared: true }
              : { deleted: true },
        );
      }

      case "INSPECT_CACHES_LIST":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageCachesList,
            [request.origin],
          ),
        );

      case "INSPECT_CACHE_ENTRIES":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageCacheEntries,
            [request.origin, request.cacheName, request.offset, request.limit],
          ),
        );

      case "INSPECT_CACHE_PREVIEW":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageCachePreview,
            [
              request.origin,
              request.cacheName,
              request.url,
              request.maxBytes ?? 64 * 1024,
            ],
          ),
        );

      case "INSPECT_CACHE_DELETE_ENTRY":
      case "INSPECT_CACHE_DELETE_CACHE": {
        if (!request.confirmed) {
          return fail({
            code: "UNSUPPORTED_SCOPE",
            message:
              "Explicit confirmation required to delete Cache Storage data.",
            recoverable: true,
          });
        }
        const settings = await loadSettings();
        if (
          settings.protectedOrigins.some((p) => originsEqual(p, request.origin))
        ) {
          return fail({
            code: "PROTECTED_ORIGIN",
            message: "Origin is protected. Cache deletion blocked.",
            recoverable: false,
            origin: request.origin,
          });
        }
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageCacheDelete,
            [
              request.origin,
              request.cacheName,
              request.type === "INSPECT_CACHE_DELETE_ENTRY"
                ? request.url
                : null,
            ],
          ),
        );
      }

      case "INSPECT_WEB_STORAGE_LIST":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageWebStorageList,
            [request.origin, request.area],
          ),
        );

      case "INSPECT_WEB_STORAGE_SET":
      case "INSPECT_WEB_STORAGE_DELETE": {
        if (!request.confirmed) {
          return fail({
            code: "UNSUPPORTED_SCOPE",
            message: "Explicit confirmation required for Web Storage mutation.",
            recoverable: true,
          });
        }
        const settings = await loadSettings();
        if (
          settings.protectedOrigins.some((p) => originsEqual(p, request.origin))
        ) {
          return fail({
            code: "PROTECTED_ORIGIN",
            message: "Origin is protected. Web Storage mutation blocked.",
            recoverable: false,
            origin: request.origin,
          });
        }
        await runInVerifiedTab(
          request.tabId,
          request.origin,
          pageWebStorageMutate,
          [
            request.origin,
            request.area,
            request.type === "INSPECT_WEB_STORAGE_SET" ? "set" : "delete",
            request.key,
            request.type === "INSPECT_WEB_STORAGE_SET" ? request.value : "",
          ],
        );
        return ok(
          request.type === "INSPECT_WEB_STORAGE_SET"
            ? { updated: true }
            : { deleted: true },
        );
      }

      case "INSPECT_PWA_SUMMARY":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageInspectPwa,
            [request.origin],
          ),
        );

      case "INSPECT_AI_ARTIFACTS":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageInspectAiArtifacts,
            [request.origin],
          ),
        );

      case "INSPECT_STORAGE_BUCKETS":
        return ok(
          await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageInspectStorageBuckets,
            [request.origin],
          ),
        );

      // =====================================================================
      // Phase 3: Snapshots, Restore, Rules & Duplicates
      // =====================================================================
      case "LIST_SNAPSHOTS":
        return ok(await store.getSnapshots());

      case "DELETE_SNAPSHOT":
        await store.deleteSnapshot(request.snapshotId);
        return ok({ deleted: true });

      case "CREATE_METADATA_SNAPSHOT": {
        const entries: SnapshotManifestEntry[] = [];
        for (const kind of request.kinds) {
          if (kind === "opfs") {
            const files = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageOpfsListAllFiles,
              [request.origin, 1000],
            );
            for (const f of files) {
              entries.push({
                id: `opfs:${f.path}`,
                kind: "opfs",
                path: f.path,
                bytes: f.bytes,
                lastModified: f.lastModified,
                mimeType: f.mimeType,
              });
            }
          } else if (kind === "local-storage" || kind === "session-storage") {
            const area = kind === "local-storage" ? "local" : "session";
            const items = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageWebStorageList,
              [request.origin, area],
            );
            for (const item of items) {
              entries.push({
                id: `${kind}:${item.key}`,
                kind,
                path: item.key,
                bytes: item.logicalBytes,
              });
            }
          } else if (kind === "cache-storage") {
            const list = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageCachesList,
              [request.origin],
            );
            for (const c of list) {
              const page = await runInVerifiedTab(
                request.tabId,
                request.origin,
                pageCacheEntries,
                [request.origin, c.name, 0, 100],
              );
              for (const ce of page.entries) {
                entries.push({
                  id: `cache:${c.name}:${ce.url}`,
                  kind: "cache-storage",
                  path: `${c.name}/${ce.url}`,
                  bytes: ce.contentLength,
                  mimeType: ce.contentType,
                  metadata: { opaque: ce.opaque, status: ce.status },
                });
              }
            }
          } else if (kind === "indexeddb") {
            const dbs = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageIdbListDatabases,
              [request.origin],
            );
            for (const db of dbs) {
              for (const s of db.objectStores) {
                entries.push({
                  id: `idb:${db.name}:${s.name}`,
                  kind: "indexeddb",
                  path: `${db.name}/${s.name}`,
                  bytes: null,
                  metadata: {
                    version: db.version,
                    recordCount: s.recordCount,
                  },
                });
              }
            }
          }
        }

        const manifest = createSnapshotManifest({
          mode: "metadata",
          origin: request.origin,
          partition: "first-party",
          includedKinds: request.kinds,
          entries,
          extensionVersion: EXTENSION_VERSION,
        });
        await store.putSnapshot(manifest);
        return ok(manifest);
      }

      case "EXPORT_FULL_SNAPSHOT_DATA": {
        const entries: SnapshotManifestEntry[] = [];
        const filesBase64: Record<string, string> = {};
        const selectedSet = request.selectedPaths
          ? new Set(request.selectedPaths)
          : null;
        let totalExportBytes = 0;
        const maxBudget = 32 * 1024 * 1024; // 32 MiB safe transport budget

        for (const kind of request.kinds) {
          if (kind === "opfs") {
            const files = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageOpfsListAllFiles,
              [request.origin, 500],
            );
            for (const f of files) {
              if (selectedSet && !selectedSet.has(f.path)) continue;
              const safeRel = sanitizeRelativePath(f.path);
              if (!safeRel || f.bytes === null) continue;
              if (totalExportBytes + f.bytes > maxBudget) continue;

              // Chunked read so large files never hit single-message limits
              const chunks: Uint8Array[] = [];
              let offset = 0;
              let done = false;
              while (!done) {
                const chunk = await runInVerifiedTab(
                  request.tabId,
                  request.origin,
                  pageOpfsReadChunk,
                  [request.origin, f.path, offset, 256 * 1024],
                );
                const bytes = base64ToBytes(chunk.base64);
                chunks.push(bytes);
                offset += bytes.byteLength;
                done = chunk.done || bytes.byteLength === 0;
              }
              const full = new Uint8Array(offset);
              let pos = 0;
              for (const c of chunks) {
                full.set(c, pos);
                pos += c.byteLength;
              }
              const hash = await sha256Hex(full);
              const archivePath = `opfs/${safeRel}`;
              filesBase64[archivePath] = bytesToBase64(full);
              totalExportBytes += full.byteLength;
              entries.push({
                id: `opfs:${f.path}`,
                kind: "opfs",
                path: f.path,
                bytes: full.byteLength,
                sha256: hash,
                lastModified: f.lastModified,
                mimeType: f.mimeType,
                archivePath,
              });
            }
          } else if (kind === "local-storage" || kind === "session-storage") {
            const area = kind === "local-storage" ? "local" : "session";
            const items = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageWebStorageList,
              [request.origin, area],
            );
            for (let i = 0; i < items.length; i += 1) {
              const item = items[i]!;
              const payloadBytes = new TextEncoder().encode(
                JSON.stringify({ key: item.key, value: item.value }),
              );
              const hash = await sha256Hex(payloadBytes);
              const archivePath = `${kind}/entry-${i}.json`;
              filesBase64[archivePath] = bytesToBase64(payloadBytes);
              totalExportBytes += payloadBytes.byteLength;
              entries.push({
                id: `${kind}:${item.key}`,
                kind,
                path: item.key,
                bytes: item.logicalBytes,
                sha256: hash,
                archivePath,
              });
            }
          } else if (kind === "indexeddb") {
            const dbs = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageIdbListDatabases,
              [request.origin],
            );
            let idx = 0;
            for (const db of dbs) {
              for (const s of db.objectStores) {
                const page = await runInVerifiedTab(
                  request.tabId,
                  request.origin,
                  pageIdbReadRecords,
                  [request.origin, db.name, s.name, 0, 100, ""],
                );
                const payloadBytes = new TextEncoder().encode(
                  JSON.stringify({
                    dbName: db.name,
                    version: db.version,
                    storeName: s.name,
                    records: page.records.map((r) => ({
                      encodedKey: r.encodedKey,
                      encodedValue: r.encodedValue,
                    })),
                  }),
                );
                const hash = await sha256Hex(payloadBytes);
                const archivePath = `indexeddb/store-${idx}.json`;
                idx += 1;
                filesBase64[archivePath] = bytesToBase64(payloadBytes);
                totalExportBytes += payloadBytes.byteLength;
                entries.push({
                  id: `idb:${db.name}:${s.name}`,
                  kind: "indexeddb",
                  path: `${db.name}/${s.name}`,
                  bytes: payloadBytes.byteLength,
                  sha256: hash,
                  archivePath,
                  metadata: {
                    dbName: db.name,
                    version: db.version,
                    storeName: s.name,
                    recordCount: page.records.length,
                  },
                });
              }
            }
          }
        }

        const manifest = createSnapshotManifest({
          mode: "full",
          origin: request.origin,
          partition: "first-party",
          includedKinds: request.kinds,
          entries,
          extensionVersion: EXTENSION_VERSION,
        });
        await store.putSnapshot(manifest);
        return ok<FullSnapshotExportBundle>({ manifest, filesBase64 });
      }

      case "PLAN_RESTORE": {
        const settings = await loadSettings();
        const existingPaths = new Set<string>();

        // Enumerate existing paths for accurate conflict detection
        try {
          const opfsFiles = await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsListAllFiles,
            [request.origin, 1000],
          );
          for (const f of opfsFiles) existingPaths.add(`opfs:${f.path}`);
        } catch {
          // ignore if OPFS unavailable
        }
        for (const area of ["local", "session"] as const) {
          try {
            const items = await runInVerifiedTab(
              request.tabId,
              request.origin,
              pageWebStorageList,
              [request.origin, area],
            );
            const k: CleanableStorageKind =
              area === "local" ? "local-storage" : "session-storage";
            for (const item of items) existingPaths.add(`${k}:${item.key}`);
          } catch {
            // ignore
          }
        }

        const plan = buildRestorePlan({
          manifest: request.manifest,
          targetOrigin: request.origin,
          partition: "first-party",
          existingPaths,
          conflictPolicy: request.conflictPolicy,
          protectedOrigins: settings.protectedOrigins,
        });
        return ok(plan);
      }

      case "EXECUTE_RESTORE": {
        const startedAt = Date.now();
        if (!request.confirmed || !request.plan.valid) {
          return ok<RestoreResult>({
            planId: request.plan.id,
            snapshotId: request.plan.snapshotId,
            origin: request.origin,
            startedAt,
            finishedAt: Date.now(),
            status: "blocked",
            restoredCount: 0,
            skippedCount: 0,
            failedCount: 0,
            errors: [
              {
                code: "UNSUPPORTED_SCOPE",
                message:
                  request.plan.validationErrors.join("; ") ||
                  "Restore confirmation required.",
                recoverable: false,
              },
            ],
          });
        }

        let restoredCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        const errors: StorageError[] = [];

        for (const item of request.plan.items) {
          if (item.action === "skip") {
            skippedCount += 1;
            continue;
          }
          const archivePath = item.entry.archivePath;
          const b64 = archivePath ? request.payloads[archivePath] : undefined;
          if (!b64) {
            failedCount += 1;
            errors.push({
              code: "NOT_FOUND",
              message: `Missing payload for ${item.targetPath}.`,
              recoverable: false,
            });
            continue;
          }

          try {
            if (item.entry.kind === "opfs") {
              await runInVerifiedTab(
                request.tabId,
                request.origin,
                pageOpfsWriteFile,
                [request.origin, item.targetPath, b64, false],
              );
              restoredCount += 1;
            } else if (
              item.entry.kind === "local-storage" ||
              item.entry.kind === "session-storage"
            ) {
              const area =
                item.entry.kind === "local-storage" ? "local" : "session";
              const decoded = JSON.parse(
                new TextDecoder("utf-8").decode(base64ToBytes(b64)),
              ) as { key: string; value: string };
              await runInVerifiedTab(
                request.tabId,
                request.origin,
                pageWebStorageMutate,
                [request.origin, area, "set", item.targetPath, decoded.value],
              );
              restoredCount += 1;
            } else if (item.entry.kind === "cache-storage") {
              const slash = item.targetPath.indexOf("/");
              if (slash > 0) {
                const cacheName = item.targetPath.slice(0, slash);
                const url = item.targetPath.slice(slash + 1);
                await runInVerifiedTab(
                  request.tabId,
                  request.origin,
                  pageCachePutEntry,
                  [
                    request.origin,
                    cacheName,
                    url,
                    item.entry.mimeType ?? "application/octet-stream",
                    b64,
                  ],
                );
                restoredCount += 1;
              } else {
                skippedCount += 1;
              }
            } else if (item.entry.kind === "indexeddb") {
              const decoded = JSON.parse(
                new TextDecoder("utf-8").decode(base64ToBytes(b64)),
              ) as {
                dbName: string;
                storeName: string;
                records: { encodedKey: unknown; encodedValue: unknown }[];
              };
              for (const rec of decoded.records) {
                await runInVerifiedTab(
                  request.tabId,
                  request.origin,
                  pageIdbMutate,
                  [
                    request.origin,
                    "put",
                    decoded.dbName,
                    decoded.storeName,
                    rec.encodedKey,
                    rec.encodedValue,
                  ],
                );
              }
              restoredCount += 1;
            }
          } catch (err) {
            failedCount += 1;
            errors.push(toStorageError(err, request.origin));
          }
        }

        return ok<RestoreResult>({
          planId: request.plan.id,
          snapshotId: request.plan.snapshotId,
          origin: request.origin,
          startedAt,
          finishedAt: Date.now(),
          status:
            failedCount === 0
              ? "completed"
              : restoredCount > 0
                ? "partial"
                : "failed",
          restoredCount,
          skippedCount,
          failedCount,
          errors,
        });
      }

      case "LIST_RULES":
        return ok(await store.getRules());

      case "SAVE_RULE":
        await store.putRule(request.rule);
        await syncRulesAlarm();
        return ok(request.rule);

      case "DELETE_RULE":
        await store.deleteRule(request.ruleId);
        await syncRulesAlarm();
        return ok({ deleted: true });

      case "RUN_RULES_NOW":
        return ok(await evaluateAllRules());

      case "GET_RULE_LOGS":
        return ok(await store.getRuleLogs());

      case "FIND_DUPLICATES": {
        const reqId = request.requestId ?? `dup-${Date.now()}`;
        const ctrl = new AbortController();
        activeOpAborts.set(reqId, ctrl);
        try {
          const files = await runInVerifiedTab(
            request.tabId,
            request.origin,
            pageOpfsListAllFiles,
            [request.origin, 1000],
          );
          const candidates = files
            .filter((f) => f.kind === "file" && f.bytes !== null && f.bytes > 0)
            .map((f) => ({
              path: f.path,
              name: f.name,
              kind: "opfs" as const,
              bytes: f.bytes!,
            }));

          const result = await detectDuplicateContent(
            candidates,
            async (candidate, signal) => {
              if (signal?.aborted) return null;
              const hashed = await runInVerifiedTab(
                request.tabId,
                request.origin,
                pageOpfsHashFile,
                [request.origin, candidate.path, 32 * 1024 * 1024],
              );
              return hashed.sha256;
            },
            { signal: ctrl.signal, maxConcurrency: 2 },
          );
          return ok(result.groups);
        } finally {
          activeOpAborts.delete(reqId);
        }
      }

      case "OPEN_DASHBOARD": {
        const hash = request.hash ? `#${request.hash.replace(/^#/, "")}` : "";
        const url = chrome.runtime.getURL(`dashboard.html${hash}`);
        await chrome.tabs.create({ url });
        return ok({ opened: true });
      }

      case "OPEN_SIDE_PANEL": {
        if (typeof chrome.sidePanel?.open === "function") {
          let targetTabId = request.tabId;
          if (targetTabId === undefined) {
            const [active] = await chrome.tabs.query({
              active: true,
              lastFocusedWindow: true,
            });
            targetTabId = active?.id;
          }
          if (targetTabId !== undefined) {
            await chrome.sidePanel.open({ tabId: targetTabId });
            return ok({ opened: true });
          }
        }
        return ok({ opened: false });
      }
    }
  }

  chrome.runtime.onMessage.addListener(
    (
      message: FrilDiskRequest,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: FrilDiskResponse) => void,
    ) => {
      const check = validateRuntimeSender(sender, chrome.runtime.id);
      if (!check.ok) {
        sendResponse(fail(check.error));
        return false;
      }
      if (
        !message ||
        typeof message !== "object" ||
        typeof message.type !== "string"
      ) {
        sendResponse(
          fail({
            code: "INVALID_SENDER",
            message: "Malformed runtime request.",
            recoverable: false,
          }),
        );
        return false;
      }

      handleMessage(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse(fail(toStorageError(err))));

      return true;
    },
  );
});
