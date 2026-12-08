import { evaluateAllRules, syncRulesAlarm } from "../background/handlers/rules";
import { routeRuntimeMessage } from "../background/router";
import { ExecutionContextService } from "../background/services/execution-context";
import { StorageMutationCoordinator } from "../background/services/mutation-coordinator";
import { OperationRegistry } from "../background/services/operation-registry";
import { PermissionService } from "../background/services/permission-service";
import type { BackgroundContext } from "../background/types";
import { RULES_ALARM_NAME } from "../core/automation/rules";
import { ScanCoordinator } from "../core/discovery/scanner";
import { getStore } from "../core/persistence/db";
import { loadSettings } from "../core/persistence/settings";
import { canonicalOrigin, isInspectableUrl } from "../core/storage/origin";
import type { FrilDiskResponse } from "../core/transport/protocol";

export default defineBackground(() => {
  const store = getStore();
  const scanner = new ScanCoordinator(store);
  const execution = new ExecutionContextService();
  const mutations = new StorageMutationCoordinator();
  const operations = new OperationRegistry();
  const permissions = new PermissionService();

  const ctx: BackgroundContext = {
    store,
    scanner,
    execution,
    mutations,
    operations,
    permissions,
    syncRulesAlarm: () => syncRulesAlarm(ctx),
    evaluateAllRules: (force) => evaluateAllRules(ctx, force),
  };

  // Synchronous MV3 event listener registration at Service Worker startup
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url || changeInfo.status === "loading") {
      operations.invalidatePlansForTab(
        tabId,
        "Tab navigated or reloaded after plan creation.",
      );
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

    // Opt-in passive scanning: strictly non-incognito + granted host permission + enabled setting
    if (changeInfo.status === "complete" && tab.url && !tab.incognito) {
      const tabUrl = tab.url;
      void (async () => {
        const settings = await loadSettings();
        if (!settings.passiveScanEnabled) return;
        const origin = canonicalOrigin(tabUrl);
        if (!origin || !isInspectableUrl(tabUrl)) return;
        const hasPerm = await permissions.hasOriginPermission(origin);
        if (!hasPerm) return;
        await scanner
          .scanTab(
            { id: tabId, url: tabUrl, incognito: false },
            { isPassive: true },
          )
          .catch(() => null);
      })();
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    operations.invalidatePlansForTab(tabId, "Target tab was closed.");
  });

  chrome.permissions.onRemoved.addListener(() => {
    operations.invalidateAllPlans("Extension permissions changed.");
  });

  if (chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === RULES_ALARM_NAME) {
        void ctx.evaluateAllRules(false);
      }
    });
  }

  chrome.runtime.onMessage.addListener(
    (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: FrilDiskResponse) => void,
    ) => {
      void routeRuntimeMessage(ctx, message, sender).then((res) =>
        sendResponse(res),
      );
      return true;
    },
  );

  // Re-sync alarms cleanly on Service Worker startup/restart
  void ctx.syncRulesAlarm();
});
