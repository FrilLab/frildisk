import type { IdBRecordsPage } from "../../transport/protocol";
import type { IndexedDbInfo, IndexedDbRecordItem } from "../types";
import type { PageOpResult } from "./types";

/** Discover IndexedDB databases and schemas without EVER auto-creating a database. */
export async function pageIdbListDatabases(
  expectedOrigin: string,
): Promise<PageOpResult<IndexedDbInfo[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    if (typeof indexedDB.databases !== "function") {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_CAPABILITY",
        errorMessage: "indexedDB.databases() is not supported in this browser.",
      };
    }
    const dbs = await indexedDB.databases();
    const out: IndexedDbInfo[] = [];

    for (const dbMeta of dbs) {
      if (!dbMeta.name) continue;
      const dbName = dbMeta.name;
      const info = await new Promise<IndexedDbInfo | null>((resolve) => {
        let abortedUpgrade = false;
        const req = indexedDB.open(dbName);
        const timer = setTimeout(() => resolve(null), 3000);
        req.onupgradeneeded = () => {
          abortedUpgrade = true;
          req.transaction?.abort();
        };
        req.onerror = () => {
          clearTimeout(timer);
          resolve(null);
        };
        req.onblocked = () => {
          clearTimeout(timer);
          resolve({
            name: dbName,
            version: dbMeta.version ?? 0,
            objectStores: [],
          });
        };
        req.onsuccess = async () => {
          clearTimeout(timer);
          if (abortedUpgrade) {
            resolve(null);
            return;
          }
          const db = req.result;
          try {
            const storeNames = Array.from(db.objectStoreNames);
            const objectStores: IndexedDbInfo["objectStores"][number][] = [];
            if (storeNames.length > 0) {
              const tx = db.transaction(storeNames, "readonly");
              for (const sName of storeNames) {
                const store = tx.objectStore(sName);
                const indexes = Array.from(store.indexNames).map((idxName) => {
                  const idx = store.index(idxName);
                  return {
                    name: idx.name,
                    keyPath: idx.keyPath,
                    unique: idx.unique,
                    multiEntry: idx.multiEntry,
                  };
                });
                const count = await new Promise<number | null>((resCount) => {
                  const cr = store.count();
                  cr.onsuccess = () => resCount(cr.result);
                  cr.onerror = () => resCount(null);
                });
                objectStores.push({
                  name: store.name,
                  keyPath: store.keyPath,
                  autoIncrement: store.autoIncrement,
                  recordCount: count,
                  indexes,
                });
              }
            }
            const version = db.version;
            db.close();
            resolve({ name: dbName, version, objectStores });
          } catch {
            db.close();
            resolve({
              name: dbName,
              version: dbMeta.version ?? 0,
              objectStores: [],
            });
          }
        };
      });
      if (info) out.push(info);
    }

    return { ok: true, data: out };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Paginated IndexedDB record reader using cursor.advance() when unfiltered so
 * snapshots can export ALL records (>100, >1000) accurately without dropping rows.
 */
