import type { PageOpResult } from "./types";

export interface IdbExternalBinaryMeta {
  binaryIndex: number;
  kind: "blob" | "arraybuffer" | "typedarray" | "dataview";
  ctor?: string;
  mimeType?: string;
  byteLength: number;
}

export interface IdbBackupRecordEntry {
  keySummary: string;
  encodedKey: unknown;
  encodedValue: unknown;
  estimatedBytes: number;
  externalBinaries: IdbExternalBinaryMeta[];
}

export interface IdbOmittedRecord {
  keySummary: string;
  reason: "sensitive-excluded-by-default" | "unsupported-value-type";
  detail: string;
}

export interface IdbBackupBatchResult {
  records: IdbBackupRecordEntry[];
  omittedRecords: IdbOmittedRecord[];
  hasMore: boolean;
  nextOffset: number;
}

export interface IdbBinaryChunkResult {
  base64: string;
  totalBytes: number;
  done: boolean;
}

/**
 * Lossless IndexedDB backup batch reader (STRICT — never emits preview truncation tags).
 * - Preserves exact types for ALL 11 TypedArrays, DataView, ArrayBuffer, Blob, Date, RegExp, Map, Set, BigInt.
 * - Preserves cyclic & shared references via graph object IDs (`ref`).
 * - Encodes every plain object as `{ __frildisk_sc__: "object", id, entries }` so user keys named
 *   `__frildisk_sc__` never collide with serializer tags.
 * - Offloads binaries > `inlineBinaryThreshold` into `binary-ref` descriptors fetched separately in bounded chunks.
 * Self-contained for `chrome.scripting.executeScript({ func })`.
 */
