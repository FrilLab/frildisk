import {
  ChevronRight,
  Download,
  File as FileIcon,
  Folder,
  Hash,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, formatTimestamp } from "../../../core/i18n";
import {
  createChunkedBlobZipSink,
  RESOURCE_LIMITS,
  streamZipToSink,
  type WritableZipSink,
} from "../../../core/snapshot/archive";
import type {
  ByteUnitSystem,
  ExecutionContextRef,
  LocaleCode,
  OpfsEntry,
  OpfsPreviewResult,
  StoragePartitionState,
} from "../../../core/storage/types";
import {
  type OpenTabTarget,
  sendRequest,
} from "../../../core/transport/protocol";
import { Badge, Button, Input, Select } from "../../components/primitives";

function b64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export function OpfsExplorerPanel({
  target,
  locale,
  unitSystem,
  compact,
  opfsPath,
  onPathChange: setOpfsPath,
  pinnedContext,
  pinnedPartition,
  onError,
  onOpenSqlite,
}: {
  target: OpenTabTarget;
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  compact: boolean;
  opfsPath: string;
  onPathChange: (next: string) => void;
  pinnedContext?: ExecutionContextRef | undefined;
  pinnedPartition?: StoragePartitionState | undefined;
  onError: (msg: string | null) => void;
  onOpenSqlite: (file: {
    filePath: string;
    bytes: Uint8Array;
    walSidecarBytes: number | null;
  }) => void;
}) {
  const [entries, setEntries] = useState<OpfsEntry[]>([]);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"name" | "size">("name");
  const [preview, setPreview] = useState<OpfsPreviewResult | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
  const [zipProgress, setZipProgress] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadDirectory = useCallback(async () => {
    onError(null);
    const res = await sendRequest({
      type: "INSPECT_OPFS_LIST",
      tabId: target.tabId,
      origin: target.origin,
      path: opfsPath,
    });
    if (!res.ok) onError(res.error.message);
    else setEntries(res.data);
  }, [target.tabId, target.origin, opfsPath, onError]);

  useEffect(() => {
    void loadDirectory();
  }, [loadDirectory]);

  useEffect(() => {
    if (preview?.mode !== "image" || !preview.base64Data) {
      setPreviewImageUrl(null);
      return;
    }
    const bytes = b64ToUint8(preview.base64Data);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(
      new Blob([copy.buffer], { type: preview.mimeType }),
    );
    setPreviewImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [preview]);

  async function* streamOpfsFileChunks(
    filePath: string,
    signal?: AbortSignal,
  ): AsyncGenerator<Uint8Array> {
    // P0-6: Document-bound OPFS read session pinned to documentId + file consistency metadata!
    const startRes = await sendRequest({
      type: "START_OPFS_READ_SESSION",
      tabId: target.tabId,
      origin: target.origin,
      path: filePath,
      ...(pinnedContext ? { pinnedContext } : {}),
    });
    if (!startRes.ok) throw new Error(startRes.error.message);
    const { sessionId } = startRes.data;
    let offset = 0;
    let done = false;
    try {
      while (!done) {
        if (signal?.aborted) throw new Error("Operation cancelled.");
        const res = await sendRequest({
          type: "READ_OPFS_SESSION_CHUNK",
          sessionId,
          offset,
          length: 256 * 1024,
        });
        if (!res.ok) throw new Error(res.error.message);
        const bytes = b64ToUint8(res.data.base64);
        if (bytes.byteLength > 0) yield bytes;
        offset += bytes.byteLength;
        done = res.data.done || bytes.byteLength === 0;
      }
    } finally {
      void sendRequest({ type: "CLOSE_OPFS_READ_SESSION", sessionId });
    }
  }

  async function readOpfsFileBytes(filePath: string): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const c of streamOpfsFileChunks(filePath)) {
      chunks.push(c);
      total += c.byteLength;
    }
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    return merged;
  }

  async function handlePreview(entry: OpfsEntry) {
    onError(null);
    setHash(null);
    const res = await sendRequest({
      type: "INSPECT_OPFS_PREVIEW",
      tabId: target.tabId,
      origin: target.origin,
      path: entry.path,
      maxBytes: 64 * 1024,
    });
    if (!res.ok) onError(res.error.message);
    else setPreview(res.data);
  }

  async function handleDownload(entry: OpfsEntry) {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      onError(null);
      const picker = (
        window as Window & {
          showSaveFilePicker?: (opts: {
            suggestedName: string;
          }) => Promise<{ createWritable: () => Promise<WritableZipSink> }>;
        }
      ).showSaveFilePicker;

      if (typeof picker === "function") {
        let writable: WritableZipSink | null = null;
        try {
          const handle = await picker({ suggestedName: entry.name });
          writable = await handle.createWritable();
        } catch (pickerErr) {
          if (
            pickerErr instanceof DOMException &&
            pickerErr.name === "AbortError"
          ) {
            return;
          }
          writable = null;
        }
        if (writable) {
          let written = 0;
          try {
            for await (const chunk of streamOpfsFileChunks(
              entry.path,
              ctrl.signal,
            )) {
              await writable.write(chunk);
              written += chunk.byteLength;
              setZipProgress(
                `Downloading ${entry.name} (${formatBytes(written, unitSystem, locale)})`,
              );
            }
            await writable.close();
          } catch (streamErr) {
            await writable.abort?.(streamErr);
            throw streamErr;
          }
          return;
        }
      }

      // Bounded Blob fallback when File System Access API is unavailable
      if (
        entry.bytes !== null &&
        entry.bytes > RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES
      ) {
        throw new Error(
          `File (${formatBytes(entry.bytes, unitSystem, locale)}) exceeds in-memory Blob download limit (${formatBytes(RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES, unitSystem, locale)}). Use Chrome's Save File Picker for direct-to-disk streaming.`,
        );
      }
      const parts: ArrayBuffer[] = [];
      let total = 0;
      for await (const chunk of streamOpfsFileChunks(entry.path, ctrl.signal)) {
        total += chunk.byteLength;
        if (total > RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES) {
          throw new Error(
            `Download exceeded bounded Blob fallback limit (${formatBytes(RESOURCE_LIMITS.MAX_BLOB_FALLBACK_BYTES, unitSystem, locale)}).`,
          );
        }
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        parts.push(copy.buffer);
        setZipProgress(
          `Downloading ${entry.name} (${formatBytes(total, unitSystem, locale)})`,
        );
      }
      downloadBlob(
        entry.name,
        new Blob(parts, { type: entry.mimeType ?? "application/octet-stream" }),
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      abortRef.current = null;
      setZipProgress(null);
    }
  }

  async function handleExportZip() {
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setZipProgress("Listing OPFS files...");
    onError(null);

    try {
      const listRes = await sendRequest({
        type: "INSPECT_OPFS_TRAVERSE",
        tabId: target.tabId,
        origin: target.origin,
      });
      if (!listRes.ok) throw new Error(listRes.error.message);
      if (!listRes.data.complete) {
        onError(
          `Warning: OPFS traversal was incomplete (${listRes.data.truncatedReason ?? "truncated"}). Exported ZIP may be partial.`,
        );
      }

      const prefix = opfsPath ? `${opfsPath}/` : "";
      const files = listRes.data.entries.filter(
        (f) =>
          f.kind === "file" && (prefix === "" || f.path.startsWith(prefix)),
      );
      const filename = `frildisk-opfs-${opfsPath ? opfsPath.replace(/\//g, "_") : "root"}.zip`;

      // Prefer File System Access API streaming destination when supported!
      let sink: WritableZipSink;
      let fallbackBlobGetter: (() => Blob) | null = null;
      const picker = (
        window as Window & {
          showSaveFilePicker?: (opts: {
            suggestedName: string;
            types: { description: string; accept: Record<string, string[]> }[];
          }) => Promise<{ createWritable: () => Promise<WritableZipSink> }>;
        }
      ).showSaveFilePicker;

      if (typeof picker === "function") {
        try {
          const handle = await picker({
            suggestedName: filename,
            types: [
              {
                description: "ZIP Archive",
                accept: { "application/zip": [".zip"] },
              },
            ],
          });
          sink = await handle.createWritable();
        } catch (pickerErr) {
          if (
            pickerErr instanceof DOMException &&
            pickerErr.name === "AbortError"
          ) {
            return;
          }
          const fb = createChunkedBlobZipSink(256 * 1024 * 1024);
          sink = fb.sink;
          fallbackBlobGetter = fb.getBlob;
        }
      } else {
        const fb = createChunkedBlobZipSink(256 * 1024 * 1024);
        sink = fb.sink;
        fallbackBlobGetter = fb.getBlob;
      }

      const streamEntries = async function* () {
        for (const f of files) {
          yield {
            archivePath: f.path,
            chunks: streamOpfsFileChunks(f.path, ctrl.signal),
          };
        }
      };

      await streamZipToSink(streamEntries(), sink, {
        signal: ctrl.signal,
        onProgress: (p) => {
          setZipProgress(
            `Streaming ${p.entriesWritten}/${files.length} files (${formatBytes(p.bytesWritten, unitSystem, locale)})`,
          );
        },
      });

      if (fallbackBlobGetter) {
        downloadBlob(filename, fallbackBlobGetter());
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      abortRef.current = null;
      setZipProgress(null);
    }
  }

  async function handleOpenSqlite(entry: OpfsEntry) {
    try {
      onError(null);
      const maxSqliteBytes = 32 * 1024 * 1024;
      if (entry.bytes !== null && entry.bytes > maxSqliteBytes) {
        onError(
          `SQLite file "${entry.name}" (${formatBytes(entry.bytes, unitSystem, locale)}) exceeds the 32 MiB in-browser read-only inspection preflight limit.`,
        );
        return;
      }
      const bytes = await readOpfsFileBytes(entry.path);
      const walSibling = entries.find((e) => e.name === `${entry.name}-wal`);
      onOpenSqlite({
        filePath: entry.path,
        bytes,
        walSidecarBytes: walSibling?.bytes ?? null,
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDelete(entry: OpfsEntry) {
    if (
      !window.confirm(
        `Permanently delete ${entry.kind} "${entry.path}" from ${target.origin}?`,
      )
    ) {
      return;
    }
    const res = await sendRequest({
      type: "INSPECT_OPFS_DELETE",
      tabId: target.tabId,
      origin: target.origin,
      path: entry.path,
      recursive: entry.kind === "directory",
      confirmed: true,
      ...(pinnedContext ? { pinnedContext } : {}),
      ...(pinnedPartition ? { pinnedPartition } : {}),
    });
    if (!res.ok) onError(res.error.message);
    else {
      if (preview?.path === entry.path) setPreview(null);
      void loadDirectory();
    }
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? entries.filter((e) => e.name.toLowerCase().includes(q))
      : [...entries];
    if (sort === "size") {
      list.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
    }
    return list;
  }, [entries, search, sort]);

  const breadcrumbs = opfsPath ? opfsPath.split("/").filter(Boolean) : [];

  return (
    <div
      className={`grid gap-3 ${compact ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-12"}`}
    >
      <div className={compact ? "space-y-2" : "lg:col-span-7 space-y-2"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <nav
            aria-label="OPFS breadcrumbs"
            className="flex items-center gap-1 text-xs"
          >
            <button
              type="button"
              className="cursor-pointer font-medium text-[#1186CE] hover:underline"
              onClick={() => setOpfsPath("")}
            >
              /root
            </button>
            {breadcrumbs.map((seg, idx) => {
              const segPath = breadcrumbs.slice(0, idx + 1).join("/");
              return (
                <span key={segPath} className="inline-flex items-center gap-1">
                  <ChevronRight className="h-3 w-3 fd-text-muted" />
                  <button
                    type="button"
                    className="cursor-pointer hover:underline"
                    onClick={() => setOpfsPath(segPath)}
                  >
                    {seg}
                  </button>
                </span>
              );
            })}
          </nav>

          <div className="flex items-center gap-1.5">
            <Input
              placeholder="Filter files..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-36"
            />
            <Select
              value={sort}
              onChange={(e) => setSort(e.target.value as "name" | "size")}
              aria-label="Sort OPFS files"
            >
              <option value="name">Sort: Name</option>
              <option value="size">Sort: Size</option>
            </Select>
            {zipProgress ? (
              <Button
                size="xs"
                variant="danger"
                onClick={() => abortRef.current?.abort()}
              >
                Cancel ZIP
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void handleExportZip()}
              >
                <Download className="h-3 w-3" />
                ZIP Folder
              </Button>
            )}
          </div>
        </div>

        {zipProgress && (
          <div className="rounded border bg-[var(--fd-surface-muted)] px-2.5 py-1.5 text-[11px]">
            {zipProgress}
          </div>
        )}

        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-left text-xs">
            <thead className="fd-surface-muted border-b text-[11px] fd-text-muted">
              <tr>
                <th className="px-2.5 py-1.5">Name</th>
                <th className="px-2.5 py-1.5">Size</th>
                <th className="px-2.5 py-1.5">Modified</th>
                <th className="px-2.5 py-1.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {filtered.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    className="px-3 py-6 text-center fd-text-muted"
                  >
                    No files in this OPFS directory.
                  </td>
                </tr>
              ) : (
                filtered.map((entry) => {
                  const isSqlite = /\.(sqlite3?|db)$/i.test(entry.name);
                  return (
                    <tr
                      key={entry.path}
                      className="hover:bg-[var(--fd-surface-muted)]"
                    >
                      <td className="px-2.5 py-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            entry.kind === "directory"
                              ? setOpfsPath(entry.path)
                              : void handlePreview(entry)
                          }
                          className="inline-flex cursor-pointer items-center gap-1.5 font-mono text-xs hover:text-[#1186CE]"
                        >
                          {entry.kind === "directory" ? (
                            <Folder className="h-3.5 w-3.5 text-[#EAB308]" />
                          ) : (
                            <FileIcon className="h-3.5 w-3.5 text-[#1186CE]" />
                          )}
                          {entry.name}
                        </button>
                      </td>
                      <td className="px-2.5 py-1.5 font-mono">
                        {entry.kind === "directory"
                          ? "—"
                          : formatBytes(entry.bytes, unitSystem, locale)}
                      </td>
                      <td className="px-2.5 py-1.5 fd-text-muted">
                        {entry.lastModified
                          ? formatTimestamp(entry.lastModified, locale)
                          : "—"}
                      </td>
                      <td className="px-2.5 py-1.5 text-right">
                        <div className="inline-flex items-center gap-1">
                          {entry.kind === "file" && isSqlite && (
                            <Button
                              size="xs"
                              variant="accent"
                              onClick={() => void handleOpenSqlite(entry)}
                            >
                              SQLite
                            </Button>
                          )}
                          {entry.kind === "file" && (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => void handleDownload(entry)}
                              title="Download file"
                            >
                              <Download className="h-3 w-3" />
                            </Button>
                          )}
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => void handleDelete(entry)}
                            title="Delete entry"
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

      {/* Inert bounded preview pane */}
      <div className={compact ? "space-y-2" : "lg:col-span-5 space-y-2"}>
        <div className="fd-surface rounded-md p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs font-semibold truncate">
              {preview ? preview.path : "File Preview"}
            </span>
            {preview && (
              <Button
                size="xs"
                variant="outline"
                onClick={async () => {
                  const r = await sendRequest({
                    type: "INSPECT_OPFS_HASH",
                    tabId: target.tabId,
                    origin: target.origin,
                    path: preview.path,
                  });
                  if (r.ok) setHash(r.data.sha256);
                  else onError(r.error.message);
                }}
              >
                <Hash className="h-3 w-3" />
                SHA-256
              </Button>
            )}
          </div>
          {hash && (
            <div className="rounded bg-[var(--fd-surface-muted)] p-1.5 font-mono text-[10px] break-all">
              SHA-256: {hash}
            </div>
          )}
          {!preview ? (
            <div className="py-10 text-center text-xs fd-text-muted">
              Select a file to inspect a bounded, inert preview. HTML and SVG
              files are always rendered as inert source text.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5 text-[11px] fd-text-muted">
                <Badge variant="blue">{preview.mode.toUpperCase()}</Badge>
                <span>{formatBytes(preview.bytes, unitSystem, locale)}</span>
                {preview.truncated && (
                  <Badge variant="yellow">
                    Truncated to{" "}
                    {formatBytes(preview.previewBytes, unitSystem, locale)}
                  </Badge>
                )}
              </div>
              {preview.mode === "image" && previewImageUrl ? (
                <div className="flex justify-center rounded border bg-[var(--fd-surface-muted)] p-3">
                  <img
                    src={previewImageUrl}
                    alt={preview.path}
                    className="max-h-60 max-w-full object-contain"
                  />
                </div>
              ) : (
                <pre className="max-h-72 overflow-auto rounded border bg-[var(--fd-surface-muted)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                  {preview.textContent ?? preview.hexDump ?? ""}
                </pre>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
