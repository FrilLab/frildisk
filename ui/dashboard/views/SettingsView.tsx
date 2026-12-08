import { Shield, Trash2 } from "lucide-react";
import { useState } from "react";
import { listCapabilities } from "../../../core/capabilities/matrix";
import { getMessages } from "../../../core/i18n";
import { canonicalOrigin } from "../../../core/storage/origin";
import type {
  ByteUnitSystem,
  FrilDiskSettings,
  LocaleCode,
  ThemePreference,
} from "../../../core/storage/types";
import { sendRequest } from "../../../core/transport/protocol";
import {
  Badge,
  Button,
  Card,
  ErrorAlert,
  Input,
  Select,
  Switch,
} from "../../components/primitives";

export function SettingsView({
  settings,
  capabilities,
  onUpdate,
  onPermissionsChanged,
}: {
  settings: FrilDiskSettings;
  capabilities: {
    hasHostPermission: boolean;
    hasAlarms: boolean;
    hasNotifications: boolean;
    hasDownloads: boolean;
  };
  onUpdate: (patch: Partial<FrilDiskSettings>) => Promise<void>;
  onPermissionsChanged: () => void;
}) {
  const t = getMessages(settings.locale);
  const [newProtected, setNewProtected] = useState("");
  const [error, setError] = useState<string | null>(null);
  const capMatrix = listCapabilities();

  async function toggleHostPermission() {
    setError(null);
    try {
      if (capabilities.hasHostPermission) {
        await chrome.permissions.remove({
          origins: ["http://*/*", "https://*/*"],
        });
        await onUpdate({ passiveScanEnabled: false });
      } else {
        await chrome.permissions.request({
          origins: ["http://*/*", "https://*/*"],
        });
      }
      onPermissionsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAddProtected() {
    const origin = canonicalOrigin(newProtected);
    if (!origin) {
      setError("Enter a valid HTTP(S) origin such as https://example.com");
      return;
    }
    setError(null);
    await sendRequest({
      type: "SET_ORIGIN_PROTECTED",
      origin,
      protected: true,
    });
    setNewProtected("");
    onPermissionsChanged();
  }

  return (
    <div className="space-y-4">
      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      <Card className="space-y-3">
        <h2 className="text-sm font-semibold">{t.settingsTitle}</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor="fd-theme-select" className="text-xs font-medium">
              {t.settingsTheme}
            </label>
            <Select
              id="fd-theme-select"
              aria-label={t.settingsTheme}
              className="w-full"
              value={settings.theme}
              onChange={(e) =>
                void onUpdate({ theme: e.target.value as ThemePreference })
              }
            >
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="fd-locale-select" className="text-xs font-medium">
              {t.settingsLanguage}
            </label>
            <Select
              id="fd-locale-select"
              aria-label={t.settingsLanguage}
              className="w-full"
              value={settings.locale}
              onChange={(e) =>
                void onUpdate({ locale: e.target.value as LocaleCode })
              }
            >
              <option value="en">English</option>
              <option value="ko">한국어 (Korean)</option>
              <option value="ja">日本語 (Japanese)</option>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="fd-units-select" className="text-xs font-medium">
              {t.settingsUnits}
            </label>
            <Select
              id="fd-units-select"
              aria-label={t.settingsUnits}
              className="w-full"
              value={settings.unitSystem}
              onChange={(e) =>
                void onUpdate({ unitSystem: e.target.value as ByteUnitSystem })
              }
            >
              <option value="binary">Binary (KiB / MiB / GiB, 1024)</option>
              <option value="decimal">Decimal (KB / MB / GB, 1000)</option>
            </Select>
          </div>
        </div>

        <div className="space-y-2.5 border-t pt-3">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-xs font-medium">{t.settingsPassiveScan}</div>
              <div className="text-[11px] fd-text-muted">
                {t.settingsPassiveScanDesc}
              </div>
            </div>
            <Switch
              checked={settings.passiveScanEnabled}
              disabled={!capabilities.hasHostPermission}
              ariaLabel={t.settingsPassiveScan}
              onCheckedChange={(v) => void onUpdate({ passiveScanEnabled: v })}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-xs font-medium">
                {t.settingsMaskSensitive}
              </div>
              <div className="text-[11px] fd-text-muted">
                Automatically masks tokens, passwords, and authorization headers
                in Inspector views.
              </div>
            </div>
            <Switch
              checked={settings.maskSensitiveValuesByDefault}
              ariaLabel={t.settingsMaskSensitive}
              onCheckedChange={(v) =>
                void onUpdate({ maskSensitiveValuesByDefault: v })
              }
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="text-xs font-medium">
                {t.settingsHistoryRetention}
              </div>
              <div className="text-[11px] fd-text-muted">
                Local IndexedDB measurement history is strictly bounded and
                never leaves your browser.
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={1}
                max={365}
                className="w-20"
                value={settings.historyRetentionDays}
                onChange={(e) =>
                  void onUpdate({
                    historyRetentionDays: Number(e.target.value),
                  })
                }
              />
              <Button
                size="xs"
                variant="outline"
                onClick={async () => {
                  if (!window.confirm("Clear all locally persisted history?"))
                    return;
                  await sendRequest({ type: "CLEAR_HISTORY" });
                  onPermissionsChanged();
                }}
              >
                <Trash2 className="h-3 w-3" />
                {t.settingsClearHistory}
              </Button>
            </div>
          </div>
        </div>
      </Card>

      {/* Permissions Management */}
      <Card className="space-y-2.5">
        <h3 className="text-xs font-semibold">{t.settingsPermissions}</h3>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border p-2.5 text-xs">
          <div>
            <div className="font-medium">
              Optional Site Access (<code>http://*/*</code>,{" "}
              <code>https://*/*</code>)
            </div>
            <div className="text-[11px] fd-text-muted">
              Required only for scanning multiple open tabs or opt-in passive
              scanning. Manual current-tab scans work via <code>activeTab</code>
              .
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge
              variant={capabilities.hasHostPermission ? "green" : "neutral"}
            >
              {capabilities.hasHostPermission ? "Granted" : "Not Granted"}
            </Badge>
            <Button
              size="xs"
              variant={capabilities.hasHostPermission ? "outline" : "primary"}
              onClick={() => void toggleHostPermission()}
            >
              {capabilities.hasHostPermission
                ? t.labelRevokeHostPermission
                : t.labelGrantHostPermission}
            </Button>
          </div>
        </div>
      </Card>

      {/* Protected Origins */}
      <Card className="space-y-2.5">
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-[#EAB308]" />
          <h3 className="text-xs font-semibold">
            {t.settingsProtectedOrigins}
          </h3>
        </div>
        <p className="text-[11px] fd-text-muted">
          Protected origins are enforced in FrilDisk&apos;s core execution layer
          — cleanup plans, inspector deletions, restore writes, and storage
          rules are blocked.
        </p>
        <div className="flex gap-2">
          <Input
            placeholder="https://example.com"
            className="flex-1"
            value={newProtected}
            onChange={(e) => setNewProtected(e.target.value)}
          />
          <Button
            size="sm"
            variant="primary"
            onClick={() => void handleAddProtected()}
          >
            Protect Origin
          </Button>
        </div>
        {settings.protectedOrigins.length > 0 && (
          <div className="divide-y rounded border">
            {settings.protectedOrigins.map((origin) => (
              <div
                key={origin}
                className="flex items-center justify-between px-2.5 py-1.5 text-xs"
              >
                <span className="font-mono">{origin}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={async () => {
                    await sendRequest({
                      type: "SET_ORIGIN_PROTECTED",
                      origin,
                      protected: false,
                    });
                    onPermissionsChanged();
                  }}
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Capability Matrix */}
      <Card className="space-y-2">
        <h3 className="text-xs font-semibold">
          Browser Storage Capability Matrix
        </h3>
        <div className="overflow-x-auto rounded border">
          <table className="w-full text-left text-xs">
            <thead className="fd-surface-muted border-b text-[11px]">
              <tr>
                <th className="px-2.5 py-1.5">Storage Category</th>
                <th className="px-2.5 py-1.5">Measure</th>
                <th className="px-2.5 py-1.5">Inspect</th>
                <th className="px-2.5 py-1.5">Scoped Delete</th>
                <th className="px-2.5 py-1.5">Limitations</th>
              </tr>
            </thead>
            <tbody className="divide-y text-[11px]">
              {capMatrix.map((c) => (
                <tr key={c.kind}>
                  <td className="px-2.5 py-1.5 font-medium">{c.label}</td>
                  <td className="px-2.5 py-1.5">
                    <Badge variant={c.canMeasure ? "green" : "neutral"}>
                      {c.canMeasure ? c.measurementSemantics : "Unsupported"}
                    </Badge>
                  </td>
                  <td className="px-2.5 py-1.5">
                    {c.canInspect ? "Yes" : "No"}
                  </td>
                  <td className="px-2.5 py-1.5">
                    {c.canDeleteScoped ? "Yes" : "Blocked / Unsupported"}
                  </td>
                  <td className="px-2.5 py-1.5 fd-text-muted">
                    {c.limitations}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
