import { unzipSync, Zip, ZipDeflate } from "fflate";
import { sanitizeRelativePath } from "../security/guard";
import type { SnapshotManifest, StorageError } from "../storage/types";
import { validateSnapshotManifest } from "./manifest";

export const ARCHIVE_LIMITS = {
  maxEntryCount: 5000,
  maxSingleEntryBytes: 64 * 1024 * 1024, // 64 MiB
  maxTotalUncompressedBytes: 256 * 1024 * 1024, // 256 MiB
  maxCompressionRatio: 100, // Reject >100:1 expansion ratio (ZIP bomb protection)
  maxManifestBytes: 10 * 1024 * 1024,
} as const;

export interface ArchiveInputEntry {
  archivePath: string;
  data: Uint8Array;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Create a streaming ZIP archive using fflate without double-buffering entry copies.
 * Supports AbortSignal cancellation and progress reporting.
 */
export async function createStreamingZipArchive(
  entries: AsyncIterable<ArchiveInputEntry> | Iterable<ArchiveInputEntry>,
  options?: {
    signal?: AbortSignal;
    onProgress?: (info: {
      entriesWritten: number;
      bytesWritten: number;
    }) => void;
  },
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalZipBytes = 0;

  return await new Promise<Uint8Array>((resolve, reject) => {
    const zip = new Zip((err, data, final) => {
      if (err) {
        reject(err);
        return;
      }
      chunks.push(data);
      totalZipBytes += data.byteLength;
      if (final) {
        const merged = new Uint8Array(totalZipBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        resolve(merged);
      }
    });

    (async () => {
      try {
        const seenPaths = new Set<string>();
        let entriesWritten = 0;
        let bytesWritten = 0;

        for await (const entry of entries) {
          if (options?.signal?.aborted) {
            throw {
              code: "ABORTED",
              message: "Archive generation cancelled.",
              recoverable: true,
            } satisfies StorageError;
          }
          const safePath = sanitizeRelativePath(entry.archivePath);
          if (!safePath) {
            throw {
              code: "ARCHIVE_UNSAFE",
              message: `Refused unsafe archive path: ${entry.archivePath}`,
              recoverable: false,
            } satisfies StorageError;
          }
          if (seenPaths.has(safePath)) {
            throw {
              code: "ARCHIVE_UNSAFE",
              message: `Duplicate archive entry path: ${safePath}`,
              recoverable: false,
            } satisfies StorageError;
          }
          seenPaths.add(safePath);

          const fileStream = new ZipDeflate(safePath, { level: 6 });
          zip.add(fileStream);
          // Push in bounded 256 KiB chunks to avoid UI stalls on large files
          const step = 256 * 1024;
          for (let offset = 0; offset < entry.data.byteLength; offset += step) {
            if (options?.signal?.aborted) {
              throw {
                code: "ABORTED",
                message: "Archive generation cancelled.",
                recoverable: true,
              } satisfies StorageError;
            }
            const end = Math.min(offset + step, entry.data.byteLength);
            const slice = entry.data.subarray(offset, end);
            fileStream.push(slice, end >= entry.data.byteLength);
          }
          if (entry.data.byteLength === 0) {
            fileStream.push(new Uint8Array(0), true);
          }
          entriesWritten += 1;
          bytesWritten += entry.data.byteLength;
          options?.onProgress?.({ entriesWritten, bytesWritten });
        }

        zip.end();
      } catch (err) {
        reject(err);
      }
    })();
  });
}

export interface ParsedSnapshotArchive {
  manifest: SnapshotManifest;
  files: ReadonlyMap<string, Uint8Array>;
}

/**
 * Inspect ZIP central directory headers BEFORE inflating anything to defeat
 * ZIP bombs, path traversal, excessive entry counts, and duplicate paths.
 */
export function inspectZipCentralDirectory(
  zipBytes: Uint8Array,
  limits: Partial<typeof ARCHIVE_LIMITS> = {},
):
  | {
      ok: true;
      entryNames: string[];
      totalUncompressed: number;
    }
  | {
      ok: false;
      error: StorageError;
    } {
  const maxEntryCount = limits.maxEntryCount ?? ARCHIVE_LIMITS.maxEntryCount;
  const maxSingleEntryBytes =
    limits.maxSingleEntryBytes ?? ARCHIVE_LIMITS.maxSingleEntryBytes;
  const maxTotalUncompressedBytes =
    limits.maxTotalUncompressedBytes ??
    ARCHIVE_LIMITS.maxTotalUncompressedBytes;
  const maxRatio =
    limits.maxCompressionRatio ?? ARCHIVE_LIMITS.maxCompressionRatio;

  if (zipBytes.byteLength < 22) {
    return {
      ok: false,
      error: {
        code: "MALFORMED_DATA",
        message: "File is too small to be a valid ZIP archive.",
        recoverable: false,
      },
    };
  }

  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const searchStart = Math.max(0, zipBytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    return {
      ok: false,
      error: {
        code: "MALFORMED_DATA",
        message: "Missing ZIP End of Central Directory record.",
        recoverable: false,
      },
    };
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries > maxEntryCount) {
    return {
      ok: false,
      error: {
        code: "ARCHIVE_UNSAFE",
        message: `Archive exceeds maximum entry count (${totalEntries} > ${maxEntryCount}).`,
        recoverable: false,
      },
    };
  }

  if (cdOffset + cdSize > zipBytes.byteLength) {
    return {
      ok: false,
      error: {
        code: "MALFORMED_DATA",
        message: "ZIP central directory extends beyond archive boundary.",
        recoverable: false,
      },
    };
  }

  let pos = cdOffset;
  let totalUncompressed = 0;
  const seenNames = new Set<string>();
  const entryNames: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (let i = 0; i < totalEntries; i += 1) {
    if (
      pos + 46 > cdOffset + cdSize ||
      view.getUint32(pos, true) !== 0x02014b50
    ) {
      return {
        ok: false,
        error: {
          code: "MALFORMED_DATA",
          message: "Corrupted ZIP central directory entry header.",
          recoverable: false,
        },
      };
    }

    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > zipBytes.byteLength) {
      return {
        ok: false,
        error: {
          code: "MALFORMED_DATA",
          message: "ZIP entry name extends past EOF.",
          recoverable: false,
        },
      };
    }

    const rawName = decoder.decode(zipBytes.subarray(nameStart, nameEnd));
    const isDir = rawName.endsWith("/");
    const normalized = isDir
      ? sanitizeRelativePath(rawName.slice(0, -1))
      : sanitizeRelativePath(rawName);
    if (!normalized) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Blocked unsafe archive entry path: "${rawName}".`,
          recoverable: false,
        },
      };
    }
    if (seenNames.has(rawName)) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Archive contains duplicate entry path: "${rawName}".`,
          recoverable: false,
        },
      };
    }
    seenNames.add(rawName);
    entryNames.push(rawName);

    if (uncompressedSize > maxSingleEntryBytes) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Entry "${rawName}" exceeds maximum single-file budget (${uncompressedSize} bytes).`,
          recoverable: false,
        },
      };
    }
    if (
      uncompressedSize > 64 * 1024 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > maxRatio
    ) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Entry "${rawName}" exceeded safe compression ratio limit (potential ZIP bomb).`,
          recoverable: false,
        },
      };
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Archive uncompressed total (${totalUncompressed} B) exceeds safety limit.`,
          recoverable: false,
        },
      };
    }

    pos = nameEnd + extraLen + commentLen;
  }

  return { ok: true, entryNames, totalUncompressed };
}

/**
 * Safely import and verify a Full Snapshot ZIP archive:
 * 1. Central directory pre-check (ZIP bombs, traversal, duplicates, count)
 * 2. Inflate with filter
 * 3. Validate manifest.json schema
 * 4. Verify SHA-256 integrity hashes for all entries present in the manifest
 */
export async function importAndVerifySnapshotArchive(
  zipBytes: Uint8Array,
  limits?: Partial<typeof ARCHIVE_LIMITS>,
): Promise<ParsedSnapshotArchive> {
  const precheck = inspectZipCentralDirectory(zipBytes, limits);
  if (!precheck.ok) {
    throw precheck.error;
  }

  let extracted: Record<string, Uint8Array>;
  try {
    extracted = unzipSync(zipBytes);
  } catch (err) {
    throw {
      code: "MALFORMED_DATA",
      message: `Failed to decompress ZIP archive: ${err instanceof Error ? err.message : String(err)}`,
      recoverable: false,
    } satisfies StorageError;
  }

  const manifestBytes = extracted["manifest.json"];
  if (!manifestBytes) {
    throw {
      code: "MALFORMED_DATA",
      message: "Snapshot archive is missing required manifest.json.",
      recoverable: false,
    } satisfies StorageError;
  }
  if (manifestBytes.byteLength > ARCHIVE_LIMITS.maxManifestBytes) {
    throw {
      code: "ARCHIVE_UNSAFE",
      message: "Snapshot manifest.json exceeds size limit.",
      recoverable: false,
    } satisfies StorageError;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder("utf-8").decode(manifestBytes));
  } catch {
    throw {
      code: "MALFORMED_DATA",
      message: "Snapshot manifest.json is not valid JSON.",
      recoverable: false,
    } satisfies StorageError;
  }

  const validation = validateSnapshotManifest(parsedJson);
  if (!validation.valid || !validation.manifest) {
    throw {
      code: "MALFORMED_DATA",
      message: `Invalid snapshot manifest: ${validation.errors.join("; ")}`,
      recoverable: false,
    } satisfies StorageError;
  }

  const manifest = validation.manifest;
  const files = new Map<string, Uint8Array>();

  // Verify every manifest entry that declares an archivePath and sha256
  for (const entry of manifest.entries) {
    if (!entry.archivePath) continue;
    const data = extracted[entry.archivePath];
    if (!data) {
      throw {
        code: "MALFORMED_DATA",
        message: `Snapshot archive is missing declared file: ${entry.archivePath}`,
        recoverable: false,
      } satisfies StorageError;
    }
    if (entry.sha256) {
      const actualHash = await sha256Hex(data);
      if (actualHash.toLowerCase() !== entry.sha256.toLowerCase()) {
        throw {
          code: "ARCHIVE_UNSAFE",
          message: `Integrity hash mismatch for "${entry.archivePath}". Expected ${entry.sha256}, got ${actualHash}.`,
          recoverable: false,
        } satisfies StorageError;
      }
    }
    files.set(entry.archivePath, data);
  }

  return { manifest, files };
}
