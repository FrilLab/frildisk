import type {
  SqliteColumnInfo,
  SqliteInspectSummary,
  SqliteQueryPage,
  SqliteTableInfo,
  StorageError,
} from "../storage/types";

/**
 * Structurally read-only SQLite3 file format reader.
 *
 * Security & correctness properties:
 * - Operates exclusively on an immutable Uint8Array copy of the database file.
 * - Never executes SQL, PRAGMAs, triggers, virtual tables, or loadable extensions.
 * - Requires zero WASM or `'wasm-unsafe-eval'` CSP relaxations.
 * - Detects WAL mode (header bytes 18-19 === 2) and rejects databases accompanied
 *   by a non-empty `-wal` file so uncheckpointed/inconsistent snapshots are not misread.
 * - Enforces strict page-count and recursion bounds against malformed/crafted DB files.
 */

const SQLITE_MAGIC = "SQLite format 3\0";
const MAX_SQLITE_BYTES = 64 * 1024 * 1024; // 64 MiB safety cap for in-memory copy
const MAX_TREE_DEPTH = 32;
const MAX_OVERFLOW_CHAIN = 512;

interface ParsedCell {
  rowid: bigint;
  values: unknown[];
}

function makeError(code: StorageError["code"], message: string): StorageError {
  return { code, message, recoverable: false };
}

function readVarint(
  bytes: Uint8Array,
  start: number,
): { value: bigint; next: number } {
  let result = 0n;
  let pos = start;
  for (let i = 0; i < 8; i += 1) {
    if (pos >= bytes.length) {
      throw makeError(
        "MALFORMED_DATA",
        "Unexpected EOF while reading SQLite varint.",
      );
    }
    const b = bytes[pos]!;
    pos += 1;
    result = (result << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) {
      return { value: result, next: pos };
    }
  }
  if (pos >= bytes.length) {
    throw makeError(
      "MALFORMED_DATA",
      "Unexpected EOF on 9th byte of SQLite varint.",
    );
  }
  const b9 = bytes[pos]!;
  result = (result << 8n) | BigInt(b9);
  return { value: result, next: pos + 1 };
}

function readSignedInt(
  bytes: Uint8Array,
  offset: number,
  length: number,
): number | string {
  if (offset + length > bytes.length) {
    throw makeError("MALFORMED_DATA", "Truncated SQLite integer value.");
  }
  let val = 0n;
  for (let i = 0; i < length; i += 1) {
    val = (val << 8n) | BigInt(bytes[offset + i]!);
  }
  const signBit = 1n << BigInt(length * 8 - 1);
  if ((val & signBit) !== 0n) {
    val -= 1n << BigInt(length * 8);
  }
  if (
    val >= BigInt(Number.MIN_SAFE_INTEGER) &&
    val <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(val);
  }
  return val.toString();
}

