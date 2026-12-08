import type { OpfsChunkResponse } from "../../transport/protocol";
import type { OpfsEntry, OpfsPreviewResult } from "../types";
import type { PageOpResult } from "./types";

export async function pageOpfsListDirectory(
  expectedOrigin: string,
  dirPath: string,
): Promise<PageOpResult<OpfsEntry[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const root = await navigator.storage.getDirectory();
    let target: FileSystemDirectoryHandle = root;
    const segments = dirPath.split("/").filter(Boolean);
    for (const seg of segments) {
      if (seg === "." || seg === "..") {
        return {
          ok: false,
          errorCode: "ARCHIVE_UNSAFE",
          errorMessage: "Invalid path.",
        };
      }
      target = await target.getDirectoryHandle(seg);
    }

    const entries: OpfsEntry[] = [];
    const iter = (
      target as FileSystemDirectoryHandle & {
        entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
      }
    ).entries();
    for await (const [name, handle] of iter) {
      const fullPath =
        segments.length > 0 ? `${segments.join("/")}/${name}` : name;
      if (handle.kind === "directory") {
        entries.push({
          name,
          path: fullPath,
          kind: "directory",
          bytes: null,
          lastModified: null,
          mimeType: null,
        });
      } else {
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          entries.push({
            name,
            path: fullPath,
            kind: "file",
            bytes: file.size,
            lastModified: file.lastModified || null,
            mimeType: file.type || null,
          });
        } catch {
          entries.push({
            name,
            path: fullPath,
            kind: "file",
            bytes: null,
            lastModified: null,
            mimeType: null,
          });
        }
      }
    }
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return { ok: true, data: entries };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface OpfsListPage {
  entries: OpfsEntry[];
  offset: number;
  limit: number;
  hasMore: boolean;
}

/**
 * Paginated recursive OPFS file listing so snapshots and duplicate scans never
 * silently drop files beyond an arbitrary fixed cap (e.g., >500 files).
 */
