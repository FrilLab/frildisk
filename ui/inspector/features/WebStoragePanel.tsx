import { Copy, Download, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatBytes } from "../../../core/i18n";
import type {
  ByteUnitSystem,
  LocaleCode,
  WebStorageItem,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import { Badge, Button, Input } from "../../components/primitives";

function downloadJson(filename: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export function WebStoragePanel({
  target,
  locale,
  unitSystem,
  revealSensitive,
  onError,
}: {
  target: OpenTabTarget;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  revealSensitive: boolean;
  onError: (msg: string | null) => void;
}) {
  const [area, setArea] = useState<"local" | "session">("local");
  const [items, setItems] = useState<WebStorageItem[]>([]);
  const [search, setSearch] = useState("");
  const [edit, setEdit] = useState<{ key: string; value: string } | null>(null);

  const loadItems = useCallback(async () => {
    onError(null);
    const res = await sendRequest({
      type: "INSPECT_WEB_STORAGE_LIST",
      tabId: target.tabId,
      origin: target.origin,
      area,
      revealSensitive,
    });
    if (!res.ok) onError(res.error.message);
    else setItems(res.data);
  }, [target.tabId, target.origin, area, revealSensitive, onError]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (i) =>
        i.key.toLowerCase().includes(q) ||
        (i.value !== undefined && i.value.toLowerCase().includes(q)),
    );
  }, [items, search]);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant={area === "local" ? "primary" : "outline"}
            onClick={() => setArea("local")}
          >
            Local Storage (Origin)
          </Button>
          <Button
            size="xs"
            variant={area === "session" ? "primary" : "outline"}
            onClick={() => setArea("session")}
          >
            Session Storage (Tab #{target.tabId})
          </Button>
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            placeholder="Search keys..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Button
            size="xs"
            variant="outline"
            onClick={() => setEdit({ key: "", value: "" })}
          >
            <Plus className="h-3 w-3" />
            Add / Edit
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              downloadJson(
                `${area}-storage.json`,
                items.map((i) => ({
                  key: i.key,
                  value:
                    revealSensitive && i.value !== undefined
                      ? i.value
                      : i.redactedValue,
                })),
              )
            }
          >
            <Download className="h-3 w-3" />
            Export
          </Button>
        </div>
      </div>

      {edit && (
        <div className="fd-surface-muted rounded-md border p-3 space-y-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input
              placeholder="Key"
              value={edit.key}
              onChange={(e) => setEdit({ ...edit, key: e.target.value })}
            />
            <Input
              placeholder="Value"
              className="sm:col-span-2"
              value={edit.value}
              onChange={(e) => setEdit({ ...edit, value: e.target.value })}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button size="xs" variant="outline" onClick={() => setEdit(null)}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="primary"
              disabled={!edit.key}
              onClick={async () => {
                const r = await sendRequest({
                  type: "INSPECT_WEB_STORAGE_SET",
                  tabId: target.tabId,
                  origin: target.origin,
                  area,
                  key: edit.key,
                  value: edit.value,
                  confirmed: true,
                });
                if (!r.ok) onError(r.error.message);
                else {
                  setEdit(null);
                  void loadItems();
                }
              }}
            >
              Save Key
            </Button>
          </div>
        </div>
      )}

      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-left text-xs">
          <thead className="fd-surface-muted border-b text-[11px]">
            <tr>
              <th className="px-2.5 py-1.5">Key</th>
              <th className="px-2.5 py-1.5">Value</th>
              <th className="px-2.5 py-1.5">Logical Size</th>
              <th className="px-2.5 py-1.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y font-mono text-[11px]">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-3 py-5 text-center fd-text-muted">
                  No entries in {area}Storage.
                </td>
              </tr>
            ) : (
              filtered.map((item) => {
                const shown =
                  item.isSensitive && !revealSensitive
                    ? item.redactedValue
                    : (item.value ?? item.redactedValue);
                return (
                  <tr key={item.key}>
                    <td className="px-2.5 py-1.5 font-semibold">
                      {item.key}
                      {item.isSensitive && (
                        <Badge variant="yellow" className="ml-1.5">
                          Masked
                        </Badge>
                      )}
                    </td>
                    <td className="max-w-[320px] truncate px-2.5 py-1.5">
                      {shown}
                    </td>
                    <td className="px-2.5 py-1.5">
                      {formatBytes(item.logicalBytes, unitSystem, locale)}
                    </td>
                    <td className="px-2.5 py-1.5 text-right">
                      <div className="inline-flex gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          title="Copy value"
                          onClick={() =>
                            void navigator.clipboard.writeText(shown)
                          }
                        >
                          <Copy className="h-3 w-3" />
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={item.isSensitive && !revealSensitive}
                          onClick={() =>
                            setEdit({ key: item.key, value: item.value ?? "" })
                          }
                        >
                          Edit
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={async () => {
                            if (!window.confirm(`Delete key "${item.key}"?`))
                              return;
                            const r = await sendRequest({
                              type: "INSPECT_WEB_STORAGE_DELETE",
                              tabId: target.tabId,
                              origin: target.origin,
                              area,
                              key: item.key,
                              confirmed: true,
                            });
                            if (!r.ok) onError(r.error.message);
                            else void loadItems();
                          }}
                        >
                          <Trash2 className="h-3 w-3 text-red-600" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
