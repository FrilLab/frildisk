import { AsyncUnzipInflate, Unzip } from "fflate";
import { sanitizeRelativePath } from "../security/guard";
import type { SnapshotManifest, StorageError } from "../storage/types";
import { validateSnapshotManifest } from "./manifest";
import { ARCHIVE_LIMITS, RESOURCE_LIMITS, sha256Hex } from "./zip-writer";

export {
  ARCHIVE_LIMITS,
  type ArchiveInputEntry,
  createChunkedBlobZipSink,
  createStreamingZipArchive,
  RESOURCE_LIMITS,
  type StreamingArchiveEntry,
  sha256Hex,
  sha256HexStream,
  streamZipToSink,
  type WritableZipSink,
} from "./zip-writer";

export interface ParsedSnapshotArchive {
  manifest: SnapshotManifest;
  files: ReadonlyMap<string, Uint8Array>;
}

export interface ZipDirectoryEntryMeta {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Inspect BOTH ZIP Central Directory AND Local File Headers BEFORE inflating
 * anything to defeat spoofed size headers, ZIP bombs, path traversal, excessive
 * entry counts, and duplicate paths.
 */
export function inspectZipCentralDirectory(
  zipBytes: Uint8Array,
  limits: Partial<typeof ARCHIVE_LIMITS> = {},
):
  | {
      ok: true;
      entryNames: string[];
      entries: ZipDirectoryEntryMeta[];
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
  const entries: ZipDirectoryEntryMeta[] = [];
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

    const gpFlags = view.getUint16(pos + 8, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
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
    const dedupeKey = normalized.toLowerCase();
    if (seenNames.has(rawName) || seenNames.has(dedupeKey)) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Archive contains duplicate or case-colliding entry path: "${rawName}".`,
          recoverable: false,
        },
      };
    }
    seenNames.add(rawName);
    seenNames.add(dedupeKey);

    // Cross-verify Local File Header (0x04034b50) against Central Directory
    if (
      localHeaderOffset + 30 > zipBytes.byteLength ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Missing or invalid Local File Header for "${rawName}".`,
          recoverable: false,
        },
      };
    }
    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    if (localHeaderOffset + 30 + lhNameLen > zipBytes.byteLength) {
      return {
        ok: false,
        error: {
          code: "MALFORMED_DATA",
          message: `Local File Header filename truncated for "${rawName}".`,
          recoverable: false,
        },
      };
    }
    const lhName = decoder.decode(
      zipBytes.subarray(
        localHeaderOffset + 30,
        localHeaderOffset + 30 + lhNameLen,
      ),
    );
    if (lhName !== rawName) {
      return {
        ok: false,
        error: {
          code: "ARCHIVE_UNSAFE",
          message: `Local File Header filename ("${lhName}") mismatches Central Directory ("${rawName}").`,
          recoverable: false,
        },
      };
    }
    const usesDataDescriptor = (gpFlags & 0x08) !== 0;
    if (!usesDataDescriptor) {
      const lhUncomp = view.getUint32(localHeaderOffset + 22, true);
      if (lhUncomp !== uncompressedSize) {
        return {
          ok: false,
          error: {
            code: "ARCHIVE_UNSAFE",
            message: `Local Header uncompressed size (${lhUncomp}) mismatches Central Directory (${uncompressedSize}) for "${rawName}".`,
            recoverable: false,
          },
        };
      }
    }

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

    entryNames.push(rawName);
    entries.push({
      name: rawName,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = nameEnd + extraLen + commentLen;
  }

  return { ok: true, entryNames, entries, totalUncompressed };
}

