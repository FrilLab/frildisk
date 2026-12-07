import { canonicalOrigin } from "../storage/origin";
import type { FrilDiskSettings } from "../storage/types";

const SETTINGS_KEY = "frildisk_settings_v2";

export const DEFAULT_SETTINGS: FrilDiskSettings = {
  theme: "system",
  locale: "en",
  unitSystem: "binary",
  passiveScanEnabled: false, // Opt-in only
  passiveScanCooldownSeconds: 120,
  staleAfterMinutes: 30,
  maxConcurrentScans: 3,
  historyRetentionDays: 30,
  maxHistoryEntriesPerOrigin: 200,
  protectedOrigins: [],
  maskSensitiveValuesByDefault: true,
};

let memoryFallback: FrilDiskSettings = { ...DEFAULT_SETTINGS };

export function sanitizeSettingsPatch(
  current: FrilDiskSettings,
  patch: Partial<FrilDiskSettings>,
): FrilDiskSettings {
  const next: FrilDiskSettings = {
    theme:
      patch.theme === "light" ||
      patch.theme === "dark" ||
      patch.theme === "system"
        ? patch.theme
        : current.theme,
    locale:
      patch.locale === "en" || patch.locale === "ko" || patch.locale === "ja"
        ? patch.locale
        : current.locale,
    unitSystem:
      patch.unitSystem === "binary" || patch.unitSystem === "decimal"
        ? patch.unitSystem
        : current.unitSystem,
    passiveScanEnabled:
      typeof patch.passiveScanEnabled === "boolean"
        ? patch.passiveScanEnabled
        : current.passiveScanEnabled,
    passiveScanCooldownSeconds:
      typeof patch.passiveScanCooldownSeconds === "number" &&
      Number.isFinite(patch.passiveScanCooldownSeconds)
        ? Math.min(
            3600,
            Math.max(15, Math.round(patch.passiveScanCooldownSeconds)),
          )
        : current.passiveScanCooldownSeconds,
    staleAfterMinutes:
      typeof patch.staleAfterMinutes === "number" &&
      Number.isFinite(patch.staleAfterMinutes)
        ? Math.min(1440, Math.max(1, Math.round(patch.staleAfterMinutes)))
        : current.staleAfterMinutes,
    maxConcurrentScans:
      typeof patch.maxConcurrentScans === "number" &&
      Number.isFinite(patch.maxConcurrentScans)
        ? Math.min(6, Math.max(1, Math.round(patch.maxConcurrentScans)))
        : current.maxConcurrentScans,
    historyRetentionDays:
      typeof patch.historyRetentionDays === "number" &&
      Number.isFinite(patch.historyRetentionDays)
        ? Math.min(365, Math.max(1, Math.round(patch.historyRetentionDays)))
        : current.historyRetentionDays,
    maxHistoryEntriesPerOrigin:
      typeof patch.maxHistoryEntriesPerOrigin === "number" &&
      Number.isFinite(patch.maxHistoryEntriesPerOrigin)
        ? Math.min(
            1000,
            Math.max(10, Math.round(patch.maxHistoryEntriesPerOrigin)),
          )
        : current.maxHistoryEntriesPerOrigin,
    protectedOrigins: Array.isArray(patch.protectedOrigins)
      ? Array.from(
          new Set(
            patch.protectedOrigins
              .map((o) => canonicalOrigin(o))
              .filter((o): o is string => o !== null),
          ),
        )
      : current.protectedOrigins,
    maskSensitiveValuesByDefault:
      typeof patch.maskSensitiveValuesByDefault === "boolean"
        ? patch.maskSensitiveValuesByDefault
        : current.maskSensitiveValuesByDefault,
  };
  return next;
}

export async function loadSettings(): Promise<FrilDiskSettings> {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      const raw = stored[SETTINGS_KEY] as Partial<FrilDiskSettings> | undefined;
      if (raw && typeof raw === "object") {
        return sanitizeSettingsPatch(DEFAULT_SETTINGS, raw);
      }
      return { ...DEFAULT_SETTINGS };
    } catch {
      return { ...memoryFallback };
    }
  }
  return { ...memoryFallback };
}

export async function saveSettings(
  patch: Partial<FrilDiskSettings>,
): Promise<FrilDiskSettings> {
  const current = await loadSettings();
  const next = sanitizeSettingsPatch(current, patch);
  memoryFallback = next;
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    } catch {
      // keep memory fallback in restricted test context
    }
  }
  return next;
}
