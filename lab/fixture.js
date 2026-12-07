const output = document.getElementById("output");
let lockWorker = null;
let isLocked = false;

async function writeOpfsFile(root, pathParts, data) {
  let dir = root;
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(pathParts[i], { create: true });
  }
  const fh = await dir.getFileHandle(pathParts[pathParts.length - 1], {
    create: true,
  });
  const writable = await fh.createWritable();
  await writable.write(data);
  await writable.close();
}

async function seedAll() {
  const payload512k = new Uint8Array(512 * 1024);
  for (let i = 0; i < payload512k.length; i += 4096) {
    payload512k[i] = (i / 4096) % 251;
  }

  // 1. Local Storage & Session Storage (including synthetic sensitive key for masking tests)
  localStorage.setItem("frildisk-lab-origin", window.location.origin);
  localStorage.setItem("frildisk-lab-config", JSON.stringify({ mode: "synthetic", version: 2 }));
  localStorage.setItem("syntheticAuthToken", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.syntheticSignatureValue12345");
  sessionStorage.setItem("frildisk-session-tab", `session-${window.location.port || "default"}`);
  sessionStorage.setItem("syntheticSessionSecret", "synthetic-session-only-value");

  // 2. Synthetic Cookie (MUST be preserved by FrilDisk cleanup!)
  document.cookie = "frildisk_lab_session=synthetic_cookie_preserved; SameSite=Lax; Path=/";

  // 3. OPFS nested files, duplicates, AI artifacts, SQLite DBs, malformed & untrusted SVG
  const root = await navigator.storage.getDirectory();
  await writeOpfsFile(root, ["docs", "readme.txt"], "FrilDisk synthetic text fixture.\nLine 2.\n");
  await writeOpfsFile(root, ["docs", "config.json"], JSON.stringify({ app: "frildisk-lab", items: [1, 2, 3] }, null, 2));
  await writeOpfsFile(
    root,
    ["untrusted", "xss-test.svg"],
    '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__frildisk_xss = true;</script><circle cx="10" cy="10" r="8"/></svg>',
  );
  await writeOpfsFile(root, ["malformed", "broken.json"], "{not valid json [[[");
  await writeOpfsFile(root, ["malformed", "corrupt.sqlite"], new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00]));

  // Duplicate files for duplicate detection test
  const dupPayload = new Uint8Array(32 * 1024).fill(0x5a);
  await writeOpfsFile(root, ["duplicates", "copy-a.bin"], dupPayload);
  await writeOpfsFile(root, ["duplicates", "nested", "copy-b.bin"], dupPayload);

  // Synthetic AI model artifacts with real headers (never executed)
  const gguf = new Uint8Array(128);
  gguf.set([0x47, 0x47, 0x55, 0x46, 0x03, 0x00, 0x00, 0x00]); // GGUF v3
  await writeOpfsFile(root, ["models", "tiny-synthetic.gguf"], gguf);

  const onnx = new Uint8Array(128);
  onnx.set([0x08, 0x09, 0x12, 0x08]); // Protobuf field 1 ir_version = 9
  await writeOpfsFile(root, ["models", "tiny-synthetic.onnx"], onnx);

  const wasm = new Uint8Array(128);
  wasm.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // WASM v1
  await writeOpfsFile(root, ["models", "runtime-synthetic.wasm"], wasm);

  // Real SQLite3 database + WAL SQLite database fetched from lab server
  const [stdRes, walRes, walSidecarRes, pngRes] = await Promise.all([
    fetch("/fixtures/sample.sqlite"),
    fetch("/fixtures/wal-sample.sqlite"),
    fetch("/fixtures/wal-sample.sqlite-wal"),
    fetch("/fixtures/pixel.png"),
  ]);
  await writeOpfsFile(root, ["db", "sample.sqlite"], new Uint8Array(await stdRes.arrayBuffer()));
  await writeOpfsFile(root, ["db", "wal-sample.sqlite"], new Uint8Array(await walRes.arrayBuffer()));
  await writeOpfsFile(root, ["db", "wal-sample.sqlite-wal"], new Uint8Array(await walSidecarRes.arrayBuffer()));
  await writeOpfsFile(root, ["media", "pixel.png"], new Uint8Array(await pngRes.arrayBuffer()));

  // 4. Cache Storage (normal + JSON + sensitive header + cross-origin opaque)
  const cache = await caches.open("frildisk-lab-cache");
  await cache.put(
    "/fixtures/synthetic.bin",
    new Response(payload512k, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload512k.byteLength),
        Authorization: "Bearer synthetic-secret-header-token",
      },
    }),
  );
  const apiRes = await fetch("/fixtures/api-sample.json");
  await cache.put("/fixtures/api-sample.json", apiRes.clone());

  // Cross-origin opaque response (alternate port)
  const otherPort = window.location.port === "4173" ? "4174" : "4173";
  try {
    const opaqueRes = await fetch(`http://localhost:${otherPort}/fixtures/opaque-asset.txt`, {
      mode: "no-cors",
    });
    await cache.put(`http://localhost:${otherPort}/fixtures/opaque-asset.txt`, opaqueRes);
  } catch {
    // Second lab server may not be running in single-port mode
  }

  // 5. IndexedDB with object stores, indexes, structured clone types & Blob/ArrayBuffer
  await new Promise((resolve, reject) => {
    const request = indexedDB.open("frildisk-lab-db", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("fixtures")) {
        const store = db.createObjectStore("fixtures", { keyPath: "id" });
        store.createIndex("by_kind", "kind", { unique: false });
      }
      if (!db.objectStoreNames.contains("blobs")) {
        db.createObjectStore("blobs");
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(["fixtures", "blobs"], "readwrite");
      const store = tx.objectStore("fixtures");
      store.put({
        id: "structured-1",
        kind: "structured-clone",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        tags: new Set(["local", "synthetic"]),
        meta: new Map([["env", "lab"], ["port", window.location.port]]),
        pattern: /frildisk-\d+/i,
        bigCount: 9007199254740993n,
        authToken: "synthetic-idb-secret-token",
      });
      store.put({
        id: "record-2",
        kind: "normal",
        title: "Synthetic Note",
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
      });
      tx.objectStore("blobs").put(new Blob([payload512k], { type: "application/octet-stream" }), "fixture-blob");
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });

  // 6. Service Worker registration
  if ("serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    } catch {
      // ignore if restricted
    }
  }

  // 7. Storage Buckets (feature-detected)
  if ("storageBuckets" in navigator && navigator.storageBuckets) {
    try {
      const bucket = await navigator.storageBuckets.open("frildisk-lab-bucket", {
        durability: "relaxed",
      });
      const bCache = await bucket.caches.open("bucket-cache");
      await bCache.put("/bucket-item", new Response("synthetic-bucket-data"));
    } catch {
      // Bucket API optional
    }
  }
}

