import { Zip, ZipDeflate } from "fflate";
import { sanitizeRelativePath } from "../security/guard";
import { IncrementalSha256 } from "../security/sha256";
import type { StorageError } from "../storage/types";

export const RESOURCE_LIMITS = {
  previewTextBytes: 128 * 1024,
  previewImageBytes: 2 * 1024 * 1024,
  messageChunkBytes: 256 * 1024,
  maxImportFileBytes: 256 * 1024 * 1024,
  MAX_BLOB_FALLBACK_BYTES: 128 * 1024 * 1024,
  MAX_RESTORE_STAGING_BYTES: 64 * 1024 * 1024,
  MAX_ZIP_IMPORT_ENTRY_BYTES: 64 * 1024 * 1024,
  MAX_ZIP_IMPORT_TOTAL_BYTES: 256 * 1024 * 1024,
} as const;

export const ARCHIVE_LIMITS = {
  maxEntryCount: 5000,
  maxSingleEntryBytes: 64 * 1024 * 1024,
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxManifestBytes: 10 * 1024 * 1024,
} as const;

export interface ArchiveInputEntry {
  archivePath: string;
  data: Uint8Array;
}

export interface StreamingArchiveEntry {
  archivePath: string;
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export interface WritableZipSink {
  write(chunk: Uint8Array): Promise<void> | void;
  close(): Promise<void> | void;
  abort?(reason?: unknown): Promise<void> | void;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return new IncrementalSha256().update(bytes).digestHex();
}

export async function sha256HexStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<{ sha256: string; totalBytes: number }> {
  const hasher = new IncrementalSha256();
  let totalBytes = 0;
  for await (const chunk of chunks) {
    if (signal?.aborted) {
      throw {
        code: "ABORTED",
        message: "Streaming hash aborted.",
        recoverable: true,
      } satisfies StorageError;
    }
    hasher.update(chunk);
    totalBytes += chunk.byteLength;
  }
  return { sha256: hasher.digestHex(), totalBytes };
}

/**
 * True end-to-end streaming ZIP writer with backpressure, AbortSignal cancellation,
 * bounded in-flight chunks, and deterministic cleanup on error/abort.
 */
export async function streamZipToSink(
  entries:
    | AsyncIterable<StreamingArchiveEntry>
    | Iterable<StreamingArchiveEntry>,
  sink: WritableZipSink,
  options?: {
    signal?: AbortSignal;
    compressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
    onProgress?: (info: {
      entriesWritten: number;
      bytesWritten: number;
      compressedBytesWritten: number;
    }) => void;
  },
): Promise<{
  entriesWritten: number;
  bytesWritten: number;
  compressedBytesWritten: number;
}> {
  let compressedBytesWritten = 0;
  let sinkError: unknown = null;
  let pendingWrite: Promise<void> = Promise.resolve();
  let resolveFinal!: () => void;
  let rejectFinal!: (err: unknown) => void;
  const finalPromise = new Promise<void>((res, rej) => {
    resolveFinal = res;
    rejectFinal = rej;
  });

  const zip = new Zip((err, data, final) => {
    if (err) {
      sinkError = err;
      rejectFinal(err);
      return;
    }
    if (data.byteLength > 0) {
      compressedBytesWritten += data.byteLength;
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      pendingWrite = pendingWrite
        .then(() => sink.write(copy))
        .catch((writeErr) => {
          sinkError = writeErr;
          rejectFinal(writeErr);
        });
    }
    if (final) {
      pendingWrite
        .then(() => resolveFinal())
        .catch((writeErr) => rejectFinal(writeErr));
    }
  });

  const seenPaths = new Set<string>();
  let entriesWritten = 0;
  let bytesWritten = 0;
  const level = options?.compressionLevel ?? 6;

  try {
    for await (const entry of entries) {
      if (sinkError) throw sinkError;
      if (options?.signal?.aborted) {
        throw {
          code: "ABORTED",
          message: "Streaming ZIP generation cancelled.",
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

      const deflate = new ZipDeflate(safePath, { level });
      zip.add(deflate);

      let pushedAny = false;
      for await (const rawChunk of entry.chunks) {
        if (sinkError) throw sinkError;
        if (options?.signal?.aborted) {
          throw {
            code: "ABORTED",
            message: "Streaming ZIP generation cancelled.",
            recoverable: true,
          } satisfies StorageError;
        }
        const step = RESOURCE_LIMITS.messageChunkBytes;
        for (let off = 0; off < rawChunk.byteLength; off += step) {
          const slice = rawChunk.subarray(
            off,
            Math.min(off + step, rawChunk.byteLength),
          );
          deflate.push(slice, false);
          bytesWritten += slice.byteLength;
          pushedAny = true;
          await pendingWrite;
          if (sinkError) throw sinkError;
        }
      }
      deflate.push(new Uint8Array(0), true);
      if (!pushedAny) {
        await pendingWrite;
      }
      entriesWritten += 1;
      options?.onProgress?.({
        entriesWritten,
        bytesWritten,
        compressedBytesWritten,
      });
    }

    zip.end();
    await finalPromise;
    if (sinkError) throw sinkError;
    await sink.close();
    return { entriesWritten, bytesWritten, compressedBytesWritten };
  } catch (err) {
    try {
      await sink.abort?.(err);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function createChunkedBlobZipSink(
  maxCompressedBytes = 256 * 1024 * 1024,
): {
  sink: WritableZipSink;
  getBlob: () => Blob;
  getParts: () => Uint8Array[];
} {
  const parts: Uint8Array[] = [];
  let total = 0;
  let aborted = false;
  return {
    sink: {
      write(chunk: Uint8Array) {
        if (aborted) return;
        total += chunk.byteLength;
        if (total > maxCompressedBytes) {
          aborted = true;
          parts.length = 0;
          throw {
            code: "RESOURCE_BUDGET_EXCEEDED",
            message: `In-memory fallback ZIP exceeded budget (${maxCompressedBytes} bytes). Use File System Access streaming save for larger exports.`,
            recoverable: false,
          } satisfies StorageError;
        }
        parts.push(chunk);
      },
      close() {
        // ready
      },
      abort() {
        aborted = true;
        parts.length = 0;
      },
    },
    getBlob() {
      const safeParts = parts.map((p) => {
        const copy = new Uint8Array(p.byteLength);
        copy.set(p);
        return copy.buffer;
      });
      return new Blob(safeParts, { type: "application/zip" });
    },
    getParts() {
      return parts;
    },
  };
}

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
  const { sink, getParts } = createChunkedBlobZipSink(
    ARCHIVE_LIMITS.maxTotalUncompressedBytes,
  );
  async function* adapt(): AsyncGenerator<StreamingArchiveEntry> {
    for await (const e of entries) {
      yield { archivePath: e.archivePath, chunks: [e.data] };
    }
  }
  await streamZipToSink(adapt(), sink, {
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.onProgress
      ? {
          onProgress: (p) =>
            options.onProgress?.({
              entriesWritten: p.entriesWritten,
              bytesWritten: p.bytesWritten,
            }),
        }
      : {}),
  });
  const parts = getParts();
  let totalLen = 0;
  for (const p of parts) totalLen += p.byteLength;
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of parts) {
    merged.set(p, pos);
    pos += p.byteLength;
  }
  return merged;
}
