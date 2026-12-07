import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Build genuine SQLite3 binary fixtures (standard DELETE journal + active WAL). */
function buildSqliteFixtures() {
  const dir = mkdtempSync(join(tmpdir(), "frildisk-lab-sqlite-"));
  try {
    const stdPath = join(dir, "sample.sqlite");
    const db = new DatabaseSync(stdPath);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        category TEXT,
        size_bytes INTEGER,
        rating REAL,
        payload BLOB
      );
      CREATE INDEX idx_documents_category ON documents(category);
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const ins = db.prepare(
      "INSERT INTO documents (title, category, size_bytes, rating, payload) VALUES (?, ?, ?, ?, ?)",
    );
    ins.run("Model Card", "ai", 4096, 4.8, Buffer.from("synthetic-blob-1"));
    ins.run("Offline Notes", "notes", 1024, 4.5, Buffer.from("synthetic-blob-2"));
    ins.run("Cache Manifest", "pwa", 2048, 5.0, null);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
      "theme",
      "light",
    );
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(
      "sync_mode",
      "local-only",
    );
    db.close();
    const stdBytes = readFileSync(stdPath);

    // Build WAL-mode SQLite fixture with uncheckpointed WAL frames
    const walPath = join(dir, "wal-sample.sqlite");
    const walDb = new DatabaseSync(walPath);
    walDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE events (id INTEGER PRIMARY KEY, label TEXT);
      INSERT INTO events (label) VALUES ('pending-wal-row');
    `);
    const walDbBytes = readFileSync(walPath);
    let walSidecarBytes = Buffer.alloc(0);
    try {
      walSidecarBytes = readFileSync(`${walPath}-wal`);
    } catch {
      // fallback synthetic non-empty WAL marker if OS auto-checkpointed
      walSidecarBytes = Buffer.from([0x37, 0x7f, 0x06, 0x82, 0, 0, 0, 1]);
    }
    walDb.close();

    return { stdBytes, walDbBytes, walSidecarBytes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const page = await readFile(new URL("./index.html", import.meta.url));
const framePage = await readFile(new URL("./frame.html", import.meta.url));
const script = await readFile(new URL("./fixture.js", import.meta.url));
const swScript = await readFile(new URL("./sw.js", import.meta.url));
const lockWorkerScript = await readFile(
  new URL("./lock-worker.js", import.meta.url),
);
const { stdBytes, walDbBytes, walSidecarBytes } = buildSqliteFixtures();

// 1x1 blue PNG for safe raster image preview testing
const tinyPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export function startLabServers(ports = [4173, 4174]) {
  const servers = [];
  for (const port of ports) {
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const routes = {
        "/": ["text/html; charset=utf-8", page],
        "/page-b": ["text/html; charset=utf-8", page],
        "/frame.html": ["text/html; charset=utf-8", framePage],
        "/fixture.js": ["text/javascript; charset=utf-8", script],
        "/sw.js": ["text/javascript; charset=utf-8", swScript],
        "/lock-worker.js": ["text/javascript; charset=utf-8", lockWorkerScript],
        "/fixtures/sample.sqlite": ["application/x-sqlite3", stdBytes],
        "/fixtures/wal-sample.sqlite": ["application/x-sqlite3", walDbBytes],
        "/fixtures/wal-sample.sqlite-wal": [
          "application/octet-stream",
          walSidecarBytes,
        ],
        "/fixtures/pixel.png": ["image/png", tinyPng],
        "/fixtures/opaque-asset.txt": [
          "text/plain; charset=utf-8",
          Buffer.from("synthetic cross-origin opaque payload"),
        ],
        "/fixtures/api-sample.json": [
          "application/json; charset=utf-8",
          Buffer.from(
            JSON.stringify({
              synthetic: true,
              originPort: port,
              message: "FrilDisk synthetic cached API response",
            }),
          ),
        ],
      };

      const route = Object.hasOwn(routes, urlPath) ? routes[urlPath] : null;
      if (!route) {
        res.writeHead(404).end();
        return;
      }

      const headers = {
        "Content-Type": route[0],
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };

      if (urlPath === "/frame.html") {
        headers["Content-Security-Policy"] =
          "default-src 'self'; object-src 'none'; frame-ancestors http://localhost:4173 http://localhost:4174 http://127.0.0.1:4173 http://127.0.0.1:4174";
      } else if (urlPath === "/" || urlPath === "/page-b") {
        headers["Content-Security-Policy"] =
          "default-src 'self'; frame-src http://localhost:4173 http://localhost:4174 http://127.0.0.1:4173 http://127.0.0.1:4174; connect-src 'self' http://localhost:4173 http://localhost:4174 http://127.0.0.1:4173 http://127.0.0.1:4174; worker-src 'self'; object-src 'none'";
      }

      res.writeHead(200, headers).end(route[1]);
    });

    server.listen(port, "127.0.0.1", () => {
      console.log(`Lab: http://localhost:${port} (and http://127.0.0.1:${port})`);
    });
    servers.push(server);
  }
  return servers;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startLabServers();
}
