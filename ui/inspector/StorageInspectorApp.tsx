import {
  Archive,
  Box,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  Folder,
  HardDrive,
  Hash,
  Layers,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatBytes, formatTimestamp, getMessages } from "../../core/i18n";
import { createStreamingZipArchive } from "../../core/snapshot/archive";
import type {
  AiArtifactCandidate,
  ByteUnitSystem,
  CacheStorageInfo,
  DuplicateGroup,
  IndexedDbInfo,
  LocaleCode,
  OpfsEntry,
  OpfsPreviewResult,
  PwaStorageSummary,
  StorageBucketInfo,
  WebStorageItem,
} from "../../core/storage/types";
import {
  type CacheBodyPreview,
  type CacheEntriesPage,
  type IdBRecordsPage,
  type OpenTabTarget,
  sendRequest,
} from "../../core/transport/protocol";
import {
  Badge,
  Button,
  ErrorAlert,
  InfoBanner,
  Input,
  Select,
} from "../components/primitives";
import { SqlitePanel } from "./SqlitePanel";

type InspectorTab =
  | "opfs"
  | "indexeddb"
  | "cache-storage"
  | "web-storage"
  | "pwa-buckets"
  | "ai-duplicates"
  | "sqlite";

function b64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function downloadBytes(filename: string, bytes: Uint8Array, mime: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

export function StorageInspectorApp({
  locale,
  unitSystem,
  maskSensitiveByDefault,
  fixedTabId,
  initialOrigin,
  compact = false,
}: {
  locale: LocaleCode;
  unitSystem: ByteUnitSystem;
  maskSensitiveByDefault: boolean;
  fixedTabId?: number;
  initialOrigin?: string;
  compact?: boolean;
}) {
  const t = getMessages(locale);
  const [tabs, setTabs] = useState<OpenTabTarget[]>([]);
  const [selectedTabId, setSelectedTabId] = useState<number | null>(
    fixedTabId ?? null,
  );
  const [activeTab, setActiveTab] = useState<InspectorTab>("opfs");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // OPFS state
  const [opfsPath, setOpfsPath] = useState("");
  const [opfsEntries, setOpfsEntries] = useState<OpfsEntry[]>([]);
  const [opfsSearch, setOpfsSearch] = useState("");
  const [opfsSort, setOpfsSort] = useState<"name" | "size">("name");
  const [opfsPreview, setOpfsPreview] = useState<OpfsPreviewResult | null>(
    null,
  );
  const [opfsHash, setOpfsHash] = useState<string | null>(null);
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
  const [zipExporting, setZipExporting] = useState(false);

  // IndexedDB state
  const [idbList, setIdbList] = useState<IndexedDbInfo[]>([]);
  const [selectedDb, setSelectedDb] = useState<string>("");
  const [selectedStore, setSelectedStore] = useState<string>("");
  const [idbPage, setIdbPage] = useState<IdBRecordsPage | null>(null);
  const [idbSearch, setIdbSearch] = useState("");
  const [idbOffset, setIdbOffset] = useState(0);
  const [revealSensitive, setRevealSensitive] = useState(
    !maskSensitiveByDefault,
  );
  const [editingIdbJson, setEditingIdbJson] = useState<{
    key: unknown;
    text: string;
  } | null>(null);

  // Cache Storage state
  const [cachesList, setCachesList] = useState<CacheStorageInfo[]>([]);
  const [selectedCache, setSelectedCache] = useState<string>("");
  const [cachePage, setCachePage] = useState<CacheEntriesPage | null>(null);
  const [cachePreview, setCachePreview] = useState<CacheBodyPreview | null>(
    null,
  );

  // Web Storage state
  const [wsArea, setWsArea] = useState<"local" | "session">("local");
  const [wsItems, setWsItems] = useState<WebStorageItem[]>([]);
  const [wsSearch, setWsSearch] = useState("");
  const [wsEdit, setWsEdit] = useState<{ key: string; value: string } | null>(
    null,
  );

  // PWA & Buckets state
  const [pwaSummary, setPwaSummary] = useState<PwaStorageSummary | null>(null);
  const [buckets, setBuckets] = useState<StorageBucketInfo[]>([]);

  // Local AI & Duplicates state
  const [aiArtifacts, setAiArtifacts] = useState<AiArtifactCandidate[]>([]);
  const [duplicates, setDuplicates] = useState<DuplicateGroup[]>([]);
  const [dupReqId, setDupReqId] = useState<string | null>(null);

  // SQLite handoff state
  const [sqliteFile, setSqliteFile] = useState<{
    filePath: string;
    bytes: Uint8Array;
    walSidecarBytes: number | null;
  } | null>(null);

  const selectedTarget = useMemo(
    () => tabs.find((item) => item.tabId === selectedTabId) ?? null,
    [tabs, selectedTabId],
  );

  // Revoke any object URL created for raster image preview
  useEffect(() => {
    if (
      !opfsPreview ||
      opfsPreview.mode !== "image" ||
      !opfsPreview.base64Data
    ) {
      setPreviewImageUrl(null);
      return;
    }
    const bytes = b64ToUint8(opfsPreview.base64Data);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(
      new Blob([copy.buffer], { type: opfsPreview.mimeType }),
    );
    setPreviewImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [opfsPreview]);

  const refreshTargets = useCallback(async () => {
    const res = await sendRequest({ type: "LIST_OPEN_TABS" });
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setTabs(res.data);
    if (fixedTabId !== undefined) {
      setSelectedTabId(fixedTabId);
      return;
    }
    if (initialOrigin) {
      const match = res.data.find((x) => x.origin === initialOrigin);
      if (match) {
        setSelectedTabId(match.tabId);
        return;
      }
    }
    setSelectedTabId((prev) => {
      if (prev !== null && res.data.some((x) => x.tabId === prev)) {
        return prev;
      }
      const active = res.data.find((x) => x.active) ?? res.data[0] ?? null;
      return active ? active.tabId : null;
    });
  }, [fixedTabId, initialOrigin]);

  useEffect(() => {
    void refreshTargets();
  }, [refreshTargets]);

  const loadIdbRecords = useCallback(
    async (
      dbName: string,
      storeName: string,
      offset: number,
      query: string,
    ) => {
      if (!selectedTarget) return;
      const res = await sendRequest({
        type: "INSPECT_IDB_RECORDS",
        tabId: selectedTarget.tabId,
        origin: selectedTarget.origin,
        dbName,
        storeName,
        offset,
        limit: 25,
        query,
      });
      if (!res.ok) setError(res.error.message);
      else {
        setIdbPage(res.data);
        setIdbOffset(offset);
      }
    },
    [selectedTarget],
  );

  const loadCacheEntries = useCallback(
    async (cacheName: string, offset: number) => {
      if (!selectedTarget) return;
      const res = await sendRequest({
        type: "INSPECT_CACHE_ENTRIES",
        tabId: selectedTarget.tabId,
        origin: selectedTarget.origin,
        cacheName,
        offset,
        limit: 30,
      });
      if (!res.ok) setError(res.error.message);
      else setCachePage(res.data);
    },
    [selectedTarget],
  );

  const selectedDbRef = useRef(selectedDb);
  selectedDbRef.current = selectedDb;
  const selectedCacheRef = useRef(selectedCache);
  selectedCacheRef.current = selectedCache;

  const loadCurrentTabData = useCallback(async () => {
    if (!selectedTarget) return;
    setError(null);
    setLoading(true);
    try {
      if (activeTab === "opfs") {
        const res = await sendRequest({
          type: "INSPECT_OPFS_LIST",
          tabId: selectedTarget.tabId,
          origin: selectedTarget.origin,
          path: opfsPath,
        });
        if (!res.ok) setError(res.error.message);
        else setOpfsEntries(res.data);
      } else if (activeTab === "indexeddb") {
        const res = await sendRequest({
          type: "INSPECT_IDB_DATABASES",
          tabId: selectedTarget.tabId,
          origin: selectedTarget.origin,
        });
        if (!res.ok) {
          setError(res.error.message);
        } else {
          setIdbList(res.data);
          if (res.data.length > 0 && !selectedDbRef.current) {
            const firstDb = res.data[0];
            if (firstDb) {
              setSelectedDb(firstDb.name);
              const firstStore = firstDb.objectStores[0]?.name ?? "";
              setSelectedStore(firstStore);
              if (firstStore) {
                void loadIdbRecords(firstDb.name, firstStore, 0, "");
              }
            }
          }
        }
      } else if (activeTab === "cache-storage") {
        const res = await sendRequest({
          type: "INSPECT_CACHES_LIST",
          tabId: selectedTarget.tabId,
          origin: selectedTarget.origin,
        });
        if (!res.ok) {
          setError(res.error.message);
        } else {
          setCachesList(res.data);
          if (res.data.length > 0 && !selectedCacheRef.current) {
            const firstCache = res.data[0];
            if (firstCache) {
              setSelectedCache(firstCache.name);
              void loadCacheEntries(firstCache.name, 0);
            }
          }
        }
      } else if (activeTab === "web-storage") {
        const res = await sendRequest({
          type: "INSPECT_WEB_STORAGE_LIST",
          tabId: selectedTarget.tabId,
          origin: selectedTarget.origin,
          area: wsArea,
        });
        if (!res.ok) setError(res.error.message);
        else setWsItems(res.data);
      } else if (activeTab === "pwa-buckets") {
        const [pwaRes, bRes] = await Promise.all([
          sendRequest({
            type: "INSPECT_PWA_SUMMARY",
            tabId: selectedTarget.tabId,
            origin: selectedTarget.origin,
          }),
          sendRequest({
            type: "INSPECT_STORAGE_BUCKETS",
            tabId: selectedTarget.tabId,
            origin: selectedTarget.origin,
          }),
        ]);
        if (pwaRes.ok) setPwaSummary(pwaRes.data);
        else setError(pwaRes.error.message);
        if (bRes.ok) setBuckets(bRes.data);
      } else if (activeTab === "ai-duplicates") {
        const res = await sendRequest({
          type: "INSPECT_AI_ARTIFACTS",
          tabId: selectedTarget.tabId,
          origin: selectedTarget.origin,
        });
        if (!res.ok) setError(res.error.message);
        else setAiArtifacts(res.data);
      }
    } finally {
      setLoading(false);
    }
  }, [
    selectedTarget,
    activeTab,
    opfsPath,
    wsArea,
    loadIdbRecords,
    loadCacheEntries,
  ]);

  useEffect(() => {
    if (!selectedTarget) return;
    void loadCurrentTabData();
  }, [selectedTarget, loadCurrentTabData]);

  async function readOpfsFileAllBytes(filePath: string): Promise<Uint8Array> {
    if (!selectedTarget) throw new Error("No target tab selected");
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let done = false;
    while (!done) {
      const res = await sendRequest({
        type: "INSPECT_OPFS_READ_CHUNK",
        tabId: selectedTarget.tabId,
        origin: selectedTarget.origin,
        path: filePath,
        offset,
        length: 256 * 1024,
      });
      if (!res.ok) throw new Error(res.error.message);
      const bytes = b64ToUint8(res.data.base64);
      chunks.push(bytes);
      offset += bytes.byteLength;
      done = res.data.done || bytes.byteLength === 0;
    }
    const merged = new Uint8Array(offset);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    return merged;
  }

  async function handleOpfsPreview(entry: OpfsEntry) {
    if (!selectedTarget) return;
    setError(null);
    setOpfsHash(null);
    const res = await sendRequest({
      type: "INSPECT_OPFS_PREVIEW",
      tabId: selectedTarget.tabId,
      origin: selectedTarget.origin,
      path: entry.path,
      maxBytes: 64 * 1024,
    });
    if (!res.ok) setError(res.error.message);
    else setOpfsPreview(res.data);
  }

  async function handleOpfsDownload(entry: OpfsEntry) {
    try {
      setError(null);
      const bytes = await readOpfsFileAllBytes(entry.path);
      downloadBytes(
        entry.name,
        bytes,
        entry.mimeType ?? "application/octet-stream",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleOpfsExportZip() {
    if (!selectedTarget) return;
    setZipExporting(true);
    setError(null);
    try {
      const listRes = await sendRequest({
        type: "INSPECT_OPFS_LIST_ALL",
        tabId: selectedTarget.tabId,
        origin: selectedTarget.origin,
        maxEntries: 500,
      });
      if (!listRes.ok) throw new Error(listRes.error.message);
      const prefix = opfsPath ? `${opfsPath}/` : "";
      const targetFiles = listRes.data.filter(
        (f) =>
          f.kind === "file" && (prefix === "" || f.path.startsWith(prefix)),
      );
      async function* streamEntries() {
        for (const f of targetFiles) {
          const data = await readOpfsFileAllBytes(f.path);
          yield { archivePath: f.path, data };
        }
      }
      const zipBytes = await createStreamingZipArchive(streamEntries());
      downloadBytes(
        `frildisk-opfs-${opfsPath ? opfsPath.replace(/\//g, "_") : "root"}.zip`,
        zipBytes,
        "application/zip",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setZipExporting(false);
    }
  }

  async function handleOpenInSqlite(entry: OpfsEntry) {
    if (!selectedTarget) return;
    try {
      setError(null);
      const bytes = await readOpfsFileAllBytes(entry.path);
      // Check if an accompanying `-wal` file exists in the same directory
      const walSibling = opfsEntries.find(
        (e) => e.name === `${entry.name}-wal`,
      );
      setSqliteFile({
        filePath: entry.path,
        bytes,
        walSidecarBytes: walSibling?.bytes ?? null,
      });
      setActiveTab("sqlite");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleOpfsDelete(entry: OpfsEntry) {
    if (!selectedTarget) return;
    const confirmed = window.confirm(
      `Permanently delete ${entry.kind} "${entry.path}" from ${selectedTarget.origin}?`,
    );
    if (!confirmed) return;
    const res = await sendRequest({
      type: "INSPECT_OPFS_DELETE",
      tabId: selectedTarget.tabId,
      origin: selectedTarget.origin,
      path: entry.path,
      recursive: entry.kind === "directory",
      confirmed: true,
    });
    if (!res.ok) setError(res.error.message);
    else {
      if (opfsPreview?.path === entry.path) setOpfsPreview(null);
      void loadCurrentTabData();
    }
  }

  async function handleFindDuplicates() {
    if (!selectedTarget) return;
    const reqId = `dup-${Date.now()}`;
    setDupReqId(reqId);
    setError(null);
    const res = await sendRequest({
      type: "FIND_DUPLICATES",
      tabId: selectedTarget.tabId,
      origin: selectedTarget.origin,
      requestId: reqId,
    });
    setDupReqId(null);
    if (!res.ok) setError(res.error.message);
    else setDuplicates(res.data);
  }

  const filteredOpfs = useMemo(() => {
    const q = opfsSearch.trim().toLowerCase();
    const list = q
      ? opfsEntries.filter((e) => e.name.toLowerCase().includes(q))
      : [...opfsEntries];
    if (opfsSort === "size") {
      list.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
    }
    return list;
  }, [opfsEntries, opfsSearch, opfsSort]);

  const filteredWs = useMemo(() => {
    const q = wsSearch.trim().toLowerCase();
    if (!q) return wsItems;
    return wsItems.filter(
      (i) =>
        i.key.toLowerCase().includes(q) ||
        (!i.isSensitive && i.value.toLowerCase().includes(q)),
    );
  }, [wsItems, wsSearch]);

  const breadcrumbs = opfsPath ? opfsPath.split("/").filter(Boolean) : [];

  return (
    <div className="space-y-3">
      {/* Context selector toolbar */}
      <div className="fd-surface flex flex-wrap items-center justify-between gap-2 rounded-lg p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="fd-inspector-target"
            className="text-[11px] font-medium fd-text-muted"
          >
            {t.inspectorSelectTab}:
          </label>
          <Select
            id="fd-inspector-target"
            aria-label={t.inspectorSelectTab}
            disabled={fixedTabId !== undefined}
            value={selectedTabId ?? ""}
            onChange={(e) => {
              setSelectedTabId(Number(e.target.value));
              setOpfsPath("");
              setOpfsPreview(null);
              setSelectedDb("");
              setSelectedStore("");
              setIdbPage(null);
              setSelectedCache("");
              setCachePage(null);
              setCachePreview(null);
            }}
          >
            {tabs.length === 0 && (
              <option value="">No open HTTP(S) tabs</option>
            )}
            {tabs.map((item) => (
              <option key={item.tabId} value={item.tabId}>
                {item.origin} {item.incognito ? "(Incognito)" : ""} —{" "}
                {item.title.slice(0, 32)}
              </option>
            ))}
          </Select>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void refreshTargets()}
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            {t.actionRefresh}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setRevealSensitive((v) => !v)}
          >
            {revealSensitive ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
            {revealSensitive ? "Mask Secrets" : "Reveal Secrets"}
          </Button>
        </div>
      </div>

      <InfoBanner>
        <Shield className="mr-1 inline h-3.5 w-3.5" />
        {t.inspectorReadOnlyBanner}
      </InfoBanner>

      {/* Inspector sub-navigation */}
      <div className="flex flex-wrap gap-1 border-b pb-2" role="tablist">
        {(
          [
            ["opfs", "OPFS", Folder],
            ["indexeddb", "IndexedDB", Database],
            ["cache-storage", "Cache Storage", Archive],
            ["web-storage", "Web Storage", Layers],
            ["pwa-buckets", "PWA & Buckets", Box],
            ["ai-duplicates", "Local AI & Duplicates", Cpu],
            ["sqlite", "SQLite (Read-Only)", HardDrive],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activeTab === id}
            onClick={() => setActiveTab(id)}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
              activeTab === id
                ? "bg-[#1186CE] text-white"
                : "hover:bg-[var(--fd-surface-muted)]"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </div>

      {error && <ErrorAlert message={error} onDismiss={() => setError(null)} />}

      {!selectedTarget && activeTab !== "sqlite" ? (
        <div className="fd-surface-muted rounded-lg border p-6 text-center text-xs fd-text-muted">
          {t.inspectorNoTabs}
        </div>
      ) : (
        <>
          {/* ======================== OPFS EXPLORER ======================== */}
          {activeTab === "opfs" && (
            <div
              className={`grid gap-3 ${compact ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-12"}`}
            >
              <div
                className={compact ? "space-y-2" : "lg:col-span-7 space-y-2"}
              >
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
                      const target = breadcrumbs.slice(0, idx + 1).join("/");
                      return (
                        <span
                          key={target}
                          className="inline-flex items-center gap-1"
                        >
                          <ChevronRight className="h-3 w-3 fd-text-muted" />
                          <button
                            type="button"
                            className="cursor-pointer hover:underline"
                            onClick={() => setOpfsPath(target)}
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
                      value={opfsSearch}
                      onChange={(e) => setOpfsSearch(e.target.value)}
                      className="w-36"
                    />
                    <Select
                      value={opfsSort}
                      onChange={(e) =>
                        setOpfsSort(e.target.value as "name" | "size")
                      }
                      aria-label="Sort OPFS files"
                    >
                      <option value="name">Sort: Name</option>
                      <option value="size">Sort: Size</option>
                    </Select>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={zipExporting}
                      onClick={() => void handleOpfsExportZip()}
                    >
                      <Download className="h-3 w-3" />
                      {zipExporting ? "Zipping..." : "ZIP Folder"}
                    </Button>
                  </div>
                </div>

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
                      {filteredOpfs.length === 0 ? (
                        <tr>
                          <td
                            colSpan={4}
                            className="px-3 py-6 text-center fd-text-muted"
                          >
                            No files in this OPFS directory.
                          </td>
                        </tr>
                      ) : (
                        filteredOpfs.map((entry) => {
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
                                      : void handleOpfsPreview(entry)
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
                                  : formatBytes(
                                      entry.bytes,
                                      unitSystem,
                                      locale,
                                    )}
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
                                      onClick={() =>
                                        void handleOpenInSqlite(entry)
                                      }
                                    >
                                      SQLite
                                    </Button>
                                  )}
                                  {entry.kind === "file" && (
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      onClick={() =>
                                        void handleOpfsDownload(entry)
                                      }
                                      title="Download file"
                                    >
                                      <Download className="h-3 w-3" />
                                    </Button>
                                  )}
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => void handleOpfsDelete(entry)}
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

              {/* Preview pane */}
              <div
                className={compact ? "space-y-2" : "lg:col-span-5 space-y-2"}
              >
                <div className="fd-surface rounded-md p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold truncate">
                      {opfsPreview ? opfsPreview.path : "File Preview"}
                    </span>
                    {opfsPreview && selectedTarget && (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={async () => {
                          const r = await sendRequest({
                            type: "INSPECT_OPFS_HASH",
                            tabId: selectedTarget.tabId,
                            origin: selectedTarget.origin,
                            path: opfsPreview.path,
                          });
                          if (r.ok) setOpfsHash(r.data.sha256);
                          else setError(r.error.message);
                        }}
                      >
                        <Hash className="h-3 w-3" />
                        SHA-256
                      </Button>
                    )}
                  </div>
                  {opfsHash && (
                    <div className="rounded bg-[var(--fd-surface-muted)] p-1.5 font-mono text-[10px] break-all">
                      SHA-256: {opfsHash}
                    </div>
                  )}
                  {!opfsPreview ? (
                    <div className="py-10 text-center text-xs fd-text-muted">
                      Select a file to inspect a bounded, inert preview. HTML
                      and SVG files are always shown as inert source text.
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap gap-1.5 text-[11px] fd-text-muted">
                        <Badge variant="blue">
                          {opfsPreview.mode.toUpperCase()}
                        </Badge>
                        <span>
                          {formatBytes(opfsPreview.bytes, unitSystem, locale)}
                        </span>
                        {opfsPreview.truncated && (
                          <Badge variant="yellow">
                            Truncated to{" "}
                            {formatBytes(
                              opfsPreview.previewBytes,
                              unitSystem,
                              locale,
                            )}
                          </Badge>
                        )}
                      </div>
                      {opfsPreview.mode === "image" && previewImageUrl ? (
                        <div className="flex justify-center rounded border bg-[var(--fd-surface-muted)] p-3">
                          <img
                            src={previewImageUrl}
                            alt={opfsPreview.path}
                            className="max-h-60 max-w-full object-contain"
                          />
                        </div>
                      ) : (
                        <pre className="max-h-72 overflow-auto rounded border bg-[var(--fd-surface-muted)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                          {opfsPreview.textContent ?? opfsPreview.hexDump ?? ""}
                        </pre>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ======================== INDEXEDDB INSPECTOR ======================== */}
          {activeTab === "indexeddb" && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="lg:col-span-4 space-y-2 rounded-md border p-2.5">
                <div className="text-[11px] font-semibold uppercase fd-text-muted">
                  Databases ({idbList.length})
                </div>
                {idbList.length === 0 ? (
                  <div className="py-4 text-xs fd-text-muted">
                    No IndexedDB databases discovered (inspection never
                    auto-creates databases).
                  </div>
                ) : (
                  idbList.map((db) => (
                    <div key={db.name} className="space-y-1 rounded border p-2">
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-xs font-semibold">
                          {db.name}{" "}
                          <span className="fd-text-muted">v{db.version}</span>
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          title="Delete database"
                          onClick={async () => {
                            if (
                              !selectedTarget ||
                              !window.confirm(`Delete IndexedDB "${db.name}"?`)
                            )
                              return;
                            const r = await sendRequest({
                              type: "INSPECT_IDB_DELETE_DB",
                              tabId: selectedTarget.tabId,
                              origin: selectedTarget.origin,
                              dbName: db.name,
                              confirmed: true,
                            });
                            if (!r.ok) setError(r.error.message);
                            else {
                              setIdbPage(null);
                              void loadCurrentTabData();
                            }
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
                              setIdbSearch("");
                              void loadIdbRecords(db.name, s.name, 0, "");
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
                        value={idbSearch}
                        onChange={(e) => setIdbSearch(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void loadIdbRecords(
                              selectedDb,
                              selectedStore,
                              0,
                              idbSearch,
                            );
                          }
                        }}
                      />
                      <Button
                        size="xs"
                        onClick={() =>
                          void loadIdbRecords(
                            selectedDb,
                            selectedStore,
                            0,
                            idbSearch,
                          )
                        }
                      >
                        <Search className="h-3 w-3" />
                        Search
                      </Button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {idbPage && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() =>
                            downloadBytes(
                              `${selectedDb}-${selectedStore}.json`,
                              new TextEncoder().encode(
                                JSON.stringify(idbPage.records, null, 2),
                              ),
                              "application/json",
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
                            !selectedTarget ||
                            !window.confirm(
                              `Clear all records in "${selectedDb}/${selectedStore}"?`,
                            )
                          )
                            return;
                          const r = await sendRequest({
                            type: "INSPECT_IDB_CLEAR_STORE",
                            tabId: selectedTarget.tabId,
                            origin: selectedTarget.origin,
                            dbName: selectedDb,
                            storeName: selectedStore,
                            confirmed: true,
                          });
                          if (!r.ok) setError(r.error.message);
                          else
                            void loadIdbRecords(
                              selectedDb,
                              selectedStore,
                              0,
                              idbSearch,
                            );
                        }}
                      >
                        <Trash2 className="h-3 w-3 text-red-600" />
                        Clear Store
                      </Button>
                    </div>
                  </div>
                )}

                {editingIdbJson && selectedTarget && (
                  <div className="rounded-md border p-2.5 space-y-2 bg-[var(--fd-surface-muted)]">
                    <div className="text-xs font-semibold">
                      Explicit Record Edit (Key:{" "}
                      {JSON.stringify(editingIdbJson.key)})
                    </div>
                    <textarea
                      className="h-32 w-full rounded border bg-[var(--fd-surface)] p-2 font-mono text-xs"
                      value={editingIdbJson.text}
                      onChange={(e) =>
                        setEditingIdbJson({
                          ...editingIdbJson,
                          text: e.target.value,
                        })
                      }
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setEditingIdbJson(null)}
                      >
                        Cancel
                      </Button>
                      <Button
                        size="xs"
                        variant="primary"
                        onClick={async () => {
                          try {
                            const parsed = JSON.parse(editingIdbJson.text);
                            const r = await sendRequest({
                              type: "INSPECT_IDB_PUT_RECORD",
                              tabId: selectedTarget.tabId,
                              origin: selectedTarget.origin,
                              dbName: selectedDb,
                              storeName: selectedStore,
                              encodedKey: editingIdbJson.key,
                              encodedValue: parsed,
                              confirmed: true,
                            });
                            if (!r.ok) setError(r.error.message);
                            else {
                              setEditingIdbJson(null);
                              void loadIdbRecords(
                                selectedDb,
                                selectedStore,
                                idbOffset,
                                idbSearch,
                              );
                            }
                          } catch (err) {
                            setError(`Invalid JSON: ${String(err)}`);
                          }
                        }}
                      >
                        Save Record
                      </Button>
                    </div>
                  </div>
                )}

                {idbPage && (
                  <div className="space-y-2">
                    <div className="divide-y rounded-md border">
                      {idbPage.records.length === 0 ? (
                        <div className="p-4 text-center text-xs fd-text-muted">
                          No records found.
                        </div>
                      ) : (
                        idbPage.records.map((rec) => (
                          <div
                            key={`${idbOffset}-${JSON.stringify(rec.encodedKey)}`}
                            className="p-2.5 space-y-1"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 font-mono text-xs font-semibold">
                                <span>Key: {JSON.stringify(rec.key)}</span>
                                <Badge variant="neutral">
                                  ~
                                  {formatBytes(
                                    rec.estimatedBytes,
                                    unitSystem,
                                    locale,
                                  )}
                                </Badge>
                                {rec.containsSensitiveKeys && (
                                  <Badge variant="yellow">
                                    Sensitive key detected
                                  </Badge>
                                )}
                              </div>
                              <div className="flex gap-1">
                                <Button
                                  size="xs"
                                  variant="outline"
                                  onClick={() =>
                                    setEditingIdbJson({
                                      key: rec.encodedKey,
                                      text: JSON.stringify(
                                        rec.encodedValue,
                                        null,
                                        2,
                                      ),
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
                                      !selectedTarget ||
                                      !window.confirm(
                                        "Delete this IndexedDB record?",
                                      )
                                    )
                                      return;
                                    const r = await sendRequest({
                                      type: "INSPECT_IDB_DELETE_RECORD",
                                      tabId: selectedTarget.tabId,
                                      origin: selectedTarget.origin,
                                      dbName: selectedDb,
                                      storeName: selectedStore,
                                      encodedKey: rec.encodedKey,
                                      confirmed: true,
                                    });
                                    if (!r.ok) setError(r.error.message);
                                    else
                                      void loadIdbRecords(
                                        selectedDb,
                                        selectedStore,
                                        idbOffset,
                                        idbSearch,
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
                      <span>
                        Total store rows: {idbPage.totalCount ?? "Unknown"}
                      </span>
                      <div className="flex gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={idbOffset === 0}
                          onClick={() =>
                            void loadIdbRecords(
                              selectedDb,
                              selectedStore,
                              Math.max(0, idbOffset - 25),
                              idbSearch,
                            )
                          }
                        >
                          Previous
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!idbPage.hasMore}
                          onClick={() =>
                            void loadIdbRecords(
                              selectedDb,
                              selectedStore,
                              idbOffset + 25,
                              idbSearch,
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
          )}

          {/* ======================== CACHE STORAGE INSPECTOR ======================== */}
          {activeTab === "cache-storage" && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="lg:col-span-4 space-y-1.5 rounded-md border p-2.5">
                <div className="text-[11px] font-semibold uppercase fd-text-muted">
                  Cache Buckets ({cachesList.length})
                </div>
                {cachesList.length === 0 ? (
                  <div className="py-4 text-xs fd-text-muted">
                    No Cache Storage entries (separate from browser HTTP Cache).
                  </div>
                ) : (
                  cachesList.map((c) => (
                    <div
                      key={c.name}
                      className={`flex items-center justify-between rounded border px-2 py-1.5 text-xs ${
                        selectedCache === c.name
                          ? "border-[#1186CE] bg-sky-50 dark:bg-sky-950/40"
                          : ""
                      }`}
                    >
                      <button
                        type="button"
                        className="flex-1 cursor-pointer text-left"
                        onClick={() => {
                          setSelectedCache(c.name);
                          setCachePreview(null);
                          void loadCacheEntries(c.name, 0);
                        }}
                      >
                        <div className="font-mono font-semibold">{c.name}</div>
                        <div className="text-[11px] fd-text-muted">
                          {c.entryCount} items •{" "}
                          {formatBytes(c.measuredBytes, unitSystem, locale)}
                          {c.opaqueCount > 0
                            ? ` • ${c.opaqueCount} opaque`
                            : ""}
                        </div>
                      </button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={async () => {
                          if (
                            !selectedTarget ||
                            !window.confirm(`Delete entire cache "${c.name}"?`)
                          )
                            return;
                          const r = await sendRequest({
                            type: "INSPECT_CACHE_DELETE_CACHE",
                            tabId: selectedTarget.tabId,
                            origin: selectedTarget.origin,
                            cacheName: c.name,
                            confirmed: true,
                          });
                          if (!r.ok) setError(r.error.message);
                          else {
                            setCachePage(null);
                            setCachePreview(null);
                            void loadCurrentTabData();
                          }
                        }}
                      >
                        <Trash2 className="h-3 w-3 text-red-600" />
                      </Button>
                    </div>
                  ))
                )}
              </div>

              <div className="lg:col-span-8 space-y-2">
                {cachePage && (
                  <div className="overflow-x-auto rounded-md border">
                    <table className="w-full text-left text-xs">
                      <thead className="fd-surface-muted border-b text-[11px]">
                        <tr>
                          <th className="px-2.5 py-1.5">URL</th>
                          <th className="px-2.5 py-1.5">Status</th>
                          <th className="px-2.5 py-1.5">Type</th>
                          <th className="px-2.5 py-1.5">Size</th>
                          <th className="px-2.5 py-1.5 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {cachePage.entries.map((entry) => (
                          <tr
                            key={entry.url}
                            className="hover:bg-[var(--fd-surface-muted)]"
                          >
                            <td className="max-w-[240px] truncate px-2.5 py-1.5 font-mono">
                              <button
                                type="button"
                                className="cursor-pointer text-left hover:text-[#1186CE]"
                                onClick={async () => {
                                  if (!selectedTarget) return;
                                  const r = await sendRequest({
                                    type: "INSPECT_CACHE_PREVIEW",
                                    tabId: selectedTarget.tabId,
                                    origin: selectedTarget.origin,
                                    cacheName: entry.cacheName,
                                    url: entry.url,
                                  });
                                  if (r.ok) setCachePreview(r.data);
                                  else setError(r.error.message);
                                }}
                              >
                                {entry.url}
                              </button>
                            </td>
                            <td className="px-2.5 py-1.5">
                              {entry.opaque ? (
                                <Badge variant="yellow">Opaque</Badge>
                              ) : (
                                <Badge variant="green">{entry.status}</Badge>
                              )}
                            </td>
                            <td className="px-2.5 py-1.5 fd-text-muted">
                              {entry.contentType ?? "Unknown"}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono">
                              {formatBytes(
                                entry.contentLength,
                                unitSystem,
                                locale,
                              )}
                            </td>
                            <td className="px-2.5 py-1.5 text-right">
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={async () => {
                                  if (
                                    !selectedTarget ||
                                    !window.confirm(
                                      `Delete cache entry "${entry.url}"?`,
                                    )
                                  )
                                    return;
                                  const r = await sendRequest({
                                    type: "INSPECT_CACHE_DELETE_ENTRY",
                                    tabId: selectedTarget.tabId,
                                    origin: selectedTarget.origin,
                                    cacheName: entry.cacheName,
                                    url: entry.url,
                                    confirmed: true,
                                  });
                                  if (!r.ok) setError(r.error.message);
                                  else void loadCacheEntries(selectedCache, 0);
                                }}
                              >
                                <Trash2 className="h-3 w-3 text-red-600" />
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {cachePreview && (
                  <div className="fd-surface rounded-md p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-semibold truncate">
                        {cachePreview.url}
                      </span>
                      <Badge variant={cachePreview.opaque ? "yellow" : "blue"}>
                        {cachePreview.mode}
                      </Badge>
                    </div>
                    {cachePreview.opaque ? (
                      <InfoBanner tone="warning">
                        Opaque cross-origin response: browser security prevents
                        reading response headers, body contents, or exact
                        payload byte length.
                      </InfoBanner>
                    ) : (
                      <pre className="max-h-56 overflow-auto rounded border bg-[var(--fd-surface-muted)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                        {cachePreview.textContent ??
                          cachePreview.hexDump ??
                          "[Binary/Image preview]"}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ======================== WEB STORAGE INSPECTOR ======================== */}
          {activeTab === "web-storage" && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant={wsArea === "local" ? "primary" : "outline"}
                    onClick={() => setWsArea("local")}
                  >
                    Local Storage (Origin)
                  </Button>
                  <Button
                    size="xs"
                    variant={wsArea === "session" ? "primary" : "outline"}
                    onClick={() => setWsArea("session")}
                  >
                    Session Storage (Tab #{selectedTarget?.tabId})
                  </Button>
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    placeholder="Search keys..."
                    value={wsSearch}
                    onChange={(e) => setWsSearch(e.target.value)}
                  />
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => setWsEdit({ key: "", value: "" })}
                  >
                    <Plus className="h-3 w-3" />
                    Add / Edit
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      downloadBytes(
                        `${wsArea}-storage.json`,
                        new TextEncoder().encode(
                          JSON.stringify(
                            wsItems.map((i) => ({
                              key: i.key,
                              value: revealSensitive
                                ? i.value
                                : i.redactedValue,
                            })),
                            null,
                            2,
                          ),
                        ),
                        "application/json",
                      )
                    }
                  >
                    <Download className="h-3 w-3" />
                    Export
                  </Button>
                </div>
              </div>

              {wsEdit && selectedTarget && (
                <div className="fd-surface-muted rounded-md border p-3 space-y-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <Input
                      placeholder="Key"
                      value={wsEdit.key}
                      onChange={(e) =>
                        setWsEdit({ ...wsEdit, key: e.target.value })
                      }
                    />
                    <Input
                      placeholder="Value"
                      className="sm:col-span-2"
                      value={wsEdit.value}
                      onChange={(e) =>
                        setWsEdit({ ...wsEdit, value: e.target.value })
                      }
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setWsEdit(null)}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="xs"
                      variant="primary"
                      disabled={!wsEdit.key}
                      onClick={async () => {
                        const r = await sendRequest({
                          type: "INSPECT_WEB_STORAGE_SET",
                          tabId: selectedTarget.tabId,
                          origin: selectedTarget.origin,
                          area: wsArea,
                          key: wsEdit.key,
                          value: wsEdit.value,
                          confirmed: true,
                        });
                        if (!r.ok) setError(r.error.message);
                        else {
                          setWsEdit(null);
                          void loadCurrentTabData();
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
                    {filteredWs.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className="px-3 py-5 text-center fd-text-muted"
                        >
                          No entries in {wsArea}Storage.
                        </td>
                      </tr>
                    ) : (
                      filteredWs.map((item) => {
                        const shown =
                          item.isSensitive && !revealSensitive
                            ? item.redactedValue
                            : item.value;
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
                              {formatBytes(
                                item.logicalBytes,
                                unitSystem,
                                locale,
                              )}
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
                                  onClick={() =>
                                    setWsEdit({
                                      key: item.key,
                                      value: item.value,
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
                                      !selectedTarget ||
                                      !window.confirm(
                                        `Delete key "${item.key}"?`,
                                      )
                                    )
                                      return;
                                    const r = await sendRequest({
                                      type: "INSPECT_WEB_STORAGE_DELETE",
                                      tabId: selectedTarget.tabId,
                                      origin: selectedTarget.origin,
                                      area: wsArea,
                                      key: item.key,
                                      confirmed: true,
                                    });
                                    if (!r.ok) setError(r.error.message);
                                    else void loadCurrentTabData();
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
          )}

          {/* ======================== PWA & STORAGE BUCKETS ======================== */}
          {activeTab === "pwa-buckets" && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="fd-surface rounded-lg p-3 space-y-2.5">
                <h3 className="text-xs font-semibold">PWA & Service Workers</h3>
                {pwaSummary && (
                  <>
                    <div className="flex flex-wrap gap-2 text-xs">
                      <Badge
                        variant={pwaSummary.persisted ? "green" : "neutral"}
                      >
                        Storage Persisted:{" "}
                        {pwaSummary.persisted === null
                          ? "Unknown"
                          : pwaSummary.persisted
                            ? "Yes"
                            : "No"}
                      </Badge>
                      <Badge variant="blue">
                        Estimated:{" "}
                        {formatBytes(
                          pwaSummary.estimatedTotalBytes,
                          unitSystem,
                          locale,
                        )}
                      </Badge>
                    </div>
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium fd-text-muted">
                        Registrations ({pwaSummary.serviceWorkers.length}) —
                        read-only (automatic unregistration disabled)
                      </div>
                      {pwaSummary.serviceWorkers.length === 0 ? (
                        <div className="text-xs fd-text-muted">
                          No active Service Worker registrations for this
                          origin.
                        </div>
                      ) : (
                        pwaSummary.serviceWorkers.map((sw) => (
                          <div
                            key={sw.scope}
                            className="rounded border p-2 text-xs"
                          >
                            <div className="font-mono font-medium">
                              {sw.scope}
                            </div>
                            <div className="text-[11px] fd-text-muted">
                              State: {sw.state} • Update via cache:{" "}
                              {sw.updateViaCache}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>

              <div className="fd-surface rounded-lg p-3 space-y-2.5">
                <h3 className="text-xs font-semibold">
                  Storage Buckets (Feature-Detected)
                </h3>
                <div className="space-y-1.5">
                  {buckets.map((b) => (
                    <div
                      key={b.name}
                      className="rounded border p-2 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono font-semibold">
                          {b.name}
                        </span>
                        <div className="flex gap-1">
                          <Badge variant={b.isDefault ? "blue" : "neutral"}>
                            {b.isDefault ? "Default" : "Named Bucket"}
                          </Badge>
                          <Badge variant={b.supported ? "green" : "yellow"}>
                            {b.supported ? b.partition : "Unsupported"}
                          </Badge>
                        </div>
                      </div>
                      <div className="text-[11px] fd-text-muted">
                        Estimated:{" "}
                        {formatBytes(b.estimatedUsageBytes, unitSystem, locale)}{" "}
                        • {b.notes}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* ======================== LOCAL AI & DUPLICATES ======================== */}
          {activeTab === "ai-duplicates" && (
            <div className="space-y-4">
              <div className="fd-surface rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold">
                    Local AI & Large Binary Artifacts (Never Executed)
                  </h3>
                  <Badge variant="blue">{aiArtifacts.length} detected</Badge>
                </div>
                {aiArtifacts.length === 0 ? (
                  <div className="text-xs fd-text-muted">
                    No ONNX, GGUF, SafeTensors, WASM, or large binary artifacts
                    detected in OPFS or Cache Storage.
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded border">
                    <table className="w-full text-left text-xs">
                      <thead className="fd-surface-muted border-b text-[11px]">
                        <tr>
                          <th className="px-2.5 py-1.5">Artifact</th>
                          <th className="px-2.5 py-1.5">Format</th>
                          <th className="px-2.5 py-1.5">Verification</th>
                          <th className="px-2.5 py-1.5">Storage</th>
                          <th className="px-2.5 py-1.5">Size</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {aiArtifacts.map((a) => (
                          <tr key={a.id}>
                            <td className="px-2.5 py-1.5 font-mono">
                              {a.path}
                            </td>
                            <td className="px-2.5 py-1.5 uppercase font-semibold">
                              {a.detectedFormat}
                              {a.headerInfo && (
                                <span className="ml-1 font-normal normal-case fd-text-muted">
                                  ({a.headerInfo})
                                </span>
                              )}
                            </td>
                            <td className="px-2.5 py-1.5">
                              <Badge
                                variant={
                                  a.verification === "header-verified"
                                    ? "green"
                                    : "yellow"
                                }
                              >
                                {a.verification}
                              </Badge>
                            </td>
                            <td className="px-2.5 py-1.5">{a.storageKind}</td>
                            <td className="px-2.5 py-1.5 font-mono">
                              {formatBytes(a.bytes, unitSystem, locale)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="fd-surface rounded-lg p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">
                      On-Demand Duplicate Detection (OPFS SHA-256)
                    </h3>
                    <p className="text-[11px] fd-text-muted">
                      Size pre-filtered with bounded hashing. Matching content
                      does not imply matching application purpose — duplicates
                      are never deleted automatically.
                    </p>
                  </div>
                  {dupReqId ? (
                    <Button
                      size="xs"
                      variant="danger"
                      onClick={() =>
                        void sendRequest({
                          type: "ABORT_OPERATION",
                          requestId: dupReqId,
                        })
                      }
                    >
                      Cancel Scan
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="primary"
                      onClick={() => void handleFindDuplicates()}
                    >
                      Scan for Duplicates
                    </Button>
                  )}
                </div>

                {duplicates.length === 0 ? (
                  <div className="text-xs fd-text-muted">
                    No duplicate groups reported yet. Click &ldquo;Scan for
                    Duplicates&rdquo; to hash same-sized OPFS files.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {duplicates.map((g) => (
                      <div
                        key={g.sha256}
                        className="rounded border p-2.5 text-xs space-y-1"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-[11px]">
                            SHA-256: {g.sha256.slice(0, 20)}…
                          </span>
                          <Badge variant="yellow">
                            {g.entries.length} identical copies •{" "}
                            {formatBytes(
                              g.totalWastedBytes,
                              unitSystem,
                              locale,
                            )}{" "}
                            extra
                          </Badge>
                        </div>
                        <ul className="list-disc pl-5 font-mono text-[11px]">
                          {g.entries.map((e) => (
                            <li key={e.path}>
                              {e.path} (
                              {formatBytes(g.bytes, unitSystem, locale)})
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ======================== SQLITE INSPECTOR ======================== */}
          {activeTab === "sqlite" && (
            <SqlitePanel
              initialFile={sqliteFile}
              unitSystem={unitSystem}
              locale={locale}
            />
          )}
        </>
      )}
    </div>
  );
}