export async function pageOpfsListAllFiles(
  expectedOrigin: string,
  offset: number,
  limit: number,
): Promise<PageOpResult<OpfsListPage>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const root = await navigator.storage.getDirectory();
    const safeOffset = Math.max(0, offset);
    const safeLimit = Math.min(Math.max(limit, 1), 2000);
    const entries: OpfsEntry[] = [];
    let seenFiles = 0;
    let hasMore = false;

    const walk = async (
      dir: FileSystemDirectoryHandle,
      prefix: string,
    ): Promise<void> => {
      if (hasMore) return;
      const iter = (
        dir as FileSystemDirectoryHandle & {
          entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
        }
      ).entries();
      const children: [string, FileSystemHandle][] = [];
      for await (const pair of iter) {
        children.push(pair);
      }
      children.sort((a, b) => a[0].localeCompare(b[0]));

      for (const [name, handle] of children) {
        if (hasMore) return;
        const path = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === "directory") {
          await walk(handle as FileSystemDirectoryHandle, path);
        } else {
          if (seenFiles < safeOffset) {
            seenFiles += 1;
            continue;
          }
          if (entries.length >= safeLimit) {
            hasMore = true;
            return;
          }
          seenFiles += 1;
          try {
            const file = await (handle as FileSystemFileHandle).getFile();
            entries.push({
              name,
              path,
              kind: "file",
              bytes: file.size,
              lastModified: file.lastModified || null,
              mimeType: file.type || null,
            });
          } catch {
            entries.push({
              name,
              path,
              kind: "file",
              bytes: null,
              lastModified: null,
              mimeType: null,
            });
          }
        }
      }
    };

    await walk(root, "");
    return {
      ok: true,
      data: { entries, offset: safeOffset, limit: safeLimit, hasMore },
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageOpfsPreviewFile(
  expectedOrigin: string,
  filePath: string,
  maxBytes: number,
): Promise<PageOpResult<OpfsPreviewResult>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const segments = filePath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid file path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!seg) continue;
      dir = await dir.getDirectoryHandle(seg);
    }
    const last = segments[segments.length - 1];
    if (!last) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid file path.",
      };
    }
    const fh = await dir.getFileHandle(last);
    const file = await fh.getFile();

    const lower = file.name.toLowerCase();
    const isRasterImage = /\.(png|jpe?g|gif|webp|bmp|ico)$/.test(lower);
    const isJson = lower.endsWith(".json") || file.type === "application/json";
    // SVG & HTML are always rendered as inert text source, never active image/DOM
    const isText =
      isJson ||
      /\.(txt|md|csv|tsv|xml|html?|css|js|ts|tsx|jsx|svg|log|yaml|yml|ini|toml|sql)$/.test(
        lower,
      ) ||
      file.type.startsWith("text/");

    const cap = Math.min(
      Math.max(maxBytes, 1024),
      isRasterImage ? 2 * 1024 * 1024 : 128 * 1024,
    );
    const slice = file.slice(0, Math.min(file.size, cap));
    const buf = new Uint8Array(await slice.arrayBuffer());
    const truncated = file.size > buf.byteLength;

    let mode: OpfsPreviewResult["mode"] = "hex";
    let textContent: string | undefined;
    let hexDump: string | undefined;
    let base64Data: string | undefined;

    if (isRasterImage && !truncated) {
      mode = "image";
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        binary += String.fromCharCode(...buf.subarray(i, i + chunk));
      }
      base64Data = btoa(binary);
    } else if (isText) {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(buf);
      if (isJson && !truncated) {
        try {
          textContent = JSON.stringify(JSON.parse(decoded), null, 2);
          mode = "json";
        } catch {
          textContent = decoded;
          mode = "text";
        }
      } else {
        textContent = decoded;
        mode = "text";
      }
    } else {
      mode = "hex";
      const hexBytes = buf.subarray(0, Math.min(buf.length, 4096));
      const lines: string[] = [];
      for (let offset = 0; offset < hexBytes.length; offset += 16) {
        const row = hexBytes.subarray(offset, offset + 16);
        const addr = offset.toString(16).padStart(8, "0");
        const hex = Array.from(row, (b) => b.toString(16).padStart(2, "0"))
          .join(" ")
          .padEnd(47, " ");
        const ascii = Array.from(row, (b) =>
          b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".",
        ).join("");
        lines.push(`${addr}  ${hex}  |${ascii}|`);
      }
      hexDump = lines.join("\n");
    }

    return {
      ok: true,
      data: {
        path: filePath,
        bytes: file.size,
        previewBytes: buf.byteLength,
        truncated,
        mimeType:
          file.type ||
          (isRasterImage
            ? `image/${lower.split(".").pop()}`
            : isText
              ? "text/plain"
              : "application/octet-stream"),
        mode,
        ...(textContent !== undefined ? { textContent } : {}),
        ...(hexDump !== undefined ? { hexDump } : {}),
        ...(base64Data !== undefined ? { base64Data } : {}),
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

export async function pageOpfsReadChunk(
  expectedOrigin: string,
  filePath: string,
  offset: number,
  length: number,
  expectedBytes?: number | null,
  expectedLastModified?: number | null,
): Promise<PageOpResult<OpfsChunkResponse>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const segments = filePath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid file path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg) dir = await dir.getDirectoryHandle(seg);
    }
    const last = segments[segments.length - 1];
    if (!last) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid file path.",
      };
    }
    const fh = await dir.getFileHandle(last);
    const file = await fh.getFile();
    const liveLastModified = file.lastModified || null;

    if (
      expectedBytes !== undefined &&
      expectedBytes !== null &&
      file.size !== expectedBytes
    ) {
      return {
        ok: false,
        errorCode: "EXECUTION_FAILED",
        errorMessage: `OPFS file "${filePath}" size changed during transfer (${expectedBytes} -> ${file.size}).`,
      };
    }
    if (
      expectedLastModified !== undefined &&
      expectedLastModified !== null &&
      liveLastModified !== null &&
      liveLastModified !== expectedLastModified
    ) {
      return {
        ok: false,
        errorCode: "EXECUTION_FAILED",
        errorMessage: `OPFS file "${filePath}" was modified during transfer.`,
      };
    }

    const safeOffset = Math.max(0, Math.min(offset, file.size));
    const safeLen = Math.min(Math.max(length, 1), 512 * 1024);
    const end = Math.min(safeOffset + safeLen, file.size);
    const bytes = new Uint8Array(
      await file.slice(safeOffset, end).arrayBuffer(),
    );
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return {
      ok: true,
      data: {
        path: filePath,
        offset: safeOffset,
        totalBytes: file.size,
        lastModified: liveLastModified,
        base64: btoa(binary),
        done: end >= file.size,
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

export async function pageOpfsDeleteEntry(
  expectedOrigin: string,
  entryPath: string,
  recursive: boolean,
): Promise<PageOpResult<{ deleted: true; path: string }>> {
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
    const segments = entryPath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg) dir = await dir.getDirectoryHandle(seg);
    }
    const last = segments[segments.length - 1];
    if (!last) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid path.",
      };
    }
    await dir.removeEntry(last, { recursive });
    return { ok: true, data: { deleted: true, path: entryPath } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isLocked =
      msg.includes("NoModificationAllowedError") ||
      msg.toLowerCase().includes("modification") ||
      msg.toLowerCase().includes("lock");
    return {
      ok: false,
      errorCode: isLocked ? "LOCKED_FILE" : "EXECUTION_FAILED",
      errorMessage: msg,
    };
  }
}

