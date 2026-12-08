import type { StorageError } from "./types";

export const SC_TAG = "__frildisk_sc__";
export const DEFAULT_BACKUP_INLINE_BINARY_BYTES = 64 * 1024;

export const SUPPORTED_TYPED_ARRAY_CTORS = new Set([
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
] as const);

export type SupportedTypedArrayCtor =
  | "Int8Array"
  | "Uint8Array"
  | "Uint8ClampedArray"
  | "Int16Array"
  | "Uint16Array"
  | "Int32Array"
  | "Uint32Array"
  | "Float32Array"
  | "Float64Array"
  | "BigInt64Array"
  | "BigUint64Array";

export interface BackupBinaryRef {
  readonly binaryId: string;
  readonly kind: "blob" | "arraybuffer" | "typedarray" | "dataview";
  readonly ctor?: SupportedTypedArrayCtor;
  readonly mimeType?: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface BackupExternalBinary {
  readonly ref: BackupBinaryRef;
  readonly bytes: Uint8Array;
}

export type EncodedValue =
  | null
  | boolean
  | number
  | string
  | EncodedValue[]
  | { [key: string]: EncodedValue };

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function malformedBackupError(message: string): StorageError {
  return {
    code: "MALFORMED_DATA",
    message,
    recoverable: false,
  };
}

export function constructTypedArrayOrDataView(
  kind: "typedarray" | "dataview",
  ctor: string | undefined,
  bytes: Uint8Array,
): ArrayBufferView {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
  if (kind === "dataview") {
    return new DataView(buf);
  }
  const checkAlign = (elemSize: number, name: string) => {
    if (buf.byteLength % elemSize !== 0) {
      throw malformedBackupError(
        `TypedArray ${name} byteLength (${buf.byteLength}) is not aligned to ${elemSize} bytes.`,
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
      throw malformedBackupError(
        `Unsupported or unknown TypedArray constructor "${String(ctor)}". Refusing silent Uint8Array fallback.`,
      );
  }
}

const VALID_BACKUP_TAGS = new Set([
  "undefined",
  "number",
  "bigint",
  "date",
  "regexp",
  "arraybuffer",
  "typedarray",
  "dataview",
  "blob",
  "binary-ref",
  "map",
  "set",
  "array",
  "object",
  "escaped-object",
  "ref",
]);

/**
 * Validate a serialized backup value strictly BEFORE any mutation is attempted.
 * Rejects preview tags (`blob-truncated`, `arraybuffer-truncated`, `typedarray-truncated`,
 * `truncated-depth`, `circular`, `unsupported`), unknown tags, unknown TypedArray ctors,
 * and malformed binary descriptors.
 */
export function validateBackupValueStrict(
  encoded: unknown,
  outBinaryRefs?: BackupBinaryRef[],
): { ok: true } | { ok: false; error: StorageError } {
  const seenIds = new Set<number>();

  const check = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) check(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (SC_TAG in obj) {
      const tag = obj[SC_TAG];
      if (typeof tag !== "string" || !VALID_BACKUP_TAGS.has(tag)) {
        throw malformedBackupError(
          `Rejected unknown or non-lossless serialization tag "${String(tag)}". Preview representations cannot be restored.`,
        );
      }
      if (typeof obj.id === "number" && tag !== "ref") {
        seenIds.add(obj.id);
      }
      switch (tag) {
        case "ref":
          if (
            typeof obj.id !== "number" ||
            !Number.isInteger(obj.id) ||
            !seenIds.has(obj.id)
          ) {
            throw malformedBackupError(
              `Invalid or forward graph reference id=${String(obj.id)}.`,
            );
          }
          return;
        case "undefined":
        case "number":
        case "bigint":
        case "date":
        case "regexp":
          return;
        case "arraybuffer":
        case "dataview": {
          if (typeof obj.base64 !== "string") {
            throw malformedBackupError(`Missing base64 payload for ${tag}.`);
          }
          if (
            obj.byteLength !== undefined &&
            (typeof obj.byteLength !== "number" || obj.byteLength < 0)
          ) {
            throw malformedBackupError(`Invalid byteLength for ${tag}.`);
          }
          return;
        }
        case "typedarray": {
          if (
            typeof obj.ctor !== "string" ||
            !SUPPORTED_TYPED_ARRAY_CTORS.has(
              obj.ctor as SupportedTypedArrayCtor,
            )
          ) {
            throw malformedBackupError(
              `Unsupported TypedArray constructor "${String(obj.ctor)}".`,
            );
          }
          if (typeof obj.base64 !== "string") {
            throw malformedBackupError(
              "Missing base64 payload for typedarray.",
            );
          }
          return;
        }
        case "blob": {
          if (typeof obj.base64 !== "string") {
            throw malformedBackupError("Missing base64 payload for blob.");
          }
          return;
        }
        case "binary-ref": {
          const kind = obj.kind;
          if (
            kind !== "blob" &&
            kind !== "arraybuffer" &&
            kind !== "typedarray" &&
            kind !== "dataview"
          ) {
            throw malformedBackupError(
              `Invalid binary-ref kind "${String(kind)}".`,
            );
          }
          if (
            kind === "typedarray" &&
            (typeof obj.ctor !== "string" ||
              !SUPPORTED_TYPED_ARRAY_CTORS.has(
                obj.ctor as SupportedTypedArrayCtor,
              ))
          ) {
            throw malformedBackupError(
              `Unsupported binary-ref TypedArray constructor "${String(obj.ctor)}".`,
            );
          }
          if (
            typeof obj.binaryId !== "string" ||
            obj.binaryId.length === 0 ||
            typeof obj.byteLength !== "number" ||
            obj.byteLength < 0 ||
            typeof obj.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/i.test(obj.sha256)
          ) {
            throw malformedBackupError(
              "Invalid binary-ref descriptor (id/byteLength/sha256).",
            );
          }
          outBinaryRefs?.push({
            binaryId: obj.binaryId,
            kind,
            ...(kind === "typedarray"
              ? { ctor: obj.ctor as SupportedTypedArrayCtor }
              : {}),
            ...(typeof obj.mimeType === "string"
              ? { mimeType: obj.mimeType }
              : {}),
            byteLength: obj.byteLength,
            sha256: obj.sha256.toLowerCase(),
          });
          return;
        }
        case "map": {
          if (!Array.isArray(obj.entries)) {
            throw malformedBackupError("Malformed map entries.");
          }
          for (const pair of obj.entries) {
            if (!Array.isArray(pair) || pair.length !== 2) {
              throw malformedBackupError("Malformed map entry tuple.");
            }
            check(pair[0]);
            check(pair[1]);
          }
          return;
        }
        case "set": {
          if (!Array.isArray(obj.values)) {
            throw malformedBackupError("Malformed set values.");
          }
          for (const v of obj.values) check(v);
          return;
        }
        case "array": {
          if (!Array.isArray(obj.items)) {
            throw malformedBackupError("Malformed array items.");
          }
          for (const v of obj.items) check(v);
          return;
        }
        case "object":
        case "escaped-object": {
          if (!Array.isArray(obj.entries)) {
            throw malformedBackupError(`Malformed ${tag} entries.`);
          }
          for (const pair of obj.entries) {
            if (
              !Array.isArray(pair) ||
              pair.length !== 2 ||
              typeof pair[0] !== "string"
            ) {
              throw malformedBackupError(`Malformed ${tag} entry.`);
            }
            check(pair[1]);
          }
          return;
        }
      }
    }

    for (const v of Object.values(obj)) {
      check(v);
    }
  };

  try {
    check(encoded);
    return { ok: true };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      return { ok: false, error: err as StorageError };
    }
    return {
      ok: false,
      error: malformedBackupError(
        err instanceof Error ? err.message : String(err),
      ),
    };
  }
}

/** Extract inline keyPath value from a decoded object (supports single & compound keyPaths). */
export function extractInlineKeyPathValue(
  value: unknown,
  keyPath: string | readonly string[],
): { found: boolean; key: unknown } {
  const resolveSingle = (path: string): { found: boolean; val: unknown } => {
    const parts = path.split(".");
    let cur: unknown = value;
    for (const part of parts) {
      if (cur === null || cur === undefined || typeof cur !== "object") {
        return { found: false, val: undefined };
      }
      if (!(part in (cur as Record<string, unknown>))) {
        return { found: false, val: undefined };
      }
      cur = (cur as Record<string, unknown>)[part];
    }
    return { found: true, val: cur };
  };

  if (typeof keyPath === "string") {
    const res = resolveSingle(keyPath);
    return { found: res.found, key: res.val };
  }
  const compound: unknown[] = [];
  for (const kp of keyPath) {
    const res = resolveSingle(kp);
    if (!res.found) return { found: false, key: undefined };
    compound.push(res.val);
  }
  return { found: true, key: compound };
}

/** Compare two IndexedDB keys strictly (supports number, string, Date, binary, Array). */
export function idbKeysEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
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
      if (!idbKeysEqual(a[i], b[i])) return false;
    }
    return true;
  }
  return false;
}
