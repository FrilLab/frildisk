let accessHandle = null;

self.addEventListener("message", async (event) => {
  const { action } = event.data || {};
  try {
    if (action === "lock") {
      if (accessHandle) {
        self.postMessage({ status: "already-locked" });
        return;
      }
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle("locked", { create: true });
      const file = await folder.getFileHandle("active-lock.bin", {
        create: true,
      });
      accessHandle = await file.createSyncAccessHandle();
      const bytes = new TextEncoder().encode("synthetic-locked-opfs-file");
      accessHandle.write(bytes, { at: 0 });
      accessHandle.flush();
      self.postMessage({ status: "locked" });
    } else if (action === "unlock") {
      if (accessHandle) {
        accessHandle.close();
        accessHandle = null;
      }
      self.postMessage({ status: "unlocked" });
    }
  } catch (err) {
    self.postMessage({ status: "error", message: String(err) });
  }
});