function decodeText(bytes: Uint8Array, encoding: number): string {
  if (encoding === 2) {
    return new TextDecoder("utf-16le", { fatal: false }).decode(bytes);
  }
  if (encoding === 3) {
    return new TextDecoder("utf-16be", { fatal: false }).decode(bytes);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function parseRecordPayload(payload: Uint8Array, encoding: number): unknown[] {
  const headerLenVar = readVarint(payload, 0);
  const headerEnd = Number(headerLenVar.value);
  if (headerEnd < headerLenVar.next || headerEnd > payload.length) {
    throw makeError("MALFORMED_DATA", "Invalid SQLite record header length.");
  }

  const serialTypes: number[] = [];
  let pos = headerLenVar.next;
  while (pos < headerEnd) {
    const st = readVarint(payload, pos);
    serialTypes.push(Number(st.value));
    pos = st.next;
  }

  const values: unknown[] = [];
  let dataPos = headerEnd;
  const view = new DataView(
    payload.buffer,
    payload.byteOffset,
    payload.byteLength,
  );

  for (const st of serialTypes) {
    if (st === 0) {
      values.push(null);
    } else if (st === 1) {
      values.push(readSignedInt(payload, dataPos, 1));
      dataPos += 1;
    } else if (st === 2) {
      values.push(readSignedInt(payload, dataPos, 2));
      dataPos += 2;
    } else if (st === 3) {
      values.push(readSignedInt(payload, dataPos, 3));
      dataPos += 3;
    } else if (st === 4) {
      values.push(readSignedInt(payload, dataPos, 4));
      dataPos += 4;
    } else if (st === 5) {
      values.push(readSignedInt(payload, dataPos, 6));
      dataPos += 6;
    } else if (st === 6) {
      values.push(readSignedInt(payload, dataPos, 8));
      dataPos += 8;
    } else if (st === 7) {
      if (dataPos + 8 > payload.length) {
        throw makeError("MALFORMED_DATA", "Truncated SQLite float64.");
      }
      values.push(view.getFloat64(dataPos, false));
      dataPos += 8;
    } else if (st === 8) {
      values.push(0);
    } else if (st === 9) {
      values.push(1);
    } else if (st >= 12 && st % 2 === 0) {
      const len = (st - 12) / 2;
      if (dataPos + len > payload.length) {
        throw makeError("MALFORMED_DATA", "Truncated SQLite BLOB field.");
      }
      const slice = payload.subarray(dataPos, dataPos + len);
      const previewHex = Array.from(slice.subarray(0, 16), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(" ");
      values.push(`[BLOB ${len} B: ${previewHex}${len > 16 ? " ..." : ""}]`);
      dataPos += len;
    } else if (st >= 13 && st % 2 === 1) {
      const len = (st - 13) / 2;
      if (dataPos + len > payload.length) {
        throw makeError("MALFORMED_DATA", "Truncated SQLite TEXT field.");
      }
      values.push(
        decodeText(payload.subarray(dataPos, dataPos + len), encoding),
      );
      dataPos += len;
    } else {
      values.push(null);
    }
  }

  return values;
}

/** Parse SQLite CREATE TABLE DDL columns safely without regex backtracking. */
export function parseCreateTableColumns(ddl: string): SqliteColumnInfo[] {
  const openIdx = ddl.indexOf("(");
  const closeIdx = ddl.lastIndexOf(")");
  if (openIdx === -1 || closeIdx <= openIdx) return [];
  const body = ddl.slice(openIdx + 1, closeIdx);

  const parts: string[] = [];
  let depth = 0;
  let inQuote: string | null = null;
  let current = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inQuote) {
      current += ch;
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      current += ch;
    } else if (ch === "(") {
      depth += 1;
      current += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  const columns: SqliteColumnInfo[] = [];
  const tableConstraintPrefixes = [
    "PRIMARY KEY",
    "FOREIGN KEY",
    "UNIQUE",
    "CHECK",
    "CONSTRAINT",
  ];

  for (const part of parts) {
    const upper = part.toUpperCase();
    if (tableConstraintPrefixes.some((p) => upper.startsWith(p))) {
      continue;
    }
    const trimmed = part.trim();
    if (!trimmed) continue;

    let name = "";
    let rest = "";
    if (
      trimmed.startsWith('"') ||
      trimmed.startsWith("`") ||
      trimmed.startsWith("[")
    ) {
      const endChar = trimmed[0] === "[" ? "]" : trimmed[0]!;
      const endIdx = trimmed.indexOf(endChar, 1);
      if (endIdx > 1) {
        name = trimmed.slice(1, endIdx);
        rest = trimmed.slice(endIdx + 1).trim();
      }
    } else {
      const spaceIdx = trimmed.search(/\s/);
      if (spaceIdx === -1) {
        name = trimmed;
      } else {
        name = trimmed.slice(0, spaceIdx);
        rest = trimmed.slice(spaceIdx).trim();
      }
    }
    if (!name) continue;
    const typeToken = rest.split(/\s+/)[0] ?? "";
    const upperRest = rest.toUpperCase();
    const isKeyword = [
      "PRIMARY",
      "NOT",
      "NULL",
      "UNIQUE",
      "DEFAULT",
      "CHECK",
      "REFERENCES",
      "COLLATE",
      "GENERATED",
    ].includes(typeToken.toUpperCase());

    columns.push({
      name,
      type: isKeyword ? "ANY" : typeToken || "ANY",
      notNull: upperRest.includes("NOT NULL"),
      primaryKey: upperRest.includes("PRIMARY KEY"),
    });
  }
  return columns;
}

export class ReadOnlySqliteDatabase {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  readonly pageSize: number;
  readonly usableSize: number;
  readonly pageCount: number;
  readonly encoding: number;
  readonly encodingName: string;
  readonly journalMode: "delete-or-legacy" | "wal";
  readonly walDetected: boolean;
  readonly tables: readonly SqliteTableInfo[];

  private constructor(
    bytes: Uint8Array,
    pageSize: number,
    usableSize: number,
    pageCount: number,
    encoding: number,
    journalMode: "delete-or-legacy" | "wal",
    walDetected: boolean,
  ) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pageSize = pageSize;
    this.usableSize = usableSize;
    this.pageCount = pageCount;
    this.encoding = encoding;
    this.encodingName =
      encoding === 1
        ? "UTF-8"
        : encoding === 2
          ? "UTF-16le"
          : encoding === 3
            ? "UTF-16be"
            : "UTF-8";
    this.journalMode = journalMode;
    this.walDetected = walDetected;
    this.tables = this.loadSchema();
  }

  /**
   * Open an immutable byte copy of a SQLite3 database file.
   * Rejects corrupt files, oversized files, and WAL databases with an active non-empty WAL sidecar.
   */
  static openFromCopy(
    sourceBytes: Uint8Array,
    options?: { filePath?: string; walSidecarBytes?: number | null },
  ): ReadOnlySqliteDatabase {
    if (sourceBytes.byteLength > MAX_SQLITE_BYTES) {
      throw makeError(
        "RESOURCE_BUDGET_EXCEEDED",
        `SQLite file exceeds safe read-only inspection budget (${MAX_SQLITE_BYTES} bytes).`,
      );
    }
    if (sourceBytes.byteLength < 100) {
      throw makeError(
        "MALFORMED_DATA",
        "File is too small to be a valid SQLite3 database.",
      );
    }

    // Create an immutable detached copy
    const copy = new Uint8Array(sourceBytes.byteLength);
    copy.set(sourceBytes);

    const magic = new TextDecoder("ascii").decode(copy.subarray(0, 16));
    if (magic !== SQLITE_MAGIC) {
      throw makeError(
        "MALFORMED_DATA",
        "File does not have a valid SQLite format 3 magic header.",
      );
    }

    const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    const rawPageSize = view.getUint16(16, false);
    const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    if (
      pageSize < 512 ||
      pageSize > 65536 ||
      (pageSize & (pageSize - 1)) !== 0
    ) {
      throw makeError(
        "MALFORMED_DATA",
        `Invalid SQLite page size: ${pageSize}.`,
      );
    }

    const formatWrite = copy[18]!;
    const formatRead = copy[19]!;
    const reservedSpace = copy[20]!;
    const usableSize = pageSize - reservedSpace;
    if (usableSize < 480) {
      throw makeError("MALFORMED_DATA", "Invalid SQLite usable page size.");
    }

    const walDetected = formatWrite === 2 || formatRead === 2;
    if (
      walDetected &&
      options?.walSidecarBytes !== undefined &&
      options.walSidecarBytes !== null &&
      options.walSidecarBytes > 0
    ) {
      throw makeError(
        "WAL_INCONSISTENT",
        `Database "${options.filePath ?? "sqlite"}" uses WAL mode with an active uncheckpointed -wal file (${options.walSidecarBytes} bytes). Inspection is blocked to avoid returning stale or inconsistent records.`,
      );
    }

    const headerPageCount = view.getUint32(28, false);
    const actualPageCount = Math.floor(copy.byteLength / pageSize);
    const pageCount =
      headerPageCount > 0
        ? Math.min(headerPageCount, actualPageCount)
        : actualPageCount;
    if (pageCount < 1) {
      throw makeError(
        "MALFORMED_DATA",
        "SQLite database contains no complete pages.",
      );
    }

    const encoding = view.getUint32(56, false) || 1;
    return new ReadOnlySqliteDatabase(
      copy,
      pageSize,
      usableSize,
      pageCount,
      encoding,
      walDetected ? "wal" : "delete-or-legacy",
      walDetected,
    );
  }

  getSummary(filePath: string): SqliteInspectSummary {
    return {
      filePath,
      fileBytes: this.bytes.byteLength,
      pageSize: this.pageSize,
      pageCount: this.pageCount,
      encoding: this.encodingName,
      journalMode: this.journalMode,
      walDetected: this.walDetected,
      readOnlyVerified: true,
      tables: this.tables,
    };
  }

  private getPageSlice(pageNumber: number): Uint8Array {
    if (pageNumber < 1 || pageNumber > this.pageCount) {
      throw makeError(
        "MALFORMED_DATA",
        `SQLite page number out of range: ${pageNumber}.`,
      );
    }
    const start = (pageNumber - 1) * this.pageSize;
    return this.bytes.subarray(start, start + this.pageSize);
  }

  private assemblePayload(
    pageBytes: Uint8Array,
    localStart: number,
    totalPayloadSize: number,
  ): Uint8Array {
    const u = this.usableSize;
    const maxLocal = u - 35;
    const minLocal = Math.floor(((u - 12) * 32) / 255) - 23;
    let localSize = totalPayloadSize;
    if (totalPayloadSize > maxLocal) {
      const k = minLocal + ((totalPayloadSize - minLocal) % (u - 4));
      localSize = k <= maxLocal ? k : minLocal;
    }

    if (localStart + localSize > pageBytes.length) {
      throw makeError(
        "MALFORMED_DATA",
        "SQLite cell payload exceeds page boundary.",
      );
    }

    if (localSize === totalPayloadSize) {
      return pageBytes.subarray(localStart, localStart + localSize);
    }

    const assembled = new Uint8Array(totalPayloadSize);
    assembled.set(pageBytes.subarray(localStart, localStart + localSize), 0);
    let written = localSize;

    const pView = new DataView(
      pageBytes.buffer,
      pageBytes.byteOffset,
      pageBytes.byteLength,
    );
    let nextOverflow = pView.getUint32(localStart + localSize, false);
    let hops = 0;
    const visitedOverflow = new Set<number>();

    while (nextOverflow !== 0 && written < totalPayloadSize) {
      hops += 1;
      if (hops > MAX_OVERFLOW_CHAIN || visitedOverflow.has(nextOverflow)) {
        throw makeError(
          "MALFORMED_DATA",
          "SQLite overflow chain cycle or safety limit exceeded.",
        );
      }
      visitedOverflow.add(nextOverflow);
      const ovPage = this.getPageSlice(nextOverflow);
      const ovView = new DataView(
        ovPage.buffer,
        ovPage.byteOffset,
        ovPage.byteLength,
      );
      nextOverflow = ovView.getUint32(0, false);
      const chunkLen = Math.min(u - 4, totalPayloadSize - written);
      assembled.set(ovPage.subarray(4, 4 + chunkLen), written);
      written += chunkLen;
    }

    return assembled;
  }

  private walkTableBTree(
    pageNumber: number,
    onCell: (cell: ParsedCell) => boolean,
    depth = 0,
    visited = new Set<number>(),
  ): boolean {
    if (depth > MAX_TREE_DEPTH || visited.has(pageNumber)) {
      throw makeError(
        "MALFORMED_DATA",
        "SQLite B-tree cycle or excessive depth detected.",
      );
    }
    visited.add(pageNumber);

    const page = this.getPageSlice(pageNumber);
    const headerOffset = pageNumber === 1 ? 100 : 0;
    const pageType = page[headerOffset]!;
    const pView = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const cellCount = pView.getUint16(headerOffset + 3, false);

    if (pageType === 0x05) {
      // Interior table B-tree page
      const rightMost = pView.getUint32(headerOffset + 8, false);
      const ptrStart = headerOffset + 12;
      for (let i = 0; i < cellCount; i += 1) {
        const cellOffset = pView.getUint16(ptrStart + i * 2, false);
        if (cellOffset + 4 > page.length) {
          throw makeError(
            "MALFORMED_DATA",
            "Invalid interior B-tree cell pointer.",
          );
        }
        const leftChild = pView.getUint32(cellOffset, false);
        const keepGoing = this.walkTableBTree(
          leftChild,
          onCell,
          depth + 1,
          visited,
        );
        if (!keepGoing) return false;
      }
      if (rightMost > 0) {
        return this.walkTableBTree(rightMost, onCell, depth + 1, visited);
      }
      return true;
    }

    if (pageType === 0x0d) {
      // Leaf table B-tree page
      const ptrStart = headerOffset + 8;
      for (let i = 0; i < cellCount; i += 1) {
        const cellOffset = pView.getUint16(ptrStart + i * 2, false);
        const payloadSizeVar = readVarint(page, cellOffset);
        const rowidVar = readVarint(page, payloadSizeVar.next);
        const payload = this.assemblePayload(
          page,
          rowidVar.next,
          Number(payloadSizeVar.value),
        );
        const values = parseRecordPayload(payload, this.encoding);
        const keepGoing = onCell({ rowid: rowidVar.value, values });
        if (!keepGoing) return false;
      }
      return true;
    }

    // Empty or non-table page (e.g., index page)
    return true;
  }

  private loadSchema(): SqliteTableInfo[] {
    const rawTables: {
      name: string;
      type: "table" | "view";
      rootPage: number;
      sql: string;
    }[] = [];
    const rawIndexes: { tableName: string; name: string; sql: string }[] = [];

    this.walkTableBTree(1, (cell) => {
      const [type, name, tblName, rootPage, sql] = cell.values;
      if (typeof name !== "string" || typeof sql !== "string") return true;
      if (name.startsWith("sqlite_")) return true;
      if (type === "table" || type === "view") {
        rawTables.push({
          name,
          type,
          rootPage: typeof rootPage === "number" ? rootPage : 0,
          sql,
        });
      } else if (type === "index" && typeof tblName === "string") {
        rawIndexes.push({ tableName: tblName, name, sql });
      }
      return true;
    });

    return rawTables.map((t) => {
      const withoutRowId = /\bWITHOUT\s+ROWID\b/i.test(t.sql);
      const isVirtual = /\bCREATE\s+VIRTUAL\s+TABLE\b/i.test(t.sql);
      const unsupportedReason = withoutRowId
        ? "WITHOUT ROWID tables use index B-trees and are not yet supported by the read-only B-tree row reader (schema & DDL shown above)."
        : isVirtual
          ? "Virtual tables require executable SQLite extensions and are intentionally disabled in read-only mode."
          : undefined;
      return {
        name: t.name,
        type: t.type,
        rootPage: t.rootPage,
        sql: t.sql,
        columns: parseCreateTableColumns(t.sql),
        indexes: rawIndexes
          .filter((idx) => idx.tableName === t.name)
          .map((idx) => ({ name: idx.name, sql: idx.sql })),
        ...(withoutRowId ? { withoutRowId: true } : {}),
        ...(unsupportedReason ? { unsupportedReason } : {}),
      };
    });
  }

  /**
   * Read paginated rows from a table with optional bounded substring search.
   */
  readTableRows(
    tableName: string,
    options?: {
      offset?: number;
      limit?: number;
      search?: string;
      maxScanRows?: number;
    },
  ): SqliteQueryPage {
    const table = this.tables.find(
      (t) => t.name === tableName && t.type === "table",
    );
    if (!table) {
      throw makeError("NOT_FOUND", `Table "${tableName}" not found.`);
    }
    if (table.unsupportedReason) {
      throw makeError("UNSUPPORTED_CAPABILITY", table.unsupportedReason);
    }
    if (table.rootPage < 1) {
      throw makeError(
        "NOT_FOUND",
        `Table "${tableName}" has no readable root page.`,
      );
    }

    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
    const maxScan = Math.min(
      25_000,
      Math.max(limit + offset, options?.maxScanRows ?? 5000),
    );
    const query = (options?.search ?? "").trim().toLowerCase();

    const columnNames =
      table.columns.length > 0 ? table.columns.map((c) => c.name) : ["rowid"];
    const intPkIndex = table.columns.findIndex(
      (c) => c.primaryKey && c.type.toUpperCase().startsWith("INT"),
    );

    const rows: (readonly unknown[])[] = [];
    let matchedCount = 0;
    let scannedRows = 0;
    let hasMore = false;

    this.walkTableBTree(table.rootPage, (cell) => {
      if (scannedRows >= maxScan) {
        hasMore = true;
        return false;
      }
      scannedRows += 1;

      const row = [...cell.values];
      if (
        intPkIndex >= 0 &&
        (row[intPkIndex] === null || row[intPkIndex] === undefined)
      ) {
        row[intPkIndex] = Number(cell.rowid);
      }

      if (query) {
        const hit = row.some(
          (val) =>
            val !== null &&
            val !== undefined &&
            String(val).toLowerCase().includes(query),
        );
        if (!hit) return true;
      }

      if (matchedCount < offset) {
        matchedCount += 1;
        return true;
      }

      if (rows.length < limit) {
        rows.push(row);
        matchedCount += 1;
        return true;
      }

      hasMore = true;
      return false;
    });

    return {
      tableName: table.name,
      columns: columnNames,
      rows,
      offset,
      limit,
      hasMore,
      scannedRows,
    };
  }
}

export function exportSqliteRowsAsCsv(page: SqliteQueryPage): string {
  const escapeCsv = (val: unknown): string => {
    const str = val === null || val === undefined ? "" : String(val);
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const header = page.columns.map(escapeCsv).join(",");
  const lines = page.rows.map((r) => r.map(escapeCsv).join(","));
  return [header, ...lines].join("\n");
}
