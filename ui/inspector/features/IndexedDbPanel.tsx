import { Download, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { formatBytes } from "../../../core/i18n";
import type {
  ByteUnitSystem,
  IndexedDbInfo,
  LocaleCode,
} from "../../../core/storage/types";
import {
  type IdBRecordsPage,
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

export function IndexedDbPanel({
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
  const [dbs, setDbs] = useState<IndexedDbInfo[]>([]);
  const [selectedDb, setSelectedDb] = useState("");
  const [selectedStore, setSelectedStore] = useState("");
  const [page, setPage] = useState<IdBRecordsPage | null>(null);
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<{ key: unknown; text: string } | null>(
    null,
  );

  const loadRecords = useCallback(
    async (
      dbName: string,
      storeName: string,
      nextOffset: number,
      q: string,
    ) => {
      const res = await sendRequest({
        type: "INSPECT_IDB_RECORDS",
        tabId: target.tabId,
        origin: target.origin,
        dbName,
        storeName,
        offset: nextOffset,
        limit: 25,
        query: q,
      });
      if (!res.ok) onError(res.error.message);
      else {
        setPage(res.data);
        setOffset(nextOffset);
      }
    },
    [target.tabId, target.origin, onError],
  );

  const loadDatabases = useCallback(async () => {
    onError(null);
    const res = await sendRequest({
      type: "INSPECT_IDB_DATABASES",
      tabId: target.tabId,
      origin: target.origin,
    });
    if (!res.ok) {
      onError(res.error.message);
      return;
    }
    setDbs(res.data);
    const firstDb = res.data[0];
    if (firstDb) {
      setSelectedDb(firstDb.name);
      const firstStore = firstDb.objectStores[0]?.name ?? "";
      setSelectedStore(firstStore);
      if (firstStore) {
        void loadRecords(firstDb.name, firstStore, 0, "");
      }
    } else {
      setSelectedDb("");
      setSelectedStore("");
      setPage(null);
    }
  }, [target.tabId, target.origin, loadRecords, onError]);

  useEffect(() => {
    void loadDatabases();
  }, [loadDatabases]);

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
      <div className="lg:col-span-4 space-y-2 rounded-md border p-2.5">
        <div className="text-[11px] font-semibold uppercase fd-text-muted">
          Databases ({dbs.length})
        </div>
        {dbs.length === 0 ? (
          <div className="py-4 text-xs fd-text-muted">
            No IndexedDB databases discovered (inspection never auto-creates
            databases).
          </div>
        ) : (
          dbs.map((db) => (
            <div key={db.name} className="space-y-1 rounded border p-2">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-semibold">
                  {db.name} <span className="fd-text-muted">v{db.version}</span>
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  title="Delete database"
                  onClick={async () => {
                    if (!window.confirm(`Delete IndexedDB "${db.name}"?`))
                      return;
                    const r = await sendRequest({
                      type: "INSPECT_IDB_DELETE_DB",
                      tabId: target.tabId,
                      origin: target.origin,
                      dbName: db.name,
                      confirmed: true,
                    });
                    if (!r.ok) onError(r.error.message);
                    else void loadDatabases();
                  }}
                >
                  <Trash2 className="h-3 w-3 text-red-600" />
                </Button>
              </div>
              <div className="space-y-1 pl-2">
                {db.objectStores.map((s) => (
                  <button
                    key={s.name}
                    type="button"
                    onClick={() => {
                      setSelectedDb(db.name);
                      setSelectedStore(s.name);
                      setSearch("");
                      void loadRecords(db.name, s.name, 0, "");
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between rounded px-2 py-1 text-left text-xs ${
                      selectedDb === db.name && selectedStore === s.name
                        ? "bg-[#1186CE] text-white"
                        : "hover:bg-[var(--fd-surface-muted)]"
                    }`}
                  >
                    <span className="font-mono">{s.name}</span>
                    <span className="text-[10px] opacity-85">
                      {s.recordCount ?? "?"} rows
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="lg:col-span-8 space-y-2">
        {selectedDb && selectedStore && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Input
                placeholder="Search records..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    void loadRecords(selectedDb, selectedStore, 0, search);
                  }
                }}
              />
              <Button
                size="xs"
                onClick={() =>
                  void loadRecords(selectedDb, selectedStore, 0, search)
                }
              >
                <Search className="h-3 w-3" />
                Search
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              {page && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    downloadJson(
                      `${selectedDb}-${selectedStore}.json`,
                      page.records,
                    )
                  }
                >
                  <Download className="h-3 w-3" />
                  Export Page JSON
                </Button>
              )}
              <Button
                size="xs"
                variant="outline"
                onClick={async () => {
                  if (
                    !window.confirm(
                      `Clear all records in "${selectedDb}/${selectedStore}"?`,
                    )
                  ) {
                    return;
                  }
                  const r = await sendRequest({
                    type: "INSPECT_IDB_CLEAR_STORE",
                    tabId: target.tabId,
                    origin: target.origin,
                    dbName: selectedDb,
                    storeName: selectedStore,
                    confirmed: true,
                  });
                  if (!r.ok) onError(r.error.message);
                  else void loadRecords(selectedDb, selectedStore, 0, search);
                }}
              >
                <Trash2 className="h-3 w-3 text-red-600" />
                Clear Store
              </Button>
            </div>
          </div>
        )}

        {editing && (
          <div className="rounded-md border p-2.5 space-y-2 bg-[var(--fd-surface-muted)]">
            <div className="text-xs font-semibold">
              Explicit Record Edit (Key: {JSON.stringify(editing.key)})
            </div>
            <textarea
              className="h-32 w-full rounded border bg-[var(--fd-surface)] p-2 font-mono text-xs"
              value={editing.text}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
            />
            <div className="flex justify-end gap-2">
              <Button
                size="xs"
                variant="outline"
                onClick={() => setEditing(null)}
              >
                Cancel
              </Button>
              <Button
                size="xs"
                variant="primary"
                onClick={async () => {
                  try {
                    const parsed = JSON.parse(editing.text);
                    const r = await sendRequest({
                      type: "INSPECT_IDB_PUT_RECORD",
                      tabId: target.tabId,
                      origin: target.origin,
                      dbName: selectedDb,
                      storeName: selectedStore,
                      encodedKey: editing.key,
                      encodedValue: parsed,
                      confirmed: true,
                    });
                    if (!r.ok) onError(r.error.message);
                    else {
                      setEditing(null);
                      void loadRecords(
                        selectedDb,
                        selectedStore,
                        offset,
                        search,
                      );
                    }
                  } catch (err) {
                    onError(`Invalid JSON: ${String(err)}`);
                  }
                }}
              >
                Save Record
              </Button>
            </div>
          </div>
        )}

        {page && (
          <div className="space-y-2">
            <div className="divide-y rounded-md border">
              {page.records.length === 0 ? (
                <div className="p-4 text-center text-xs fd-text-muted">
                  No records found.
                </div>
              ) : (
                page.records.map((rec) => (
                  <div
                    key={`${offset}-${JSON.stringify(rec.encodedKey)}`}
                    className="p-2.5 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-mono text-xs font-semibold">
                        <span>Key: {JSON.stringify(rec.key)}</span>
                        <Badge variant="neutral">
                          ~{formatBytes(rec.estimatedBytes, unitSystem, locale)}
                        </Badge>
                        {rec.containsSensitiveKeys && (
                          <Badge variant="yellow">Sensitive key detected</Badge>
                        )}
                      </div>
                      <div className="flex gap-1">
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            setEditing({
                              key: rec.encodedKey,
                              text: JSON.stringify(rec.encodedValue, null, 2),
                            })
                          }
                        >
                          Edit
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={async () => {
                            if (
                              !window.confirm("Delete this IndexedDB record?")
                            )
                              return;
                            const r = await sendRequest({
                              type: "INSPECT_IDB_DELETE_RECORD",
                              tabId: target.tabId,
                              origin: target.origin,
                              dbName: selectedDb,
                              storeName: selectedStore,
                              encodedKey: rec.encodedKey,
                              confirmed: true,
                            });
                            if (!r.ok) onError(r.error.message);
                            else
                              void loadRecords(
                                selectedDb,
                                selectedStore,
                                offset,
                                search,
                              );
                          }}
                        >
                          <Trash2 className="h-3 w-3 text-red-600" />
                        </Button>
                      </div>
                    </div>
                    <pre className="max-h-40 overflow-auto rounded bg-[var(--fd-surface-muted)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                      {rec.containsSensitiveKeys && !revealSensitive
                        ? "[MASKED RECORD — contains sensitive key name; click 'Reveal Secrets' to inspect]"
                        : JSON.stringify(rec.value, null, 2)}
                    </pre>
                  </div>
                ))
              )}
            </div>
            <div className="flex items-center justify-between text-xs fd-text-muted">
              <span>Total store rows: {page.totalCount ?? "Unknown"}</span>
              <div className="flex gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={offset === 0}
                  onClick={() =>
                    void loadRecords(
                      selectedDb,
                      selectedStore,
                      Math.max(0, offset - 25),
                      search,
                    )
                  }
                >
                  Previous
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!page.hasMore}
                  onClick={() =>
                    void loadRecords(
                      selectedDb,
                      selectedStore,
                      offset + 25,
                      search,
                    )
                  }
                >
                  Next
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
