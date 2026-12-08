import { Database, Download, Search, ShieldCheck, Upload } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "../../core/i18n";
import type {
  ByteUnitSystem,
  LocaleCode,
  SqliteInspectSummary,
  SqliteQueryPage,
} from "../../core/storage/types";
import {
  Badge,
  Button,
  ErrorAlert,
  InfoBanner,
  Input,
} from "../components/primitives";

type SqliteModule = typeof import("../../core/inspection/sqlite-reader");
type SqliteDb =
  import("../../core/inspection/sqlite-reader").ReadOnlySqliteDatabase;

function triggerTextDownload(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function SqlitePanel({
  initialFile,
  unitSystem,
  locale,
}: {
  initialFile: {
    filePath: string;
    bytes: Uint8Array;
    walSidecarBytes: number | null;
  } | null;
  unitSystem: ByteUnitSystem;
  locale: LocaleCode;
}) {
  const [mod, setMod] = useState<SqliteModule | null>(null);
  const [dbInstance, setDbInstance] = useState<SqliteDb | null>(null);
  const [summary, setSummary] = useState<SqliteInspectSummary | null>(null);
  const [selectedTable, setSelectedTable] = useState<string>("");
  const [page, setPage] = useState<SqliteQueryPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);

  const modRef = useRef<SqliteModule | null>(null);

  const ensureModule = useCallback(async (): Promise<SqliteModule> => {
    if (modRef.current) return modRef.current;
    const loaded = await import("../../core/inspection/sqlite-reader");
    modRef.current = loaded;
    setMod(loaded);
    return loaded;
  }, []);

  const openBytes = useCallback(
    async (
      filePath: string,
      bytes: Uint8Array,
      walSidecarBytes: number | null,
    ) => {
      setError(null);
      setSummary(null);
      setPage(null);
      setDbInstance(null);
      try {
        const m = await ensureModule();
        const db = m.ReadOnlySqliteDatabase.openFromCopy(bytes, {
          filePath,
          walSidecarBytes,
        });
        const sum = db.getSummary(filePath);
        setDbInstance(db);
        setSummary(sum);
        const firstTable =
          sum.tables.find((t) => t.type === "table" && !t.unsupportedReason)
            ?.name ??
          sum.tables.find((t) => t.type === "table")?.name ??
          "";
        setSelectedTable(firstTable);
        setOffset(0);
        setSearch("");
        if (firstTable) {
          const tblMeta = sum.tables.find((t) => t.name === firstTable);
          if (tblMeta?.unsupportedReason) {
            setError(tblMeta.unsupportedReason);
          } else {
            setPage(db.readTableRows(firstTable, { offset: 0, limit: 50 }));
          }
        }
      } catch (err) {
        const msg =
          err && typeof err === "object" && "message" in err
            ? String((err as { message: unknown }).message)
            : String(err);
        setError(msg);
      }
    },
    [ensureModule],
  );

  useEffect(() => {
    if (initialFile) {
      void openBytes(
        initialFile.filePath,
        initialFile.bytes,
        initialFile.walSidecarBytes,
      );
    }
  }, [initialFile, openBytes]);

  function loadPage(tbl: string, nextOffset: number, nextSearch: string) {
    if (!dbInstance || !tbl) return;
    try {
      setError(null);
      setPage(
        dbInstance.readTableRows(tbl, {
          offset: nextOffset,
          limit: 50,
          search: nextSearch,
        }),
      );
      setOffset(nextOffset);
    } catch (err) {
      setPage(null);
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setError(msg);
    }
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    await openBytes(file.name, buf, null);
  }

  return (
    <div className="space-y-3">
      <InfoBanner>
        <strong>Structurally Read-Only SQLite Inspector:</strong> Lazy-loaded
        pure-TypeScript SQLite3 B-tree reader operating on an immutable local
        copy. Never executes SQL, extensions, or writes; rejects active
        uncheckpointed WAL files.
      </InfoBanner>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <Badge variant="green">
            <ShieldCheck className="h-3 w-3" />
            Read-Only Copy
          </Badge>
          {summary && (
            <span className="fd-text-muted">
              {summary.filePath} •{" "}
              {formatBytes(summary.fileBytes, unitSystem, locale)} •{" "}
              {summary.pageCount} pages ({summary.pageSize} B) •{" "}
              {summary.encoding}
            </span>
          )}
        </div>
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--fd-surface-muted)]">
          <Upload className="h-3.5 w-3.5" />
          Open local .sqlite copy
          <input
            type="file"
            accept=".sqlite,.sqlite3,.db"
            className="hidden"
            onChange={handleFileUpload}
          />
        </label>
      </div>

      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      {!summary ? (
        <div className="fd-surface-muted rounded-md border p-6 text-center text-xs fd-text-muted">
          Select a <code>.sqlite</code> or <code>.db</code> file in the OPFS
          Explorer and click <strong>Inspect SQLite</strong>, or open a local
          copy above.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-4">
          {/* Schema sidebar */}
          <div className="rounded-md border p-2.5 space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wide fd-text-muted">
              Tables ({summary.tables.length})
            </div>
            <div className="space-y-1">
              {summary.tables.map((tbl) => (
                <button
                  key={tbl.name}
                  type="button"
                  onClick={() => {
                    setSelectedTable(tbl.name);
                    setSearch("");
                    loadPage(tbl.name, 0, "");
                  }}
                  className={`flex w-full cursor-pointer items-center justify-between rounded px-2 py-1.5 text-left text-xs ${
                    selectedTable === tbl.name
                      ? "bg-[#1186CE] text-white"
                      : "hover:bg-[var(--fd-surface-muted)]"
                  }`}
                >
                  <span className="flex items-center gap-1.5 truncate font-mono">
                    <Database className="h-3 w-3 shrink-0" />
                    {tbl.name}
                  </span>
                  <span className="text-[10px] opacity-80">
                    {tbl.withoutRowId
                      ? "WITHOUT ROWID"
                      : `${tbl.columns.length} cols`}
                  </span>
                </button>
              ))}
            </div>
            {selectedTable &&
              (() => {
                const info = summary.tables.find(
                  (t) => t.name === selectedTable,
                );
                if (!info) return null;
                return (
                  <div className="border-t pt-2 space-y-1.5">
                    <div className="text-[11px] font-semibold fd-text-muted">
                      Schema & Indexes
                    </div>
                    <div className="space-y-0.5 text-[11px]">
                      {info.columns.map((c) => (
                        <div
                          key={c.name}
                          className="flex justify-between font-mono"
                        >
                          <span>
                            {c.name}
                            {c.primaryKey ? " (PK)" : ""}
                          </span>
                          <span className="fd-text-muted">{c.type}</span>
                        </div>
                      ))}
                    </div>
                    {info.indexes.length > 0 && (
                      <div className="pt-1 text-[11px] fd-text-muted">
                        Indexes: {info.indexes.map((i) => i.name).join(", ")}
                      </div>
                    )}
                  </div>
                );
              })()}
          </div>

          {/* Records view */}
          <div className="lg:col-span-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Input
                  placeholder="Bounded text search..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") loadPage(selectedTable, 0, search);
                  }}
                />
                <Button
                  size="sm"
                  onClick={() => loadPage(selectedTable, 0, search)}
                >
                  <Search className="h-3.5 w-3.5" />
                  Filter
                </Button>
              </div>
              {page && mod && (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      triggerTextDownload(
                        `${page.tableName}.csv`,
                        mod.exportSqliteRowsAsCsv(page),
                        "text/csv;charset=utf-8",
                      )
                    }
                  >
                    <Download className="h-3 w-3" />
                    CSV
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      triggerTextDownload(
                        `${page.tableName}.json`,
                        JSON.stringify(
                          {
                            table: page.tableName,
                            columns: page.columns,
                            rows: page.rows,
                          },
                          null,
                          2,
                        ),
                        "application/json",
                      )
                    }
                  >
                    <Download className="h-3 w-3" />
                    JSON
                  </Button>
                </div>
              )}
            </div>

            {page && (
              <>
                <div className="overflow-x-auto rounded-md border">
                  <table className="w-full text-left text-xs">
                    <thead className="fd-surface-muted border-b text-[11px]">
                      <tr>
                        {page.columns.map((col) => (
                          <th
                            key={col}
                            className="px-2.5 py-1.5 font-mono font-semibold"
                          >
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y font-mono text-[11px]">
                      {page.rows.length === 0 ? (
                        <tr>
                          <td
                            colSpan={page.columns.length}
                            className="px-3 py-4 text-center fd-text-muted"
                          >
                            No matching rows.
                          </td>
                        </tr>
                      ) : (
                        page.rows.map((row) => {
                          const rowKey = `${page.tableName}:${offset}:${row.map((v) => String(v)).join("|")}`;
                          return (
                            <tr key={rowKey}>
                              {page.columns.map((colName, ci) => {
                                const cell = row[ci] ?? null;
                                return (
                                  <td
                                    key={`${rowKey}:${colName}`}
                                    className="max-w-[260px] truncate px-2.5 py-1.5"
                                  >
                                    {cell === null ? (
                                      <span className="fd-text-muted italic">
                                        NULL
                                      </span>
                                    ) : (
                                      String(cell)
                                    )}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="flex items-center justify-between text-xs fd-text-muted">
                  <span>
                    Showing {page.rows.length} rows (offset {page.offset},
                    scanned {page.scannedRows})
                  </span>
                  <div className="flex gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={offset === 0}
                      onClick={() =>
                        loadPage(
                          selectedTable,
                          Math.max(0, offset - 50),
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
                        loadPage(selectedTable, offset + 50, search)
                      }
                    >
                      Next
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
