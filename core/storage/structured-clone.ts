/**
 * Structured-clone aware serialization for IndexedDB inspection and Snapshots.
 * Preserves Date, RegExp, Map, Set, BigInt, ArrayBuffer, TypedArrays, Blob,
 * undefined, NaN, Infinity, and circular references without assuming values
 * are plain JSON.
 */

const TAG = "__frildisk_sc__";
const MAX_INLINE_BINARY_BYTES = 1024 * 1024; // 1 MiB per single inline value during preview/snapshot

export type EncodedValue =
  | null
  | boolean
  | number
  | string
  | EncodedValue[]
  | { [key: string]: EncodedValue };

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function encodeStructuredValue(
  value: unknown,
  options?: { maxBinaryBytes?: number; seen?: WeakSet<object>; depth?: number },
): Promise<EncodedValue> {
  const maxBinary = options?.maxBinaryBytes ?? MAX_INLINE_BINARY_BYTES;
  const seen = options?.seen ?? new WeakSet<object>();
  const depth = options?.depth ?? 0;

  if (depth > 32) {
    return { [TAG]: "truncated-depth" };
  }

  if (value === undefined) return { [TAG]: "undefined" };
  if (value === null) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [TAG]: "number", v: "NaN" };
    if (value === Number.POSITIVE_INFINITY)
      return { [TAG]: "number", v: "Infinity" };
    if (value === Number.NEGATIVE_INFINITY)
      return { [TAG]: "number", v: "-Infinity" };
    if (Object.is(value, -0)) return { [TAG]: "number", v: "-0" };
    return value;
  }
  if (typeof value === "bigint") {
    return { [TAG]: "bigint", v: value.toString() };
  }
  if (typeof value !== "object") {
    return { [TAG]: "unsupported", type: typeof value };
  }

  if (seen.has(value)) {
    return { [TAG]: "circular" };
  }
  seen.add(value);

  if (value instanceof Date) {
    return { [TAG]: "date", v: value.getTime() };
  }
  if (value instanceof RegExp) {
    return { [TAG]: "regexp", source: value.source, flags: value.flags };
  }
  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value);
    if (bytes.byteLength > maxBinary) {
      return {
        [TAG]: "arraybuffer-truncated",
        byteLength: bytes.byteLength,
        previewBase64: bytesToBase64(
          bytes.subarray(0, Math.min(256, bytes.byteLength)),
        ),
      };
    }
    return {
      [TAG]: "arraybuffer",
      byteLength: bytes.byteLength,
      base64: bytesToBase64(bytes),
    };
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    );
    const ctor = value.constructor.name;
    if (bytes.byteLength > maxBinary) {
      return {
        [TAG]: "typedarray-truncated",
        ctor,
        byteLength: bytes.byteLength,
        previewBase64: bytesToBase64(
          bytes.subarray(0, Math.min(256, bytes.byteLength)),
        ),
      };
    }
    return {
      [TAG]: "typedarray",
      ctor,
      byteLength: bytes.byteLength,
      base64: bytesToBase64(bytes),
    };
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    const size = value.size;
    const mime = value.type || "application/octet-stream";
    if (size > maxBinary) {
      const head = new Uint8Array(
        await value.slice(0, Math.min(256, size)).arrayBuffer(),
      );
      return {
        [TAG]: "blob-truncated",
        size,
        type: mime,
        previewBase64: bytesToBase64(head),
      };
    }
    const buf = new Uint8Array(await value.arrayBuffer());
    return {
      [TAG]: "blob",
      size,
      type: mime,
      base64: bytesToBase64(buf),
    };
  }
  if (value instanceof Map) {
    const entries: [EncodedValue, EncodedValue][] = [];
    for (const [k, v] of value.entries()) {
      entries.push([
        await encodeStructuredValue(k, {
          maxBinaryBytes: maxBinary,
          seen,
          depth: depth + 1,
        }),
        await encodeStructuredValue(v, {
          maxBinaryBytes: maxBinary,
          seen,
          depth: depth + 1,
        }),
      ]);
    }
    return { [TAG]: "map", entries };
  }
  if (value instanceof Set) {
    const values: EncodedValue[] = [];
    for (const v of value.values()) {
      values.push(
        await encodeStructuredValue(v, {
          maxBinaryBytes: maxBinary,
          seen,
          depth: depth + 1,
        }),
      );
    }
    return { [TAG]: "set", values };
  }
  if (Array.isArray(value)) {
    const out: EncodedValue[] = [];
    for (const item of value) {
      out.push(
        await encodeStructuredValue(item, {
          maxBinaryBytes: maxBinary,
          seen,
          depth: depth + 1,
        }),
      );
    }
    return out;
  }

  const record: Record<string, EncodedValue> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      continue;
    }
    record[k] = await encodeStructuredValue(v, {
      maxBinaryBytes: maxBinary,
      seen,
      depth: depth + 1,
    });
  }
  return record;
}