/**
 * Write an OPFS file with live conflict revalidation right before mutating.
 * - `skip`: if target exists right before write, refuses overwrite and returns `skipped: true`.
 * - `rename`: if target exists, generates a collision-free sibling name and verifies non-existence.
 * - `replace`: overwrites existing entry.
 */
export async function pageOpfsWriteFile(
  expectedOrigin: string,
  entryPath: string,
  base64Content: string,
  conflictPolicy: "skip" | "replace" | "rename",
): Promise<
  PageOpResult<{ writtenBytes: number; finalPath: string; skipped?: boolean }>
> {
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
    const segments = entryPath.split("/").filter(Boolean);
    if (
      segments.length === 0 ||
      segments.some((s) => s === "." || s === "..")
    ) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid path.",
      };
    }
    let dir = await navigator.storage.getDirectory();
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg) dir = await dir.getDirectoryHandle(seg, { create: true });
    }

    const exists = async (name: string): Promise<boolean> => {
      try {
        await dir.getFileHandle(name, { create: false });
        return true;
      } catch {
        return false;
      }
    };

    const rawName = segments[segments.length - 1];
    if (!rawName) {
      return {
        ok: false,
        errorCode: "ARCHIVE_UNSAFE",
        errorMessage: "Invalid filename.",
      };
    }
    let targetName = rawName;
    const alreadyExists = await exists(targetName);

    if (alreadyExists) {
      if (conflictPolicy === "skip") {
        return {
          ok: true,
          data: { writtenBytes: 0, finalPath: entryPath, skipped: true },
        };
      }
      if (conflictPolicy === "rename") {
        const dot = rawName.lastIndexOf(".");
        const stem = dot > 0 ? rawName.slice(0, dot) : rawName;
        const ext = dot > 0 ? rawName.slice(dot) : "";
        let found = false;
        for (let n = 1; n <= 999; n += 1) {
          const candidate = `${stem}.restored-${n}${ext}`;
          if (!(await exists(candidate))) {
            targetName = candidate;
            found = true;
            break;
          }
        }
        if (!found) {
          return {
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage:
              "Unable to find a collision-free filename for rename restore.",
          };
        }
      }
    }

    const fh = await dir.getFileHandle(targetName, { create: true });
    const binary = atob(base64Content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const writable = await fh.createWritable({ keepExistingData: false });
    await writable.write(bytes);
    await writable.close();

    const dirPrefix = segments.slice(0, -1).join("/");
    const finalPath = dirPrefix ? `${dirPrefix}/${targetName}` : targetName;
    return { ok: true, data: { writtenBytes: bytes.byteLength, finalPath } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
