import { sha256HexSync } from "../security/sha256";
import {
  type BackupBinaryRef,
  type BackupExternalBinary,
  base64ToBytes,
  bytesToBase64,
  constructTypedArrayOrDataView,
  DEFAULT_BACKUP_INLINE_BINARY_BYTES,
  type EncodedValue,
  malformedBackupError,
  SC_TAG,
  SUPPORTED_TYPED_ARRAY_CTORS,
  type SupportedTypedArrayCtor,
  validateBackupValueStrict,
} from "./structured-clone-validate";

export {
  type BackupBinaryRef,
  type BackupExternalBinary,
  base64ToBytes,
  bytesToBase64,
  constructTypedArrayOrDataView,
  DEFAULT_BACKUP_INLINE_BINARY_BYTES,
  type EncodedValue,
  extractInlineKeyPathValue,
  idbKeysEqual,
  SC_TAG,
  SUPPORTED_TYPED_ARRAY_CTORS,
  type SupportedTypedArrayCtor,
  validateBackupValueStrict,
} from "./structured-clone-validate";

export type BackupEncodeResult =
  | {
      ok: true;
      encoded: EncodedValue;
      externalBinaries: BackupExternalBinary[];
    }
  | {
      ok: false;
      reason: "unsupported-value-type";
      detail: string;
    };