export async function pageIdbExportRecordsBatch(
  expectedOrigin: string,
  dbName: string,
  storeName: string,
  offset: number,
  limit: number,
  inlineBinaryThreshold = 64 * 1024,
  includeSensitive = false,
): Promise<PageOpResult<IdbBackupBatchResult>> {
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
    const SUPPORTED_TYPED_ARRAYS = new Set([
      "Int8Array",
      "Uint8Array",
      "Uint8ClampedArray",
      "Int16Array",
      "Uint16Array",
      "Int32Array",
      "Uint32Array",
      "Float32Array",
      "Float64Array",
      "BigInt64Array",
      "BigUint64Array",
    ]);
    const sensitiveRe =
      /(token|auth|session|secret|password|passwd|pwd|jwt|bearer|api[_-]?key|credential|cookie|csrf)/i;
    const jwtRe =
      /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;

    const toB64 = (bytes: Uint8Array): string => {
      let bin = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return btoa(bin);
    };

    const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
      return Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    };

    const isPlainObj = (val: object): boolean => {
      const proto = Object.getPrototypeOf(val);
      return proto === Object.prototype || proto === null;
    };

    const encodeLossless = async (
      rootVal: unknown,
    ): Promise<{
      encoded: unknown;
      bytes: number;
      sensitive: boolean;
      externalBinaries: IdbExternalBinaryMeta[];
    }> => {
      const seen = new Map<object, number>();
      let nextId = 1;
      let totalBytes = 0;
      let sensitive = false;
      const externalBinaries: IdbExternalBinaryMeta[] = [];

      const walk = async (val: unknown): Promise<unknown> => {
        if (val === undefined) return { [TAG]: "undefined" };
        if (val === null) return null;
        if (typeof val === "boolean") {
          totalBytes += 4;
          return val;
        }
        if (typeof val === "string") {
          totalBytes += val.length * 2;
          if (jwtRe.test(val)) sensitive = true;
          return val;
        }
        if (typeof val === "number") {
          totalBytes += 8;
          if (Number.isNaN(val)) return { [TAG]: "number", v: "NaN" };
          if (val === Number.POSITIVE_INFINITY)
            return { [TAG]: "number", v: "Infinity" };
          if (val === Number.NEGATIVE_INFINITY)
            return { [TAG]: "number", v: "-Infinity" };
          if (Object.is(val, -0)) return { [TAG]: "number", v: "-0" };
          return val;
        }
        if (typeof val === "bigint") {
          totalBytes += val.toString().length * 2;
          return { [TAG]: "bigint", v: val.toString() };
        }
        if (typeof val !== "object") {
          throw new Error(`Unsupported value type: ${typeof val}`);
        }

        const existingId = seen.get(val);
        if (existingId !== undefined) {
          return { [TAG]: "ref", id: existingId };
        }
        const id = nextId;
        nextId += 1;
        seen.set(val, id);

        if (val instanceof Date) {
          totalBytes += 8;
          return { [TAG]: "date", id, v: val.getTime() };
        }
        if (val instanceof RegExp) {
          totalBytes += val.source.length * 2;
          return { [TAG]: "regexp", id, source: val.source, flags: val.flags };
        }
        if (val instanceof ArrayBuffer) {
          const u8 = new Uint8Array(val);
          totalBytes += u8.byteLength;
          if (u8.byteLength > inlineBinaryThreshold) {
            const binaryIndex = externalBinaries.length;
            externalBinaries.push({
              binaryIndex,
              kind: "arraybuffer",
              byteLength: u8.byteLength,
            });
            return {
              [TAG]: "binary-ref",
              id,
              binaryIndex,
              binaryId: "pending",
              kind: "arraybuffer",
              byteLength: u8.byteLength,
              sha256: "",
            };
          }
          return {
            [TAG]: "arraybuffer",
            id,
            byteLength: u8.byteLength,
            sha256: await sha256Hex(u8),
            base64: toB64(u8),
          };
        }
        if (val instanceof DataView) {
          const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
          totalBytes += u8.byteLength;
          if (u8.byteLength > inlineBinaryThreshold) {
            const binaryIndex = externalBinaries.length;
            externalBinaries.push({
              binaryIndex,
              kind: "dataview",
              byteLength: u8.byteLength,
            });
            return {
              [TAG]: "binary-ref",
              id,
              binaryIndex,
              binaryId: "pending",
              kind: "dataview",
              byteLength: u8.byteLength,
              sha256: "",
            };
          }
          return {
            [TAG]: "dataview",
            id,
            byteLength: u8.byteLength,
            sha256: await sha256Hex(u8),
            base64: toB64(u8),
          };
        }
        if (ArrayBuffer.isView(val)) {
          const ctor = val.constructor.name;
          if (!SUPPORTED_TYPED_ARRAYS.has(ctor)) {
            throw new Error(`Unsupported TypedArray constructor: ${ctor}`);
          }
          const u8 = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
          totalBytes += u8.byteLength;
          if (u8.byteLength > inlineBinaryThreshold) {
            const binaryIndex = externalBinaries.length;
            externalBinaries.push({
              binaryIndex,
              kind: "typedarray",
              ctor,
              byteLength: u8.byteLength,
            });
            return {
              [TAG]: "binary-ref",
              id,
              binaryIndex,
              binaryId: "pending",
              kind: "typedarray",
              ctor,
              byteLength: u8.byteLength,
              sha256: "",
            };
          }
          return {
            [TAG]: "typedarray",
            id,
            ctor,
            byteLength: u8.byteLength,
            sha256: await sha256Hex(u8),
            base64: toB64(u8),
          };
        }
        if (val instanceof Blob) {
          const mimeType = val.type || "application/octet-stream";
          totalBytes += val.size;
          if (val.size > inlineBinaryThreshold) {
            const binaryIndex = externalBinaries.length;
            externalBinaries.push({
              binaryIndex,
              kind: "blob",
              mimeType,
              byteLength: val.size,
            });
            return {
              [TAG]: "binary-ref",
              id,
              binaryIndex,
              binaryId: "pending",
              kind: "blob",
              mimeType,
              byteLength: val.size,
              sha256: "",
            };
          }
          const u8 = new Uint8Array(await val.arrayBuffer());
          return {
            [TAG]: "blob",
            id,
            size: u8.byteLength,
            type: mimeType,
            sha256: await sha256Hex(u8),
            base64: toB64(u8),
          };
        }
        if (val instanceof Map) {
          const entries: [unknown, unknown][] = [];
          for (const [k, v] of val.entries()) {
            if (typeof k === "string" && sensitiveRe.test(k)) sensitive = true;
            entries.push([await walk(k), await walk(v)]);
          }
          return { [TAG]: "map", id, entries };
        }
        if (val instanceof Set) {
          const values: unknown[] = [];
          for (const v of val.values()) {
            values.push(await walk(v));
          }
          return { [TAG]: "set", id, values };
        }
        if (Array.isArray(val)) {
          const items: unknown[] = [];
          for (let i = 0; i < val.length; i += 1) {
            items.push(await walk(val[i]));
          }
          return { [TAG]: "array", id, items };
        }
        if (!isPlainObj(val)) {
          const ctorName = val.constructor?.name ?? "UnknownObject";
          throw new Error(`Unsupported non-plain object: ${ctorName}`);
        }
        const entries: [string, unknown][] = [];
        for (const [k, v] of Object.entries(val)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype")
            continue;
          if (sensitiveRe.test(k)) sensitive = true;
          entries.push([k, await walk(v)]);
        }
        return { [TAG]: "object", id, entries };
      };

      const encoded = await walk(rootVal);
      return { encoded, bytes: totalBytes, sensitive, externalBinaries };
    };

    const safeOffset = Math.max(0, offset);
    const safeLimit = Math.min(Math.max(limit, 1), 100);

    return await new Promise<PageOpResult<IdbBackupBatchResult>>((resolve) => {
      const openReq = indexedDB.open(dbName);
      openReq.onupgradeneeded = () => openReq.transaction?.abort();
      openReq.onerror = () =>
        resolve({
          ok: false,
          errorCode: "EXECUTION_FAILED",
          errorMessage: openReq.error?.message ?? "Failed to open DB.",
        });
      openReq.onblocked = () =>
        resolve({
          ok: false,
          errorCode: "DATABASE_BLOCKED",
          errorMessage: "Database open blocked.",
        });
      openReq.onsuccess = () => {
        const db = openReq.result;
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
        const rawItems: { key: IDBValidKey; value: unknown }[] = [];
        let advanced = false;
        let hasMore = false;

        const finish = async () => {
          db.close();
          const records: IdbBackupRecordEntry[] = [];
          const omittedRecords: IdbOmittedRecord[] = [];
          for (const item of rawItems) {
            const keySummary =
              item.key instanceof Date
                ? item.key.toISOString()
                : item.key instanceof ArrayBuffer
                  ? `ArrayBuffer(${item.key.byteLength}B)`
                  : String(item.key);
            try {
              const kEnc = await encodeLossless(item.key);
              const vEnc = await encodeLossless(item.value);
              if (!includeSensitive && (kEnc.sensitive || vEnc.sensitive)) {
                omittedRecords.push({
                  keySummary,
                  reason: "sensitive-excluded-by-default",
                  detail:
                    "IndexedDB record contains sensitive keys/tokens and is excluded by default.",
                });
                continue;
              }
              if (kEnc.externalBinaries.length > 0) {
                omittedRecords.push({
                  keySummary,
                  reason: "unsupported-value-type",
                  detail: "Binary key exceeds inline backup key size limit.",
                });
                continue;
              }
              records.push({
                keySummary,
                encodedKey: kEnc.encoded,
                encodedValue: vEnc.encoded,
                estimatedBytes: kEnc.bytes + vEnc.bytes,
                externalBinaries: vEnc.externalBinaries,
              });
            } catch (err) {
              omittedRecords.push({
                keySummary,
                reason: "unsupported-value-type",
                detail: err instanceof Error ? err.message : String(err),
              });
            }
          }
          resolve({
            ok: true,
            data: {
              records,
              omittedRecords,
              hasMore,
              nextOffset: safeOffset + rawItems.length,
            },
          });
        };

        const cursorReq = store.openCursor();
        cursorReq.onerror = () => {
          db.close();
          resolve({
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: cursorReq.error?.message ?? "Cursor read failed.",
          });
        };
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            void finish();
            return;
          }
          if (!advanced && safeOffset > 0) {
            advanced = true;
            cursor.advance(safeOffset);
            return;
          }
          if (rawItems.length >= safeLimit) {
            hasMore = true;
            void finish();
            return;
          }
          rawItems.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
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

/**
 * Stream a bounded chunk of an external binary value (Blob / ArrayBuffer / TypedArray / DataView)
 * from a specific IndexedDB record so multi-megabyte values are exported losslessly without
 * loading entire Blobs or exceeding Chrome IPC message caps.
 * Self-contained for `chrome.scripting.executeScript({ func })`.
 */
export async function pageIdbReadBinaryChunk(
  expectedOrigin: string,
  dbName: string,
  storeName: string,
  encodedKey: unknown,
  targetBinaryIndex: number,
  chunkOffset: number,
  chunkLength: number,
  inlineBinaryThreshold = 64 * 1024,
): Promise<PageOpResult<IdbBinaryChunkResult>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }

    const TAG = "__frildisk_sc__";
    const fromB64 = (b64: string): Uint8Array => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
      return u8;
    };
    const toB64 = (bytes: Uint8Array): string => {
      let bin = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return btoa(bin);
    };

    const idMap = new Map<number, unknown>();
    const decodeKey = (node: unknown): unknown => {
      if (node === null || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map(decodeKey);
      const o = node as Record<string, unknown>;
      if (TAG in o) {
        const tag = String(o[TAG]);
        if (tag === "ref") return idMap.get(Number(o.id));
        if (tag === "date") {
          const d = new Date(Number(o.v));
          if (typeof o.id === "number") idMap.set(o.id, d);
          return d;
        }
        if (tag === "arraybuffer") {
          const u8 = fromB64(String(o.base64 ?? ""));
          const b = u8.buffer.slice(
            u8.byteOffset,
            u8.byteOffset + u8.byteLength,
          );
          if (typeof o.id === "number") idMap.set(o.id, b);
          return b;
        }
        if (tag === "array") {
          const arr: unknown[] = [];
          if (typeof o.id === "number") idMap.set(o.id, arr);
          for (const it of o.items as unknown[]) arr.push(decodeKey(it));
          return arr;
        }
      }
      return node;
    };

    const decodedKey = decodeKey(encodedKey) as IDBValidKey;

    const recordValue = await new Promise<unknown>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onupgradeneeded = () => req.transaction?.abort();
      req.onerror = () => reject(req.error ?? new Error("DB open failed"));
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          reject(new Error(`Store "${storeName}" not found`));
          return;
        }
        const tx = db.transaction(storeName, "readonly");
        const getReq = tx.objectStore(storeName).get(decodedKey);
        getReq.onerror = () => {
          db.close();
          reject(getReq.error ?? new Error("Record get failed"));
        };
        getReq.onsuccess = () => {
          const val = getReq.result;
          db.close();
          resolve(val);
        };
      };
    });

    // Deterministically walk in identical DFS order to locate targetBinaryIndex
    const seen = new Set<object>();
    let foundIndex = 0;

    const findBinary = (
      val: unknown,
    ): Blob | ArrayBuffer | ArrayBufferView | null => {
      if (val === null || typeof val !== "object") return null;
      if (seen.has(val)) return null;
      seen.add(val);

      if (val instanceof ArrayBuffer) {
        if (val.byteLength > inlineBinaryThreshold) {
          if (foundIndex === targetBinaryIndex) return val;
          foundIndex += 1;
        }
        return null;
      }
      if (ArrayBuffer.isView(val)) {
        if (val.byteLength > inlineBinaryThreshold) {
          if (foundIndex === targetBinaryIndex) return val;
          foundIndex += 1;
        }
        return null;
      }
      if (val instanceof Blob) {
        if (val.size > inlineBinaryThreshold) {
          if (foundIndex === targetBinaryIndex) return val;
          foundIndex += 1;
        }
        return null;
      }
      if (val instanceof Date || val instanceof RegExp) return null;
      if (val instanceof Map) {
        for (const [k, v] of val.entries()) {
          const hitK = findBinary(k);
          if (hitK) return hitK;
          const hitV = findBinary(v);
          if (hitV) return hitV;
        }
        return null;
      }
      if (val instanceof Set) {
        for (const v of val.values()) {
          const hit = findBinary(v);
          if (hit) return hit;
        }
        return null;
      }
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i += 1) {
          const hit = findBinary(val[i]);
          if (hit) return hit;
        }
        return null;
      }
      for (const [k, v] of Object.entries(val)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype")
          continue;
        const hit = findBinary(v);
        if (hit) return hit;
      }
      return null;
    };

    const targetObj = findBinary(recordValue);
    if (!targetObj) {
      return {
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: `External binary index ${targetBinaryIndex} not found in record (may have changed during export).`,
      };
    }

    const safeOffset = Math.max(0, chunkOffset);
    const safeLen = Math.min(Math.max(chunkLength, 1), 256 * 1024);

    let totalBytes = 0;
    let sliceBytes: Uint8Array;
    if (targetObj instanceof Blob) {
      totalBytes = targetObj.size;
      const end = Math.min(totalBytes, safeOffset + safeLen);
      sliceBytes = new Uint8Array(
        await targetObj.slice(safeOffset, end).arrayBuffer(),
      );
    } else if (targetObj instanceof ArrayBuffer) {
      totalBytes = targetObj.byteLength;
      const end = Math.min(totalBytes, safeOffset + safeLen);
      sliceBytes = new Uint8Array(
        targetObj,
        safeOffset,
        Math.max(0, end - safeOffset),
      );
    } else {
      const view = targetObj as ArrayBufferView;
      totalBytes = view.byteLength;
      const end = Math.min(totalBytes, safeOffset + safeLen);
      sliceBytes = new Uint8Array(
        view.buffer,
        view.byteOffset + safeOffset,
        Math.max(0, end - safeOffset),
      );
    }

    const done = safeOffset + sliceBytes.byteLength >= totalBytes;
    return {
      ok: true,
      data: {
        base64: toB64(sliceBytes),
        totalBytes,
        done,
      },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
