import { bytesToBase64, type EncodedValue, SC_TAG } from "./structured-clone";

const MAX_INLINE_PREVIEW_BYTES = 1024 * 1024;

/**
 * Bounded inspection preview encoder (read-only UI previews ONLY — NEVER for backup/restore).
 * May emit `*-truncated`, `truncated-depth`, or `circular` tokens that the lossless backup
 * decoder explicitly rejects.
 */
export async function encodeStructuredValue(
  value: unknown,
  options?: { maxBinaryBytes?: number; seen?: WeakSet<object>; depth?: number },
): Promise<EncodedValue> {
  const maxBinary = options?.maxBinaryBytes ?? MAX_INLINE_PREVIEW_BYTES;
  const seen = options?.seen ?? new WeakSet<object>();
  const depth = options?.depth ?? 0;

  if (depth > 32) {
    return { [SC_TAG]: "truncated-depth" };
  }

  if (value === undefined) return { [SC_TAG]: "undefined" };
  if (value === null) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { [SC_TAG]: "number", v: "NaN" };
    if (value === Number.POSITIVE_INFINITY)
      return { [SC_TAG]: "number", v: "Infinity" };
    if (value === Number.NEGATIVE_INFINITY)
      return { [SC_TAG]: "number", v: "-Infinity" };
    if (Object.is(value, -0)) return { [SC_TAG]: "number", v: "-0" };
    return value;
  }
  if (typeof value === "bigint") {
    return { [SC_TAG]: "bigint", v: value.toString() };
  }
  if (typeof value !== "object") {
    return { [SC_TAG]: "unsupported", type: typeof value };
  }

  if (seen.has(value)) {
    return { [SC_TAG]: "circular" };
  }
  seen.add(value);

  if (value instanceof Date) {
    return { [SC_TAG]: "date", v: value.getTime() };
  }
  if (value instanceof RegExp) {
    return { [SC_TAG]: "regexp", source: value.source, flags: value.flags };
  }
  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value);
    if (bytes.byteLength > maxBinary) {
      return {
        [SC_TAG]: "arraybuffer-truncated",
        byteLength: bytes.byteLength,
        previewBase64: bytesToBase64(
          bytes.subarray(0, Math.min(256, bytes.byteLength)),
        ),
      };
    }
    return {
      [SC_TAG]: "arraybuffer",
      byteLength: bytes.byteLength,
      base64: bytesToBase64(bytes),
    };
  }
  if (value instanceof DataView) {
    const bytes = new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    );
    if (bytes.byteLength > maxBinary) {
      return {
        [SC_TAG]: "typedarray-truncated",
        ctor: "DataView",
        byteLength: bytes.byteLength,
        previewBase64: bytesToBase64(
          bytes.subarray(0, Math.min(256, bytes.byteLength)),
        ),
      };
    }
    return {
      [SC_TAG]: "dataview",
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
        [SC_TAG]: "typedarray-truncated",
        ctor,
        byteLength: bytes.byteLength,
        previewBase64: bytesToBase64(
          bytes.subarray(0, Math.min(256, bytes.byteLength)),
        ),
      };
    }
    return {
      [SC_TAG]: "typedarray",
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
        [SC_TAG]: "blob-truncated",
        size,
        type: mime,
        previewBase64: bytesToBase64(head),
      };
    }
    const buf = new Uint8Array(await value.arrayBuffer());
    return {
      [SC_TAG]: "blob",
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
    return { [SC_TAG]: "map", entries };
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
    return { [SC_TAG]: "set", values };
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

export function formatEncodedSummary(encoded: unknown): string {
  if (encoded === null) return "null";
  if (typeof encoded === "string") {
    return encoded.length > 80 ? `${encoded.slice(0, 80)}…` : encoded;
  }
  if (typeof encoded === "number" || typeof encoded === "boolean") {
    return String(encoded);
  }
  if (Array.isArray(encoded)) {
    return `Array(${encoded.length})`;
  }
  if (typeof encoded === "object") {
    const obj = encoded as Record<string, unknown>;
    const tag = obj[SC_TAG];
    if (typeof tag === "string") {
      switch (tag) {
        case "undefined":
          return "undefined";
        case "bigint":
          return `${String(obj.v)}n`;
        case "date":
          return `Date(${new Date(Number(obj.v)).toISOString()})`;
        case "regexp":
          return `/${String(obj.source)}/${String(obj.flags)}`;
        case "arraybuffer":
        case "arraybuffer-truncated":
          return `ArrayBuffer(${String(obj.byteLength)} B)`;
        case "dataview":
          return `DataView(${String(obj.byteLength)} B)`;
        case "typedarray":
        case "typedarray-truncated":
          return `${String(obj.ctor)}(${String(obj.byteLength)} B)`;
        case "blob":
        case "blob-truncated":
          return `Blob(${String(obj.size)} B, ${String(obj.type)})`;
        case "binary-ref":
          return `BinaryRef(${String(obj.kind)}, ${String(obj.byteLength)} B)`;
        case "map":
          return `Map(${Array.isArray(obj.entries) ? obj.entries.length : 0})`;
        case "set":
          return `Set(${Array.isArray(obj.values) ? obj.values.length : 0})`;
        case "circular":
        case "ref":
          return "[Circular/Shared Ref]";
        case "truncated-depth":
          return "[Max Depth]";
        default:
          return `[${tag}]`;
      }
    }
    const keys = Object.keys(obj);
    return `{ ${keys.slice(0, 4).join(", ")}${keys.length > 4 ? ", …" : ""} }`;
  }
  return String(encoded);
}