export function decodeStructuredValue(encoded: unknown): unknown {
  if (encoded === null || typeof encoded !== "object") {
    return encoded;
  }
  if (Array.isArray(encoded)) {
    return encoded.map((item) => decodeStructuredValue(item));
  }
  const obj = encoded as Record<string, unknown>;
  const tag = obj[TAG];
  if (typeof tag === "string") {
    switch (tag) {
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
      case "date":
        return new Date(Number(obj.v));
      case "regexp":
        return new RegExp(String(obj.source ?? ""), String(obj.flags ?? ""));
      case "arraybuffer": {
        const bytes = base64ToBytes(String(obj.base64 ?? ""));
        return bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
      }
      case "typedarray": {
        const bytes = base64ToBytes(String(obj.base64 ?? ""));
        const ctor = String(obj.ctor ?? "Uint8Array");
        const buf = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
        switch (ctor) {
          case "Int8Array":
            return new Int8Array(buf);
          case "Uint8ClampedArray":
            return new Uint8ClampedArray(buf);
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
        const bytes = base64ToBytes(String(obj.base64 ?? ""));
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
        return new Blob([buffer], {
          type: String(obj.type ?? "application/octet-stream"),
        });
      }
      case "map": {
        const map = new Map();
        const entries = Array.isArray(obj.entries) ? obj.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2) {
            map.set(
              decodeStructuredValue(pair[0]),
              decodeStructuredValue(pair[1]),
            );
          }
        }
        return map;
      }
      case "set": {
        const set = new Set();
        const values = Array.isArray(obj.values) ? obj.values : [];
        for (const v of values) {
          set.add(decodeStructuredValue(v));
        }
        return set;
      }
      default:
        return encoded;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      continue;
    }
    out[k] = decodeStructuredValue(v);
  }
  return out;
}

/** Estimate logical byte size of a structured-clone value safely without crashing. */
export function estimateStructuredValueBytes(
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): number {
  if (depth > 20 || value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length * 2;
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (typeof value === "bigint") return value.toString().length * 2;
  if (typeof value !== "object") return 0;
  if (seen.has(value)) return 0;
  seen.add(value);

  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.size;
  if (value instanceof Date) return 8;
  if (value instanceof RegExp)
    return (value.source.length + value.flags.length) * 2;
  if (value instanceof Map) {
    let total = 0;
    for (const [k, v] of value.entries()) {
      total +=
        estimateStructuredValueBytes(k, seen, depth + 1) +
        estimateStructuredValueBytes(v, seen, depth + 1);
    }
    return total;
  }
  if (value instanceof Set) {
    let total = 0;
    for (const v of value.values()) {
      total += estimateStructuredValueBytes(v, seen, depth + 1);
    }
    return total;
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) {
      total += estimateStructuredValueBytes(item, seen, depth + 1);
    }
    return total;
  }
  let total = 0;
  for (const [k, v] of Object.entries(value)) {
    total += k.length * 2 + estimateStructuredValueBytes(v, seen, depth + 1);
  }
  return total;
}