async function seedLargeFile() {
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle("large", { create: true });
  const fh = await folder.getFileHandle("large-4mb.bin", { create: true });
  const writable = await fh.createWritable();
  const chunk = new Uint8Array(1024 * 1024);
  for (let i = 0; i < 4; i += 1) {
    chunk.fill(i + 1);
    await writable.write(chunk);
  }
  await writable.close();
}

async function toggleLock() {
  if (!lockWorker) {
    lockWorker = new Worker("/lock-worker.js", { type: "module" });
  }
  const msg = await new Promise((resolve) => {
    lockWorker.onmessage = (e) => resolve(e.data);
    lockWorker.postMessage({ action: isLocked ? "unlock" : "lock" });
  });
  isLocked = msg.status === "locked" || msg.status === "already-locked";
  return msg;
}

async function clearSynthetic() {
  localStorage.clear();
  sessionStorage.clear();
  for (const name of await caches.keys()) {
    await caches.delete(name);
  }
  if (typeof indexedDB.databases === "function") {
    for (const db of await indexedDB.databases()) {
      if (db.name) indexedDB.deleteDatabase(db.name);
    }
  }
  const root = await navigator.storage.getDirectory();
  for await (const [name] of root.entries()) {
    try {
      await root.removeEntry(name, { recursive: true });
    } catch {
      // locked entry may fail intentionally
    }
  }
}

async function run(action) {
  try {
    const result = await action();
    const est = await navigator.storage.estimate();
    output.textContent = JSON.stringify(
      {
        origin: window.location.origin,
        cookiePresent: document.cookie.includes("frildisk_lab_session="),
        estimate: est,
        result: result ?? "ok",
      },
      null,
      2,
    );
  } catch (error) {
    output.textContent = `ERROR: ${String(error)}`;
  }
}

document.getElementById("seed").addEventListener("click", () => run(seedAll));
document.getElementById("seed-large").addEventListener("click", () => run(seedLargeFile));
document.getElementById("lock-file").addEventListener("click", () => run(toggleLock));
document.getElementById("estimate").addEventListener("click", () => run(async () => "estimated"));
document.getElementById("clear").addEventListener("click", () => run(clearSynthetic));
document.getElementById("navigate").addEventListener("click", () => {
  window.location.href = "/page-b";
});
document.getElementById("mount-iframe").addEventListener("click", () => {
  const container = document.getElementById("frame-container");
  container.textContent = "";
  const iframe = document.createElement("iframe");
  const targetHost = window.location.hostname === "localhost" ? "127.0.0.1" : "localhost";
  iframe.src = `http://${targetHost}:${window.location.port || "4173"}/frame.html`;
  iframe.title = "Cross-site partitioned storage frame";
  container.appendChild(iframe);
});

// Expose deterministic test hooks on window for automated Playwright tests
window.__frildiskLab = {
  seedAll,
  seedLargeFile,
  toggleLock,
  clearSynthetic,
};
