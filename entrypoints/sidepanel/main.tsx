import { ExternalLink, HardDrive } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_SETTINGS } from "../../core/persistence/settings";
import type { FrilDiskSettings } from "../../core/storage/types";
import { sendRequest } from "../../core/transport/protocol";
import { Button, FrilDiskWordmark } from "../../ui/components/primitives";
import { useTheme } from "../../ui/hooks/useTheme";
import { StorageInspectorApp } from "../../ui/inspector/StorageInspectorApp";
import "../../ui/theme.css";

function SidePanelApp() {
  const [settings, setSettings] = useState<FrilDiskSettings>(DEFAULT_SETTINGS);
  useTheme(settings.theme);

  useEffect(() => {
    void sendRequest({ type: "GET_SETTINGS" }).then((r) => {
      if (r.ok) setSettings(r.data);
    });
  }, []);

  return (
    <div className="min-h-screen p-3 space-y-3">
      <header className="flex items-center justify-between border-b pb-2">
        <div className="flex items-center gap-2">
          <HardDrive className="h-4 w-4 shrink-0 text-[#1186CE]" />
          <span className="inline-flex items-center gap-1.5 text-sm font-bold">
            <FrilDiskWordmark className="h-[18px]" /> Inspector
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() => void sendRequest({ type: "OPEN_DASHBOARD" })}
        >
          <ExternalLink className="h-3 w-3" />
          Dashboard
        </Button>
      </header>
      <StorageInspectorApp
        locale={settings.locale}
        unitSystem={settings.unitSystem}
        maskSensitiveByDefault={settings.maskSensitiveValuesByDefault}
        compact
      />
    </div>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<SidePanelApp />);