function isPlainObject(val: object): boolean {
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Losslessly encode a structured-clone value for backup & restoration (v2 STRICT codec).
 * - Preserves cyclic & shared references via deterministic object IDs (`ref`).
 * - Encodes plain objects as `{ __frildisk_sc__: "object", id, entries }` so user keys
 *   named `__frildisk_sc__` never collide with serializer tags.
 * - Offloads binaries > `inlineBinaryLimit` into `externalBinaries` with SHA-256 digests.
 * - Rejects unsupported host objects (never produces lossy preview stubs).
 */
export async function encodeBackupValue(
  value: unknown,
  options?: {
    inlineBinaryLimit?: number;
    binaryIdPrefix?: string;
  },
): Promise<BackupEncodeResult> {
  const inlineLimit =
    options?.inlineBinaryLimit ?? DEFAULT_BACKUP_INLINE_BINARY_BYTES;
  const prefix = options?.binaryIdPrefix ?? "bin";
  const seen = new Map<object, number>();
  let nextObjId = 1;
  let nextBinIdx = 0;
  const externalBinaries: BackupExternalBinary[] = [];

  const emitBinary = (
    id: number,
    kind: BackupBinaryRef["kind"],
    bytes: Uint8Array,
    ctor?: SupportedTypedArrayCtor,
    mimeType?: string,
  ): EncodedValue => {
    const sha256 = sha256HexSync(bytes);
    if (bytes.byteLength > inlineLimit) {
      const binaryId = `${prefix}-${nextBinIdx}`;
      nextBinIdx += 1;
      const ref: BackupBinaryRef = {
        binaryId,
        kind,
        ...(ctor ? { ctor } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        byteLength: bytes.byteLength,
        sha256,
      };
      externalBinaries.push({ ref, bytes });
      return {
        [SC_TAG]: "binary-ref",
        id,
        binaryId,
        kind,
        ...(ctor ? { ctor } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        byteLength: bytes.byteLength,
        sha256,
      };
    }
    if (kind === "arraybuffer") {
      return {
        [SC_TAG]: "arraybuffer",
        id,
        byteLength: bytes.byteLength,
        sha256,
        base64: bytesToBase64(bytes),
      };
    }
    if (kind === "dataview") {
      return {
        [SC_TAG]: "dataview",
        id,
        byteLength: bytes.byteLength,
        sha256,
        base64: bytesToBase64(bytes),
      };
    }
    if (kind === "typedarray" && ctor) {
      return {
        [SC_TAG]: "typedarray",
        id,
        ctor,
        byteLength: bytes.byteLength,
        sha256,
        base64: bytesToBase64(bytes),
      };
    }
    return {
      [SC_TAG]: "blob",
      id,
      size: bytes.byteLength,
      type: mimeType ?? "application/octet-stream",
      sha256,
      base64: bytesToBase64(bytes),
    };
  };

  const walk = async (val: unknown): Promise<EncodedValue> => {
    if (val === undefined) return { [SC_TAG]: "undefined" };
    if (val === null) return null;
    if (typeof val === "boolean" || typeof val === "string") return val;
    if (typeof val === "number") {
      if (Number.isNaN(val)) return { [SC_TAG]: "number", v: "NaN" };
      if (val === Number.POSITIVE_INFINITY)
        return { [SC_TAG]: "number", v: "Infinity" };
      if (val === Number.NEGATIVE_INFINITY)
        return { [SC_TAG]: "number", v: "-Infinity" };
      if (Object.is(val, -0)) return { [SC_TAG]: "number", v: "-0" };
      return val;
    }
    if (typeof val === "bigint") {
      return { [SC_TAG]: "bigint", v: val.toString() };
    }
    if (typeof val !== "object") {
      throw new Error(`Unsupported value type: ${typeof val}`);
    }

    const existingId = seen.get(val);
    if (existingId !== undefined) {
      return { [SC_TAG]: "ref", id: existingId };
    }
    const id = nextObjId;
    nextObjId += 1;
    seen.set(val, id);

    if (val instanceof Date) {
      return { [SC_TAG]: "date", id, v: val.getTime() };
    }
    if (val instanceof RegExp) {
      return { [SC_TAG]: "regexp", id, source: val.source, flags: val.flags };
    }
    if (val instanceof ArrayBuffer) {
      return emitBinary(id, "arraybuffer", new Uint8Array(val));
    }
    if (val instanceof DataView) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      return emitBinary(id, "dataview", bytes);
    }
    if (ArrayBuffer.isView(val)) {
      const ctorName = val.constructor.name;
      if (
        !SUPPORTED_TYPED_ARRAY_CTORS.has(ctorName as SupportedTypedArrayCtor)
      ) {
        throw new Error(`Unsupported ArrayBufferView constructor: ${ctorName}`);
      }
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      return emitBinary(
        id,
        "typedarray",
        bytes,
        ctorName as SupportedTypedArrayCtor,
      );
    }
    if (typeof Blob !== "undefined" && val instanceof Blob) {
      const buf = new Uint8Array(await val.arrayBuffer());
      return emitBinary(
        id,
        "blob",
        buf,
        undefined,
        val.type || "application/octet-stream",
      );
    }
    if (val instanceof Map) {
      const entries: [EncodedValue, EncodedValue][] = [];
      for (const [k, v] of val.entries()) {
        entries.push([await walk(k), await walk(v)]);
      }
      return { [SC_TAG]: "map", id, entries };
    }
    if (val instanceof Set) {
      const values: EncodedValue[] = [];
      for (const v of val.values()) {
        values.push(await walk(v));
      }
      return { [SC_TAG]: "set", id, values };
    }
    if (Array.isArray(val)) {
      const items: EncodedValue[] = [];
      for (let i = 0; i < val.length; i += 1) {
        items.push(await walk(val[i]));
      }
      return { [SC_TAG]: "array", id, items };
    }
    if (!isPlainObject(val)) {
      const ctorName = val.constructor?.name ?? "UnknownObject";
      throw new Error(`Unsupported non-plain object type: ${ctorName}`);
    }

    const entries: [string, EncodedValue][] = [];
    for (const [k, v] of Object.entries(val)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        continue;
      }
      entries.push([k, await walk(v)]);
    }
    return { [SC_TAG]: "object", id, entries };
  };

  try {
    const encoded = await walk(value);
    return { ok: true, encoded, externalBinaries };
  } catch (err) {
    return {
      ok: false,
      reason: "unsupported-value-type",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Strictly decode a lossless backup value, resolving external `binary-ref` entries,
 * verifying exact declared byteLength & SHA-256 digests, preserving cyclic & shared
 * references, and rejecting ANY unknown serialization tags.
 */
export function decodeBackupValue(
  encoded: unknown,
  options?: {
    resolveBinary?: (binaryId: string) => Uint8Array | undefined;
  },
): unknown {
  const precheck = validateBackupValueStrict(encoded);
  if (!precheck.ok) {
    throw precheck.error;
  }

  const idMap = new Map<number, unknown>();
  const register = (obj: Record<string, unknown>, instance: unknown): void => {
    if (typeof obj.id === "number") {
      idMap.set(obj.id, instance);
    }
  };

  const verifyBinaryBytes = (
    bytes: Uint8Array,
    expectedLength: unknown,
    expectedSha256: unknown,
    label: string,
  ): void => {
    if (
      typeof expectedLength === "number" &&
      bytes.byteLength !== expectedLength
    ) {
      throw malformedBackupError(
        `${label} byteLength mismatch: expected ${expectedLength}, got ${bytes.byteLength}.`,
      );
    }
    if (typeof expectedSha256 === "string") {
      const actual = sha256HexSync(bytes);
      if (actual !== expectedSha256.toLowerCase()) {
        throw malformedBackupError(`${label} SHA-256 mismatch.`);
      }
    }
  };

  const decode = (node: unknown): unknown => {
    if (node === null || typeof node !== "object") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => decode(item));
    }
    const obj = node as Record<string, unknown>;
    if (SC_TAG in obj) {
      const tag = String(obj[SC_TAG]);
      switch (tag) {
        case "ref": {
          const id = Number(obj.id);
          if (!idMap.has(id)) {
            throw malformedBackupError(`Unresolved graph reference id=${id}.`);
          }
          return idMap.get(id);
        }
        case "undefined":
          return undefined;
        case "number": {
          if (obj.v === "NaN") return Number.NaN;
          if (obj.v === "Infinity") return Number.POSITIVE_INFINITY;
          if (obj.v === "-Infinity") return Number.NEGATIVE_INFINITY;
          if (obj.v === "-0") return -0;
          return Number(obj.v);
        }
        case "bigint":
          return BigInt(String(obj.v));
        case "date": {
          const d = new Date(Number(obj.v));
          register(obj, d);
          return d;
        }
        case "regexp": {
          const r = new RegExp(
            String(obj.source ?? ""),
            String(obj.flags ?? ""),
          );
          register(obj, r);
          return r;
        }
        case "arraybuffer": {
          const bytes = base64ToBytes(String(obj.base64));
          verifyBinaryBytes(bytes, obj.byteLength, obj.sha256, "ArrayBuffer");
          const buf = bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          );
          register(obj, buf);
          return buf;
        }
        case "dataview": {
          const bytes = base64ToBytes(String(obj.base64));
          verifyBinaryBytes(bytes, obj.byteLength, obj.sha256, "DataView");
          const dv = constructTypedArrayOrDataView(
            "dataview",
            undefined,
            bytes,
          );
          register(obj, dv);
          return dv;
        }
        case "typedarray": {
          const bytes = base64ToBytes(String(obj.base64));
          verifyBinaryBytes(
            bytes,
            obj.byteLength,
            obj.sha256,
            String(obj.ctor),
          );
          const ta = constructTypedArrayOrDataView(
            "typedarray",
            String(obj.ctor),
            bytes,
          );
          register(obj, ta);
          return ta;
        }
        case "blob": {
          const bytes = base64ToBytes(String(obj.base64));
          verifyBinaryBytes(bytes, obj.size, obj.sha256, "Blob");
          const buf = bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ) as ArrayBuffer;
          const b = new Blob([buf], {
            type: String(obj.type ?? "application/octet-stream"),
          });
          register(obj, b);
          return b;
        }
        case "binary-ref": {
          const binaryId = String(obj.binaryId);
          const bytes = options?.resolveBinary?.(binaryId);
          if (!bytes) {
            throw malformedBackupError(
              `Missing external binary payload "${binaryId}".`,
            );
          }
          verifyBinaryBytes(
            bytes,
            obj.byteLength,
            obj.sha256,
            `binary-ref(${binaryId})`,
          );
          const kind = String(obj.kind);
          let instance: unknown;
          if (kind === "arraybuffer") {
            instance = bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            );
          } else if (kind === "dataview") {
            instance = constructTypedArrayOrDataView(
              "dataview",
              undefined,
              bytes,
            );
          } else if (kind === "typedarray") {
            instance = constructTypedArrayOrDataView(
              "typedarray",
              String(obj.ctor),
              bytes,
            );
          } else if (kind === "blob") {
            const buf = bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer;
            instance = new Blob([buf], {
              type: String(obj.mimeType ?? "application/octet-stream"),
            });
          } else {
            throw malformedBackupError(`Unknown binary-ref kind "${kind}".`);
          }
          register(obj, instance);
          return instance;
        }
        case "map": {
          const map = new Map();
          register(obj, map);
          for (const [k, v] of obj.entries as [unknown, unknown][]) {
            map.set(decode(k), decode(v));
          }
          return map;
        }
        case "set": {
          const set = new Set();
          register(obj, set);
          for (const v of obj.values as unknown[]) {
            set.add(decode(v));
          }
          return set;
        }
        case "array": {
          const arr: unknown[] = [];
          register(obj, arr);
          for (const v of obj.items as unknown[]) {
            arr.push(decode(v));
          }
          return arr;
        }
        case "object":
        case "escaped-object": {
          const out: Record<string, unknown> = {};
          register(obj, out);
          for (const [k, v] of obj.entries as [string, unknown][]) {
            if (k === "__proto__" || k === "constructor" || k === "prototype") {
              continue;
            }
            out[k] = decode(v);
          }
          return out;
        }
        default:
          throw malformedBackupError(`Unsupported serialization tag "${tag}".`);
      }
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        continue;
      }
      out[k] = decode(v);
    }
    return out;
  };

  return decode(encoded);
}

/**
 * Strict decode entry point shared with legacy callers; NEVER turns unknown tags
 * into ordinary objects.
 */
export function decodeStructuredValue(encoded: unknown): unknown {
  return decodeBackupValue(encoded);
}
