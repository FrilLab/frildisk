import type { PageOpResult } from "./types";

export interface ExpectedIdbIndexSchema {
  name: string;
  keyPath: string | readonly string[];
  unique: boolean;
  multiEntry: boolean;
}

export interface PageIdbMutateOptions {
  conflictPolicy?: "skip" | "replace" | "rename";
  expectedVersion?: number;
  expectedKeyPath?: string | readonly string[] | null;
  expectedAutoIncrement?: boolean;
  expectedIndexes?: readonly ExpectedIdbIndexSchema[];
  /** Transfer ID holding chunk-staged external binaries for `binary-ref` restoration. */
  binaryTransferId?: string;
}

/**
 * Stage a bounded 256 KiB chunk of an external IndexedDB binary payload inside the
 * verified page context so multi-megabyte Blobs/ArrayBuffers/TypedArrays restore
 * losslessly without exceeding Chrome IPC payload limits.
 * Self-contained for `chrome.scripting.executeScript({ func })`.
 */
export async function pageIdbStageBinaryChunk(
  expectedOrigin: string,
  transferId: string,
  binaryId: string,
  base64Chunk: string,
  reset = false,
): Promise<PageOpResult<{ stagedBytes: number }>> {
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
    const sym = Symbol.for("__frildisk_idb_stage__");
    const holder = globalThis as Record<
      symbol,
      Map<string, Map<string, Uint8Array[]>> | undefined
    >;
    let transfers = holder[sym];
    if (!transfers) {
      transfers = new Map();
      holder[sym] = transfers;
    }
    let binMap = transfers.get(transferId);
    if (!binMap) {
      binMap = new Map();
      transfers.set(transferId, binMap);
    }
    const chunks = reset ? [] : (binMap.get(binaryId) ?? []);
    const bin = atob(base64Chunk);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
    chunks.push(u8);
    binMap.set(binaryId, chunks);
    let stagedBytes = 0;
    for (const c of chunks) stagedBytes += c.byteLength;
    return { ok: true, data: { stagedBytes } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Deterministically release staged external binary chunks from page memory. */
export async function pageIdbClearStagedBinaries(
  expectedOrigin: string,
  transferId: string,
): Promise<PageOpResult<{ cleared: true }>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const sym = Symbol.for("__frildisk_idb_stage__");
    const holder = globalThis as Record<
      symbol,
      Map<string, Map<string, Uint8Array[]>> | undefined
    >;
    holder[sym]?.delete(transferId);
    return { ok: true, data: { cleared: true } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Lossless IndexedDB mutation with strict tag decoding, full schema verification
 * (DB version, keyPath, autoIncrement, indexes), inline keyPath verification,
 * record-level `skip`/`replace`, and explicit `rename` rejection (NEVER behaves as replace!).
 * Self-contained for `chrome.scripting.executeScript({ func })`.
 */
export async function pageIdbMutate(
  expectedOrigin: string,
  action: "put" | "delete-record" | "clear-store" | "delete-db",
  dbName: string,
  storeName: string,
  encodedKey: unknown,
  encodedValue: unknown,
  options?: PageIdbMutateOptions,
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

    // P0-2: Rename has no safe IndexedDB schema semantics and MUST NEVER fall through to put/replace!
    if (options?.conflictPolicy === "rename") {
      return {
        ok: false,
        errorCode: "UNSUPPORTED_SCOPE",
        errorMessage:
          "Conflict policy 'rename' is unsupported for IndexedDB records and must never overwrite existing keys.",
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

    const sym = Symbol.for("__frildisk_idb_stage__");
    const holder = globalThis as Record<
      symbol,
      Map<string, Map<string, Uint8Array[]>> | undefined
    >;
    const stagedMap = options?.binaryTransferId
      ? holder[sym]?.get(options.binaryTransferId)
      : undefined;

    const resolveStagedBinary = (binaryId: string): Uint8Array => {
      const chunks = stagedMap?.get(binaryId);
      if (!chunks) {
        throw new Error(`Missing staged binary payload "${binaryId}".`);
      }
      let total = 0;
      for (const c of chunks) total += c.byteLength;
      const merged = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      return merged;
    };

    const buildView = (
      kind: "typedarray" | "dataview",
      ctor: string | undefined,
      bytes: Uint8Array,
    ): ArrayBufferView => {
      const buf = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
      if (kind === "dataview") return new DataView(buf);
      const checkAlign = (n: number, name: string) => {
        if (buf.byteLength % n !== 0) {
          throw new Error(
            `${name} byteLength (${buf.byteLength}) not divisible by ${n}.`,
          );
        }
      };
      switch (ctor) {
        case "Int8Array":
          return new Int8Array(buf);
        case "Uint8Array":
          return new Uint8Array(buf);
        case "Uint8ClampedArray":
          return new Uint8ClampedArray(buf);
        case "Int16Array":
          checkAlign(2, "Int16Array");
          return new Int16Array(buf);
        case "Uint16Array":
          checkAlign(2, "Uint16Array");
          return new Uint16Array(buf);
        case "Int32Array":
          checkAlign(4, "Int32Array");
          return new Int32Array(buf);
        case "Uint32Array":
          checkAlign(4, "Uint32Array");
          return new Uint32Array(buf);
        case "Float32Array":
          checkAlign(4, "Float32Array");
          return new Float32Array(buf);
        case "Float64Array":
          checkAlign(8, "Float64Array");
          return new Float64Array(buf);
        case "BigInt64Array":
          checkAlign(8, "BigInt64Array");
          return new BigInt64Array(buf);
        case "BigUint64Array":
          checkAlign(8, "BigUint64Array");
          return new BigUint64Array(buf);
        default:
          throw new Error(
            `Unsupported TypedArray constructor "${String(ctor)}". Refusing silent Uint8Array conversion.`,
          );
      }
    };

    const decodeStrict = (root: unknown): unknown => {
      const idMap = new Map<number, unknown>();
      const register = (o: Record<string, unknown>, inst: unknown) => {
        if (typeof o.id === "number") idMap.set(o.id, inst);
      };

      const walk = (val: unknown): unknown => {
        if (val === null || typeof val !== "object") return val;
        if (Array.isArray(val)) return val.map(walk);
        const o = val as Record<string, unknown>;
        if (TAG in o) {
          const tag = o[TAG];
          if (typeof tag !== "string") {
            throw new Error("Invalid serialization tag type.");
          }
          switch (tag) {
            case "ref": {
              const id = Number(o.id);
              if (!idMap.has(id)) {
                throw new Error(`Unresolved graph reference id=${id}.`);
              }
              return idMap.get(id);
            }
            case "undefined":
              return undefined;
            case "number":
              if (o.v === "NaN") return Number.NaN;
              if (o.v === "Infinity") return Number.POSITIVE_INFINITY;
              if (o.v === "-Infinity") return Number.NEGATIVE_INFINITY;
              if (o.v === "-0") return -0;
              return Number(o.v);
            case "bigint":
              return BigInt(String(o.v));
            case "date": {
              const d = new Date(Number(o.v));
              register(o, d);
              return d;
            }
            case "regexp": {
              const r = new RegExp(
                String(o.source ?? ""),
                String(o.flags ?? ""),
              );
              register(o, r);
              return r;
            }
            case "arraybuffer": {
              const u8 = fromB64(String(o.base64 ?? ""));
              if (
                typeof o.byteLength === "number" &&
                u8.byteLength !== o.byteLength
              ) {
                throw new Error("ArrayBuffer byteLength mismatch.");
              }
              const buf = u8.buffer.slice(
                u8.byteOffset,
                u8.byteOffset + u8.byteLength,
              );
              register(o, buf);
              return buf;
            }
            case "dataview": {
              const u8 = fromB64(String(o.base64 ?? ""));
              if (
                typeof o.byteLength === "number" &&
                u8.byteLength !== o.byteLength
              ) {
                throw new Error("DataView byteLength mismatch.");
              }
              const dv = buildView("dataview", undefined, u8);
              register(o, dv);
              return dv;
            }
            case "typedarray": {
              const u8 = fromB64(String(o.base64 ?? ""));
              if (
                typeof o.byteLength === "number" &&
                u8.byteLength !== o.byteLength
              ) {
                throw new Error("TypedArray byteLength mismatch.");
              }
              const ta = buildView("typedarray", String(o.ctor), u8);
              register(o, ta);
              return ta;
            }
            case "blob": {
              const u8 = fromB64(String(o.base64 ?? ""));
              if (typeof o.size === "number" && u8.byteLength !== o.size) {
                throw new Error("Blob byteLength mismatch.");
              }
              const buf = u8.buffer.slice(
                u8.byteOffset,
                u8.byteOffset + u8.byteLength,
              ) as ArrayBuffer;
              const b = new Blob([buf], {
                type: String(o.type ?? "application/octet-stream"),
              });
              register(o, b);
              return b;
            }
            case "binary-ref": {
              const binaryId = String(o.binaryId ?? "");
              const u8 = resolveStagedBinary(binaryId);
              if (
                typeof o.byteLength === "number" &&
                u8.byteLength !== o.byteLength
              ) {
                throw new Error(
                  `Staged binary "${binaryId}" byteLength mismatch (expected ${o.byteLength}, got ${u8.byteLength}).`,
                );
              }
              const kind = String(o.kind);
              let inst: unknown;
              if (kind === "arraybuffer") {
                inst = u8.buffer.slice(
                  u8.byteOffset,
                  u8.byteOffset + u8.byteLength,
                );
              } else if (kind === "dataview") {
                inst = buildView("dataview", undefined, u8);
              } else if (kind === "typedarray") {
                inst = buildView("typedarray", String(o.ctor), u8);
              } else if (kind === "blob") {
                const buf = u8.buffer.slice(
                  u8.byteOffset,
                  u8.byteOffset + u8.byteLength,
                ) as ArrayBuffer;
                inst = new Blob([buf], {
                  type: String(o.mimeType ?? "application/octet-stream"),
                });
              } else {
                throw new Error(`Unsupported binary-ref kind "${kind}".`);
              }
              register(o, inst);
              return inst;
            }
            case "map": {
              const m = new Map();
              register(o, m);
              if (!Array.isArray(o.entries)) {
                throw new Error("Malformed map entries.");
              }
              for (const [k, v] of o.entries) m.set(walk(k), walk(v));
              return m;
            }
            case "set": {
              const s = new Set();
              register(o, s);
              if (!Array.isArray(o.values)) {
                throw new Error("Malformed set values.");
              }
              for (const v of o.values) s.add(walk(v));
              return s;
            }
            case "array": {
              const arr: unknown[] = [];
              register(o, arr);
              if (!Array.isArray(o.items)) {
                throw new Error("Malformed array items.");
              }
              for (const v of o.items) arr.push(walk(v));
              return arr;
            }
            case "object":
            case "escaped-object": {
              const out: Record<string, unknown> = {};
              register(o, out);
              if (!Array.isArray(o.entries)) {
                throw new Error(`Malformed ${tag} entries.`);
              }
              for (const [k, v] of o.entries as [string, unknown][]) {
                if (
                  k === "__proto__" ||
                  k === "constructor" ||
                  k === "prototype"
                )
                  continue;
                out[k] = walk(v);
              }
              return out;
            }
            default:
              throw new Error(
                `Rejected unknown or non-lossless serialization tag "${tag}".`,
              );
          }
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(o)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype")
            continue;
          out[k] = walk(v);
        }
        return out;
      };

      return walk(root);
    };

    const keysMatch = (a: unknown, b: unknown): boolean => {
      if (Object.is(a, b)) return true;
      if (a instanceof Date && b instanceof Date)
        return a.getTime() === b.getTime();
      if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
        const ua = new Uint8Array(a);
        const ub = new Uint8Array(b);
        if (ua.byteLength !== ub.byteLength) return false;
        for (let i = 0; i < ua.byteLength; i += 1) {
          if (ua[i] !== ub[i]) return false;
        }
        return true;
      }
      if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i += 1) {
          if (!keysMatch(a[i], b[i])) return false;
        }
        return true;
      }
      return false;
    };

    const readInlineKey = (
      val: unknown,
      kp: string | string[],
    ): { ok: boolean; key: unknown } => {
      const readOne = (path: string): { ok: boolean; val: unknown } => {
        let cur: unknown = val;
        for (const seg of path.split(".")) {
          if (cur === null || cur === undefined || typeof cur !== "object") {
            return { ok: false, val: undefined };
          }
          if (!(seg in (cur as Record<string, unknown>))) {
            return { ok: false, val: undefined };
          }
          cur = (cur as Record<string, unknown>)[seg];
        }
        return { ok: true, val: cur };
      };
      if (typeof kp === "string") {
        const r = readOne(kp);
        return { ok: r.ok, key: r.val };
      }
      const arr: unknown[] = [];
      for (const p of kp) {
        const r = readOne(p);
        if (!r.ok) return { ok: false, key: undefined };
        arr.push(r.val);
      }
      return { ok: true, key: arr };
    };

    // Decode & validate BEFORE opening a readwrite transaction!
    let decodedKey: IDBValidKey | undefined;
    let decodedVal: unknown;
    try {
      if (action === "delete-record" || action === "put") {
        decodedKey = decodeStrict(encodedKey) as IDBValidKey;
      }
      if (action === "put") {
        decodedVal = decodeStrict(encodedValue);
      }
    } catch (err) {
      return {
        ok: false,
        errorCode: "MALFORMED_DATA",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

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

        const failSchema = (msg: string) => {
          tx.abort();
          db.close();
          resolve({
            ok: false,
            errorCode: "MALFORMED_DATA",
            errorMessage: msg,
          });
        };

        if (
          options?.expectedKeyPath !== undefined &&
          JSON.stringify(store.keyPath) !==
            JSON.stringify(options.expectedKeyPath)
        ) {
          failSchema(`Object store "${storeName}" keyPath mismatch.`);
          return;
        }
        if (
          options?.expectedAutoIncrement !== undefined &&
          store.autoIncrement !== options.expectedAutoIncrement
        ) {
          failSchema(`Object store "${storeName}" autoIncrement mismatch.`);
          return;
        }
        if (options?.expectedIndexes) {
          for (const exp of options.expectedIndexes) {
            if (!store.indexNames.contains(exp.name)) {
              failSchema(
                `Object store "${storeName}" is missing expected index "${exp.name}".`,
              );
              return;
            }
            const liveIdx = store.index(exp.name);
            if (
              JSON.stringify(liveIdx.keyPath) !== JSON.stringify(exp.keyPath) ||
              liveIdx.unique !== exp.unique ||
              liveIdx.multiEntry !== exp.multiEntry
            ) {
              failSchema(
                `Object store "${storeName}" index "${exp.name}" definition mismatch.`,
              );
              return;
            }
          }
        }

        // Validate inline keyPath against encodedKey before mutating!
        if (action === "put" && store.keyPath !== null) {
          const inline = readInlineKey(
            decodedVal,
            store.keyPath as string | string[],
          );
          if (!inline.ok || !keysMatch(inline.key, decodedKey)) {
            failSchema(
              `Record inline keyPath value does not match declared encodedKey for store "${storeName}".`,
            );
            return;
          }
        }

        let skipped = false;
        try {
          if (action === "clear-store") {
            store.clear();
          } else if (action === "delete-record") {
            store.delete(decodedKey as IDBValidKey);
          } else if (action === "put") {
            const policy = options?.conflictPolicy ?? "replace";
            if (policy === "skip") {
              const checkReq = store.getKey(decodedKey as IDBValidKey);
              checkReq.onsuccess = () => {
                if (checkReq.result !== undefined) {
                  skipped = true;
                  return;
                }
                if (store.keyPath !== null) {
                  store.add(decodedVal);
                } else {
                  store.add(decodedVal, decodedKey as IDBValidKey);
                }
              };
            } else {
              if (store.keyPath !== null) {
                store.put(decodedVal);
              } else {
                store.put(decodedVal, decodedKey as IDBValidKey);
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