async function streamingSafeUnzip(
  zipBytes: Uint8Array,
  directoryEntries: readonly ZipDirectoryEntryMeta[],
  limits: Partial<typeof ARCHIVE_LIMITS>,
): Promise<Map<string, Uint8Array>> {
  const maxSingle =
    limits.maxSingleEntryBytes ?? ARCHIVE_LIMITS.maxSingleEntryBytes;
  const maxTotal =
    limits.maxTotalUncompressedBytes ??
    ARCHIVE_LIMITS.maxTotalUncompressedBytes;
  const maxRatio =
    limits.maxCompressionRatio ?? ARCHIVE_LIMITS.maxCompressionRatio;

  const metaByName = new Map(directoryEntries.map((e) => [e.name, e]));
  const result = new Map<string, Uint8Array>();
  let actualTotalInflated = 0;

  return await new Promise<Map<string, Uint8Array>>((resolve, reject) => {
    let failed = false;
    const fail = (error: StorageError) => {
      if (failed) return;
      failed = true;
      reject(error);
    };

    const pendingFiles: Promise<void>[] = [];
    const unzipper = new Unzip();
    unzipper.register(AsyncUnzipInflate);

    unzipper.onfile = (file) => {
      if (failed) return;
      if (file.name.endsWith("/")) return;
      const meta = metaByName.get(file.name);
      if (!meta) {
        fail({
          code: "ARCHIVE_UNSAFE",
          message: `Unexpected archive entry not in validated directory: "${file.name}".`,
          recoverable: false,
        });
        return;
      }

      const chunks: Uint8Array[] = [];
      let entryActualBytes = 0;

      const filePromise = new Promise<void>((resFile) => {
        file.ondata = (err, data, final) => {
          if (failed) return;
          if (err) {
            fail({
              code: "MALFORMED_DATA",
              message: `Decompression error on "${file.name}": ${err.message}`,
              recoverable: false,
            });
            return;
          }
          if (data.byteLength > 0) {
            entryActualBytes += data.byteLength;
            actualTotalInflated += data.byteLength;
            if (entryActualBytes > maxSingle) {
              fail({
                code: "ARCHIVE_UNSAFE",
                message: `Actual decompressed size of "${file.name}" exceeded single-entry limit.`,
                recoverable: false,
              });
              return;
            }
            if (actualTotalInflated > maxTotal) {
              fail({
                code: "ARCHIVE_UNSAFE",
                message:
                  "Actual total decompressed size exceeded archive safety limit.",
                recoverable: false,
              });
              return;
            }
            if (
              entryActualBytes > 64 * 1024 &&
              meta.compressedSize > 0 &&
              entryActualBytes / meta.compressedSize > maxRatio
            ) {
              fail({
                code: "ARCHIVE_UNSAFE",
                message: `Actual compression ratio of "${file.name}" exceeded bomb threshold.`,
                recoverable: false,
              });
              return;
            }
            const copy = new Uint8Array(data.byteLength);
            copy.set(data);
            chunks.push(copy);
          }

          if (final) {
            if (
              meta.uncompressedSize > 0 &&
              entryActualBytes !== meta.uncompressedSize
            ) {
              fail({
                code: "ARCHIVE_UNSAFE",
                message: `Entry "${file.name}" actual decompressed size (${entryActualBytes}) mismatches header (${meta.uncompressedSize}).`,
                recoverable: false,
              });
              return;
            }
            const merged = new Uint8Array(entryActualBytes);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            result.set(file.name, merged);
            resFile();
          }
        };
        file.start();
      });
      pendingFiles.push(filePromise);
    };

    (async () => {
      try {
        const step = RESOURCE_LIMITS.messageChunkBytes;
        for (let off = 0; off < zipBytes.byteLength; off += step) {
          if (failed) return;
          const end = Math.min(off + step, zipBytes.byteLength);
          unzipper.push(
            zipBytes.subarray(off, end),
            end >= zipBytes.byteLength,
          );
        }
        await Promise.all(pendingFiles);
        if (!failed) resolve(result);
      } catch (err) {
        fail({
          code: "MALFORMED_DATA",
          message: `Failed to parse ZIP stream: ${err instanceof Error ? err.message : String(err)}`,
          recoverable: false,
        });
      }
    })();
  });
}

export async function importAndVerifySnapshotFile(
  file: { size: number; arrayBuffer(): Promise<ArrayBuffer> },
  limits?: Partial<typeof ARCHIVE_LIMITS>,
): Promise<ParsedSnapshotArchive> {
  const maxFileBytes =
    limits?.maxTotalUncompressedBytes ?? RESOURCE_LIMITS.maxImportFileBytes;
  if (file.size > maxFileBytes) {
    throw {
      code: "ARCHIVE_UNSAFE",
      message: `Selected archive (${file.size} bytes) exceeds maximum safe import limit (${maxFileBytes} bytes).`,
      recoverable: false,
    } satisfies StorageError;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return importAndVerifySnapshotArchive(bytes, limits);
}

export async function importAndVerifySnapshotArchive(
  zipBytes: Uint8Array,
  limits?: Partial<typeof ARCHIVE_LIMITS>,
): Promise<ParsedSnapshotArchive> {
  const precheck = inspectZipCentralDirectory(zipBytes, limits);
  if (!precheck.ok) {
    throw precheck.error;
  }

  const extracted = await streamingSafeUnzip(
    zipBytes,
    precheck.entries,
    limits ?? {},
  );

  const manifestBytes = extracted.get("manifest.json");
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

  for (const entry of manifest.entries) {
    if (!entry.archivePath) continue;
    const data = extracted.get(entry.archivePath);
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