export async function pageIdbReadRecords(
  expectedOrigin: string,
  dbName: string,
  storeName: string,
  offset: number,
  limit: number,
  query: string,
  maxBinaryInlineBytes = 256 * 1024,
): Promise<PageOpResult<IdBRecordsPage>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const existingDbs = await indexedDB.databases();
    if (!existingDbs.some((d) => d.name === dbName)) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: `Database "${dbName}" does not exist.`,
      };
    }

    const TAG = "__frildisk_sc__";
    const sensitiveRe =
      /(token|auth|session|secret|password|passwd|pwd|jwt|bearer|api[_-]?key|credential|cookie|csrf)/i;

    const toB64 = (bytes: Uint8Array): string => {
      let bin = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return btoa(bin);
    };

    const encode = async (
      val: unknown,
      seen: WeakSet<object>,
      depth: number,
    ): Promise<{
      encoded: unknown;
      bytes: number;
      sensitive: boolean;
      unsupported: boolean;
    }> => {
      if (depth > 16)
        return {
          encoded: { [TAG]: "truncated-depth" },
          bytes: 0,
          sensitive: false,
          unsupported: true,
        };
      if (val === undefined)
        return {
          encoded: { [TAG]: "undefined" },
          bytes: 0,
          sensitive: false,
          unsupported: false,
        };
      if (val === null)
        return {
          encoded: null,
          bytes: 0,
          sensitive: false,
          unsupported: false,
        };
      if (typeof val === "string")
        return {
          encoded: val,
          bytes: val.length * 2,
          sensitive: false,
          unsupported: false,
        };
      if (typeof val === "boolean")
        return { encoded: val, bytes: 4, sensitive: false, unsupported: false };
      if (typeof val === "number") {
        if (Number.isNaN(val))
          return {
            encoded: { [TAG]: "number", v: "NaN" },
            bytes: 8,
            sensitive: false,
            unsupported: false,
          };
        if (!Number.isFinite(val))
          return {
            encoded: { [TAG]: "number", v: String(val) },
            bytes: 8,
            sensitive: false,
            unsupported: false,
          };
        return { encoded: val, bytes: 8, sensitive: false, unsupported: false };
      }
      if (typeof val === "bigint") {
        return {
          encoded: { [TAG]: "bigint", v: val.toString() },
          bytes: val.toString().length * 2,
          sensitive: false,
          unsupported: false,
        };
      }
      if (typeof val !== "object")
        return {
          encoded: { [TAG]: "unsupported", type: typeof val },
          bytes: 8,
          sensitive: false,
          unsupported: true,
        };
      if (seen.has(val))
        return {
          encoded: { [TAG]: "circular" },
          bytes: 0,
          sensitive: false,
          unsupported: true,
        };
      seen.add(val);
      if (val instanceof Date)
        return {
          encoded: { [TAG]: "date", v: val.getTime() },
          bytes: 8,
          sensitive: false,
          unsupported: false,
        };
      if (val instanceof RegExp) {
        return {
          encoded: { [TAG]: "regexp", source: val.source, flags: val.flags },
          bytes: val.source.length * 2,
          sensitive: false,
          unsupported: false,
        };
      }
      if (val instanceof ArrayBuffer) {
        const u8 = new Uint8Array(val);
        if (u8.byteLength > maxBinaryInlineBytes) {
          return {
            encoded: {
              [TAG]: "arraybuffer-truncated",
              byteLength: u8.byteLength,
              previewBase64: toB64(u8.subarray(0, 128)),
            },
            bytes: u8.byteLength,
            sensitive: false,
            unsupported: true,
          };
        }
        return {
          encoded: {
            [TAG]: "arraybuffer",
            byteLength: u8.byteLength,
            base64: toB64(u8),
          },
          bytes: u8.byteLength,
          sensitive: false,
          unsupported: false,
        };
      }
      if (ArrayBuffer.isView(val)) {
        const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        if (u8.byteLength > maxBinaryInlineBytes) {
          return {
            encoded: {
              [TAG]: "typedarray-truncated",
              ctor: val.constructor.name,
              byteLength: u8.byteLength,
              previewBase64: toB64(u8.subarray(0, 128)),
            },
            bytes: u8.byteLength,
            sensitive: false,
            unsupported: true,
          };
        }
        return {
          encoded: {
            [TAG]: "typedarray",
            ctor: val.constructor.name,
            byteLength: u8.byteLength,
            base64: toB64(u8),
          },
          bytes: u8.byteLength,
          sensitive: false,
          unsupported: false,
        };
      }
      if (val instanceof Blob) {
        if (val.size > maxBinaryInlineBytes) {
          const head = new Uint8Array(await val.slice(0, 128).arrayBuffer());
          return {
            encoded: {
              [TAG]: "blob-truncated",
              size: val.size,
              type: val.type || "application/octet-stream",
              previewBase64: toB64(head),
            },
            bytes: val.size,
            sensitive: false,
            unsupported: true,
          };
        }
        const u8 = new Uint8Array(await val.arrayBuffer());
        return {
          encoded: {
            [TAG]: "blob",
            size: val.size,
            type: val.type || "application/octet-stream",
            base64: toB64(u8),
          },
          bytes: val.size,
          sensitive: false,
          unsupported: false,
        };
      }
      if (val instanceof Map) {
        const entries: [unknown, unknown][] = [];
        let bytes = 0;
        let sensitive = false;
        let unsupported = false;
        for (const [k, v] of val.entries()) {
          const ek = await encode(k, seen, depth + 1);
          const ev = await encode(v, seen, depth + 1);
          entries.push([ek.encoded, ev.encoded]);
          bytes += ek.bytes + ev.bytes;
          sensitive = sensitive || ek.sensitive || ev.sensitive;
          unsupported = unsupported || ek.unsupported || ev.unsupported;
        }
        return {
          encoded: { [TAG]: "map", entries },
          bytes,
          sensitive,
          unsupported,
        };
      }
      if (val instanceof Set) {
        const values: unknown[] = [];
        let bytes = 0;
        let sensitive = false;
        let unsupported = false;
        for (const v of val.values()) {
          const ev = await encode(v, seen, depth + 1);
          values.push(ev.encoded);
          bytes += ev.bytes;
          sensitive = sensitive || ev.sensitive;
          unsupported = unsupported || ev.unsupported;
        }
        return {
          encoded: { [TAG]: "set", values },
          bytes,
          sensitive,
          unsupported,
        };
      }
      if (Array.isArray(val)) {
        const items: unknown[] = [];
        let bytes = 0;
        let sensitive = false;
        let unsupported = false;
        for (const item of val) {
          const ei = await encode(item, seen, depth + 1);
          items.push(ei.encoded);
          bytes += ei.bytes;
          sensitive = sensitive || ei.sensitive;
          unsupported = unsupported || ei.unsupported;
        }
        return { encoded: items, bytes, sensitive, unsupported };
      }
      const obj: Record<string, unknown> = {};
      let bytes = 0;
      let sensitive = false;
      let unsupported = false;
      for (const [k, v] of Object.entries(val)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype")
          continue;
        if (sensitiveRe.test(k)) sensitive = true;
        const ev = await encode(v, seen, depth + 1);
        obj[k] = ev.encoded;
        bytes += k.length * 2 + ev.bytes;
        sensitive = sensitive || ev.sensitive;
        unsupported = unsupported || ev.unsupported;
      }
      return { encoded: obj, bytes, sensitive, unsupported };
    };

    const page = await new Promise<PageOpResult<IdBRecordsPage>>((resolve) => {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => {
        req.transaction?.abort();
      };
      req.onerror = () =>
        resolve({
          ok: false,
          errorCode: "EXECUTION_FAILED",
          errorMessage: req.error?.message ?? "Failed to open database.",
        });
      req.onblocked = () =>
        resolve({
          ok: false,
          errorCode: "DATABASE_BLOCKED",
          errorMessage: "Database connection is blocked.",
        });
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve({
            ok: false,
            errorCode: "NOT_FOUND",
            errorMessage: `Object store "${storeName}" not found.`,
          });
          return;
        }
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        let totalCount: number | null = null;
        const countReq = store.count();
        countReq.onsuccess = () => {
          totalCount = countReq.result;
        };

        const rawItems: { key: unknown; value: unknown }[] = [];
        let skipped = 0;
        let advanced = false;
        let hasMore = false;
        const lowerQuery = query.trim().toLowerCase();
        const safeLimit = Math.min(Math.max(limit, 1), 250);
        const maxFilteredScan = 10_000;
        let scanned = 0;

        const finish = async () => {
          db.close();
          const records: IndexedDbRecordItem[] = [];
          for (const item of rawItems) {
            const ek = await encode(item.key, new WeakSet(), 0);
            const ev = await encode(item.value, new WeakSet(), 0);
            records.push({
              key: ek.encoded,
              encodedKey: ek.encoded,
              value: ev.encoded,
              encodedValue: ev.encoded,
              estimatedBytes: ek.bytes + ev.bytes,
              containsSensitiveKeys:
                ev.sensitive ||
                (typeof item.key === "string" && sensitiveRe.test(item.key)),
            });
          }
          resolve({
            ok: true,
            data: {
              dbName,
              storeName,
              totalCount,
              offset,
              limit: safeLimit,
              hasMore,
              records,
            },
          });
        };

        const cursorReq = store.openCursor();
        cursorReq.onerror = () => {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: cursorReq.error?.message ?? "Cursor error.",
          });
        };
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || (lowerQuery && scanned >= maxFilteredScan)) {
            void finish();
            return;
          }
          if (!lowerQuery && offset > 0 && !advanced) {
            advanced = true;
            cursor.advance(offset);
            return;
          }
          scanned += 1;
          let matched = true;
          if (lowerQuery) {
            const keyStr = String(cursor.key).toLowerCase();
            let valStr = "";
            try {
              valStr = JSON.stringify(cursor.value)?.toLowerCase() ?? "";
            } catch {
              valStr = String(cursor.value).toLowerCase();
            }
            matched =
              keyStr.includes(lowerQuery) || valStr.includes(lowerQuery);
          }
          if (matched) {
            if (lowerQuery && skipped < offset) {
              skipped += 1;
            } else if (rawItems.length < safeLimit) {
              rawItems.push({ key: cursor.key, value: cursor.value });
            } else {
              hasMore = true;
              void finish();
              return;
            }
          }
          cursor.continue();
        };
      };
    });
    return page;
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export { pageIdbMutate } from "./indexeddb-mutate";
