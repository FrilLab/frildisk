import {
  isInspectableUrl,
  parseOriginIdentity,
} from "../../core/storage/origin";
import type { OpenTabTarget } from "../../core/transport/protocol";

export class PermissionService {
  async hasOriginPermission(origin: string): Promise<boolean> {
    try {
      return await chrome.permissions.contains({ origins: [`${origin}/*`] });
    } catch {
      return false;
    }
  }

  async hasOptionalPermission(
    permission: "alarms" | "notifications" | "downloads",
  ): Promise<boolean> {
    try {
      return await chrome.permissions.contains({ permissions: [permission] });
    } catch {
      return false;
    }
  }

  async listOpenTargets(): Promise<OpenTabTarget[]> {
    const tabs = await chrome.tabs.query({});
    const out: OpenTabTarget[] = [];
    for (const tab of tabs) {
      if (tab.id === undefined || !tab.url || !isInspectableUrl(tab.url)) {
        continue;
      }
      const parsed = parseOriginIdentity(tab.url);
      if (!parsed) continue;
      const hasPerm = await this.hasOriginPermission(parsed.origin);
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
}
