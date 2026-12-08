import type { PageOpResult } from "./types";

/**
 * IndexedDB mutation with schema version verification, keyPath validation, and
 * record-level conflict handling (`skip` never overwrites existing records!).
 * Self-contained for `chrome.scripting.executeScript({ func })`.
 */
export async function pageIdbMutate(
  expectedOrigin: string,
  action: "put" | "delete-record" | "clear-store" | "delete-db",
  dbName: string,
  storeName: string,
  encodedKey: unknown,
  encodedValue: unknown,
  options?: {
    conflictPolicy?: "skip" | "replace" | "rename";
    expectedVersion?: number;
    expectedKeyPath?: string | readonly string[] | null;
  },
): Promise<PageOpResult<{ ok: true; skipped?: boolean }>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    if (window.top !== window) {
      return {
        ok: false,
        errorCode: "AMBIGUOUS_PARTITION",
        errorMessage: "Blocked outside top-level document.",
      };
    }

    if (action === "delete-db") {
      return await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase(dbName);
        req.onsuccess = () => resolve({ ok: true, data: { ok: true } });
        req.onerror = () =>
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: req.error?.message ?? "Failed to delete database.",
          });
        req.onblocked = () =>
          resolve({
            ok: false,
            errorCode: "DATABASE_BLOCKED",
            errorMessage: "Database deletion blocked by an active connection.",
          });
      });
    }

    const TAG = "__frildisk_sc__";
    const fromB64 = (b64: string): Uint8Array => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
      return u8;
    };
    const decode = (val: unknown): unknown => {
      if (val === null || typeof val !== "object") return val;
      if (Array.isArray(val)) return val.map(decode);
      const o = val as Record<string, unknown>;
      if (typeof o[TAG] === "string") {
        switch (o[TAG]) {
          case "undefined":
            return undefined;
          case "number":
            if (o.v === "NaN") return Number.NaN;
            if (o.v === "Infinity") return Number.POSITIVE_INFINITY;
            if (o.v === "-Infinity") return Number.NEGATIVE_INFINITY;
            return Number(o.v);
          case "bigint":
            return BigInt(String(o.v));
          case "date":
            return new Date(Number(o.v));
          case "regexp":
            return new RegExp(String(o.source ?? ""), String(o.flags ?? ""));
          case "arraybuffer": {
            const u8 = fromB64(String(o.base64 ?? ""));
            return u8.buffer.slice(
              u8.byteOffset,
              u8.byteOffset + u8.byteLength,
            );
          }
          case "typedarray": {
            const u8 = fromB64(String(o.base64 ?? ""));
            const buf = u8.buffer.slice(
              u8.byteOffset,
              u8.byteOffset + u8.byteLength,
            );
            switch (String(o.ctor ?? "Uint8Array")) {
              case "Int8Array":
                return new Int8Array(buf);
              case "Int16Array":
                return new Int16Array(buf);
              case "Uint16Array":
                return new Uint16Array(buf);
              case "Int32Array":
                return new Int32Array(buf);
              case "Uint32Array":
                return new Uint32Array(buf);
              case "Float32Array":
                return new Float32Array(buf);
              case "Float64Array":
                return new Float64Array(buf);
              default:
                return new Uint8Array(buf);
            }
          }
          case "blob": {
            const u8 = fromB64(String(o.base64 ?? ""));
            const buf = u8.buffer.slice(
              u8.byteOffset,
              u8.byteOffset + u8.byteLength,
            ) as ArrayBuffer;
            return new Blob([buf], {
              type: String(o.type ?? "application/octet-stream"),
            });
          }
          case "map": {
            const m = new Map();
            if (Array.isArray(o.entries)) {
              for (const [k, v] of o.entries) m.set(decode(k), decode(v));
            }
            return m;
          }
          case "set": {
            const s = new Set();
            if (Array.isArray(o.values)) {
              for (const v of o.values) s.add(decode(v));
            }
            return s;
          }
          default:
            return val;
        }
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(o)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype")
          continue;
        out[k] = decode(v);
      }
      return out;
    };

    const dbs = await indexedDB.databases();
    const dbMeta = dbs.find((d) => d.name === dbName);
    if (!dbMeta) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: `Database "${dbName}" does not exist (refusing to silently create incompatible schema).`,
      };
    }
    if (
      options?.expectedVersion !== undefined &&
      dbMeta.version !== undefined &&
      dbMeta.version !== options.expectedVersion
    ) {
      return {
        ok: false,
        errorCode: "MALFORMED_DATA",
        errorMessage: `Database "${dbName}" version mismatch (expected v${options.expectedVersion}, found v${dbMeta.version}).`,
      };
    }

    return await new Promise((resolve) => {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => req.transaction?.abort();
      req.onerror = () =>
        resolve({
          ok: false,
          errorCode: "EXECUTION_FAILED",
          errorMessage: req.error?.message ?? "Open failed.",
        });
      req.onblocked = () =>
        resolve({
          ok: false,
          errorCode: "DATABASE_BLOCKED",
          errorMessage: "Database blocked.",
        });
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          resolve({
            ok: false,
            errorCode: "NOT_FOUND",
            errorMessage: `Store "${storeName}" not found.`,
          });
          return;
        }
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);

        if (
          options?.expectedKeyPath !== undefined &&
          JSON.stringify(store.keyPath) !==
            JSON.stringify(options.expectedKeyPath)
        ) {
          tx.abort();
          db.close();
          resolve({
            ok: false,
            errorCode: "MALFORMED_DATA",
            errorMessage: `Object store "${storeName}" keyPath mismatch.`,
          });
          return;
        }

        let skipped = false;
        try {
          if (action === "clear-store") {
            store.clear();
          } else if (action === "delete-record") {
            store.delete(decode(encodedKey) as IDBValidKey);
          } else if (action === "put") {
            const decodedKey = decode(encodedKey) as IDBValidKey;
            const decodedVal = decode(encodedValue);
            const policy = options?.conflictPolicy ?? "replace";

            if (policy === "skip") {
              const checkReq = store.getKey(decodedKey);
              checkReq.onsuccess = () => {
                if (checkReq.result !== undefined) {
                  skipped = true;
                  return;
                }
                if (store.keyPath !== null) {
                  store.add(decodedVal);
                } else {
                  store.add(decodedVal, decodedKey);
                }
              };
            } else {
              if (store.keyPath !== null) {
                store.put(decodedVal);
              } else {
                store.put(decodedVal, decodedKey);
              }
            }
          }
        } catch (err) {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        tx.oncomplete = () => {
          db.close();
          resolve({
            ok: true,
            data: { ok: true, ...(skipped ? { skipped: true } : {}) },
          });
        };
        tx.onabort = () => {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: tx.error?.message ?? "Transaction aborted.",
          });
        };
      };
    });
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
