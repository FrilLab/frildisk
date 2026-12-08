import { detectRuntimeCapabilities } from "../../core/capabilities/matrix";
import { loadSettings } from "../../core/persistence/settings";
import {
  isInspectableUrl,
  parseOriginIdentity,
} from "../../core/storage/origin";
import type {
  ActiveTabState,
  ExtensionOverviewState,
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { type BackgroundContext, EXTENSION_VERSION, fail, ok } from "../types";

export async function handleScanMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "PING":
      return ok({ pong: true, version: EXTENSION_VERSION });

    case "GET_STATE": {
      const [origins, settings, caps] = await Promise.all([
        ctx.store.getAllOrigins(),
        loadSettings(),
        detectRuntimeCapabilities(),
      ]);
      const state: ExtensionOverviewState = {
        origins,
        activeSession: ctx.scanner.getActiveSession(),
        settings,
        pendingPlans: ctx.operations.listPendingCleanupPlans(),
        capabilities: {
          hasHostPermission: caps.hasOptionalHostPermission,
          hasAlarms: caps.hasAlarms,
          hasNotifications: caps.hasNotifications,
          hasDownloads: caps.hasDownloads,
        },
      };
      return ok(state);
    }

    case "LIST_OPEN_TABS":
      return ok(await ctx.permissions.listOpenTargets());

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
        ctx.store.getOrigin(parsed.origin),
        ctx.permissions.hasOriginPermission(parsed.origin),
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
      const rec = await ctx.scanner.scanTab(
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
      const rec = await ctx.scanner.scanTab(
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
      return ok(await ctx.scanner.scanOpenTabs("open-tabs", request.requestId));

    case "ABORT_OPERATION": {
      const abortedScan = ctx.scanner.abortOperation(request.requestId);
      const abortedOp = ctx.operations.abort(request.requestId);
      return ok({ aborted: abortedScan || abortedOp });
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

    default:
      return null;
  }
}
