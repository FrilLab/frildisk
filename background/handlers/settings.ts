import { loadSettings, saveSettings } from "../../core/persistence/settings";
import {
  canonicalOrigin,
  originsEqual,
  parseOriginIdentity,
} from "../../core/storage/origin";
import type {
  FrilDiskRequest,
  FrilDiskResponse,
} from "../../core/transport/protocol";
import { type BackgroundContext, fail, ok } from "../types";

export async function handleSettingsMessage(
  ctx: BackgroundContext,
  request: FrilDiskRequest,
): Promise<FrilDiskResponse | null> {
  switch (request.type) {
    case "GET_SETTINGS":
      return ok(await loadSettings());

    case "UPDATE_SETTINGS": {
      const next = await saveSettings(request.patch);
      const allOrigins = await ctx.store.getAllOrigins();
      for (const rec of allOrigins) {
        const isProt = next.protectedOrigins.some((p) =>
          originsEqual(p, rec.origin),
        );
        if (rec.protected !== isProt) {
          await ctx.store.putOrigin({ ...rec, protected: isProt });
        }
      }
      for (const p of next.protectedOrigins) {
        ctx.operations.invalidatePlansForOrigin(
          p,
          "Origin became protected after plan creation.",
        );
      }
      return ok(next);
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
        : settings.protectedOrigins.filter((p) => !originsEqual(p, canonical));
      await saveSettings({ protectedOrigins: nextProtected });

      const existing = await ctx.store.getOrigin(canonical);
      const parsed = parseOriginIdentity(canonical);
      if (!parsed) {
        return fail({
          code: "INVALID_ORIGIN",
          message: "Invalid origin.",
          recoverable: false,
        });
      }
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
      await ctx.store.putOrigin(updated);

      if (request.protected) {
        ctx.operations.invalidatePlansForOrigin(
          canonical,
          "Origin was marked protected after plan creation.",
        );
      }
      return ok(updated);
    }

    case "GET_HISTORY":
      return ok(await ctx.store.getHistory(request.origin));

    case "GET_CLEANUP_LOGS":
      return ok(await ctx.store.getCleanupLogs());

    case "GET_ACTIVITY_SAMPLES":
      return ok(await ctx.store.getActivity(request.origin));

    case "CLEAR_HISTORY":
      await ctx.store.clearHistory(request.origin);
      return ok({ cleared: true });

    default:
      return null;
  }
}
