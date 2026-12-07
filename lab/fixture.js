const output = document.getElementById("output");
const payload = new Uint8Array(1024 * 1024);
async function seed() {
  localStorage.setItem("frildisk-lab", "synthetic");
  sessionStorage.setItem("frildisk-lab", "synthetic");
  document.cookie = "frildisk_lab=synthetic; SameSite=Lax; Path=/";
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle("frildisk-lab", { create: true });
  const file = await folder.getFileHandle("fixture.bin", { create: true });
  const writable = await file.createWritable();
  await writable.write(payload);
  await writable.close();
  const cache = await caches.open("frildisk-lab");
  await cache.put("/synthetic.bin", new Response(payload));
  await new Promise((resolve, reject) => {
    const request = indexedDB.open("frildisk-lab", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("fixtures");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("fixtures", "readwrite");
      transaction.objectStore("fixtures").put(new Blob([payload]), "fixture");
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  });
}
async function run(action) {
  try {
    await action();
    output.textContent = JSON.stringify(await navigator.storage.estimate(), null, 2);
  } catch (error) {
    output.textContent = String(error);
  }
}
document.getElementById("seed").addEventListener("click", () => run(seed));
document.getElementById("estimate").addEventListener("click", () => run(async () => {}));
