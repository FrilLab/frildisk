import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { startLabServers } from "../../lab/server.mjs";

const EXTENSION_DIR = resolve(".output/chrome-mv3");
const SCREENSHOT_DIR = resolve("docs/screenshots");

function findChromiumExecutable() {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH;
  }
  const macCache = join(homedir(), "Library/Caches/ms-playwright");
  const linuxCache = join(homedir(), ".cache/ms-playwright");
  for (const cacheDir of [macCache, linuxCache]) {
    if (!existsSync(cacheDir)) continue;
    const dirs = readdirSync(cacheDir)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidates = [
        join(
          cacheDir,
          d,
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        join(
          cacheDir,
          d,
          "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        join(cacheDir, d, "chrome-linux/chrome"),
        join(cacheDir, d, "chrome-linux64/chrome"),
      ];
      for (const c of candidates) {
        if (existsSync(c)) return c;
      }
    }
  }
  for (const sys of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ]) {
    if (existsSync(sys)) return sys;
  }
  return undefined;
}

async function launchWithExtension(extDir, executablePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), "frildisk-chrome-profile-"));
  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(executablePath ? { executablePath } : {}),
    headless: false,
    args: [
      "--headless=new",
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      "--no-sandbox",
      "--disable-gpu",
    ],
  });

  let sw = context.serviceWorkers()[0];
  if (!sw) {
    sw = await context.waitForEvent("serviceworker", { timeout: 15_000 });
  }
  const match = sw.url().match(/^chrome-extension:\/\/([^/]+)\//);
  assert.ok(match, `Unexpected service worker URL: ${sw.url()}`);
  const extensionId = match[1];
  return { context, userDataDir, extensionId };
}

async function sendExtMsg(page, message) {
  return await page.evaluate(async (msg) => {
    return await chrome.runtime.sendMessage(msg);
  }, message);
}

async function runSuite() {
  assert.ok(
    existsSync(join(EXTENSION_DIR, "manifest.json")),
    "Extension build missing. Run `pnpm build` first.",
  );

  const executablePath = findChromiumExecutable();
  console.log(`Using Chromium executable: ${executablePath ?? "playwright-default"}`);

  const servers = startLabServers([4173, 4174]);
  const results = [];
  const record = (name, status, detail = "") => {
    results.push({ name, status, detail });
    console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ""}`);
  };

  try {
    // =========================================================================
    // PHASE A: Unmodified Production Build (Least-Privilege Verification)
    // =========================================================================
    {
      const { context, userDataDir, extensionId } = await launchWithExtension(
        EXTENSION_DIR,
        executablePath,
      );
      try {
        const labTab = await context.newPage();
        await labTab.goto("http://localhost:4173/", { waitUntil: "networkidle" });

        // Open real Popup, Dashboard, and Side Panel
        const popup = await context.newPage();
        await popup.goto(`chrome-extension://${extensionId}/popup.html`, {
          waitUntil: "networkidle",
        });
        const popupHeading = await popup.locator("h1").textContent();
        assert.ok(popupHeading?.includes("FrilDisk"), "Popup failed to render FrilDisk title");
        record("Unmodified prod build: MV3 load & Popup render", "PASS", `extId=${extensionId}`);

        const ping = await sendExtMsg(popup, { type: "PING" });
        assert.equal(ping.ok, true);
        assert.equal(ping.data.pong, true);

        // Verify least-privilege isolation: without optional host permission or toolbar activeTab click,
        // Chrome does not even expose tab URLs to FrilDisk, and SCAN_OPEN_TABS skips unauthorized tabs.
        const tabsRes = await sendExtMsg(popup, { type: "LIST_OPEN_TABS" });
        assert.equal(tabsRes.ok, true);
        assert.equal(
          tabsRes.data.length,
          0,
          "Unmodified production build must not expose ungranted tab URLs",
        );

        const openScanDenied = await sendExtMsg(popup, {
          type: "SCAN_OPEN_TABS",
        });
        assert.equal(openScanDenied.ok, true);
        assert.equal(openScanDenied.data.records.length, 0);
        assert.ok(openScanDenied.data.session.skippedTargets >= 1);
        record(
          "Unmodified prod build: least-privilege isolation (no ungranted tab URL access)",
          "PASS",
          `skippedTargets=${openScanDenied.data.session.skippedTargets}`,
        );

        // Side panel & DevTools HTML load cleanly
        const sidepanel = await context.newPage();
        await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html`, {
          waitUntil: "networkidle",
        });
        const spText = await sidepanel.textContent("body");
        assert.ok(spText?.includes("FrilDisk Inspector"), "Side Panel did not render");
        record("Unmodified prod build: Side Panel renders", "PASS");
      } finally {
        await context.close();
        rmSync(userDataDir, { recursive: true, force: true });
      }
    }

    // =========================================================================
    // PHASE B: Authorized Localhost Scope (Simulating User Granting Lab Access)
    // =========================================================================
    const tempExtDir = mkdtempSync(join(tmpdir(), "frildisk-e2e-ext-"));
    cpSync(EXTENSION_DIR, tempExtDir, { recursive: true });
    const manifestPath = join(tempExtDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    manifest.host_permissions = [
      "http://localhost:4173/*",
      "http://localhost:4174/*",
    ];
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const { context, userDataDir, extensionId } = await launchWithExtension(
      tempExtDir,
      executablePath,
    );

    try {
      // Open two distinct origins & seed synthetic fixtures
      const tab4173 = await context.newPage();
      await tab4173.goto("http://localhost:4173/", { waitUntil: "networkidle" });
      await tab4173.evaluate(async () => {
        await window.__frildiskLab.seedAll();
        await window.__frildiskLab.seedLargeFile();
      });
      await tab4173.click("#mount-iframe");
      await tab4173.waitForTimeout(400);

      const tab4174 = await context.newPage();
      await tab4174.goto("http://localhost:4174/", { waitUntil: "networkidle" });
      await tab4174.evaluate(async () => {
        await window.__frildiskLab.seedAll();
      });

      // Open Dashboard
      const dashboard = await context.newPage();
      await dashboard.setViewportSize({ width: 1280, height: 820 });
      await dashboard.goto(`chrome-extension://${extensionId}/dashboard.html`, {
        waitUntil: "networkidle",
      });

      // 1. Scan open tabs (multi-origin)
      const scanRes = await sendExtMsg(dashboard, { type: "SCAN_OPEN_TABS" });
      assert.equal(scanRes.ok, true, `SCAN_OPEN_TABS failed: ${JSON.stringify(scanRes)}`);
      assert.equal(scanRes.data.records.length, 2, "Expected 2 distinct localhost origins scanned");
      const rec4173 = scanRes.data.records.find((r) => r.origin === "http://localhost:4173");
      const rec4174 = scanRes.data.records.find((r) => r.origin === "http://localhost:4174");
      assert.ok(rec4173 && rec4174, "Both 4173 and 4174 origins must be measured");
      assert.ok(
        (rec4173.measurement.estimatedTotalBytes ?? 0) > 4 * 1024 * 1024,
        `Expected >4 MiB usage on 4173, got ${rec4173.measurement.estimatedTotalBytes}`,
      );
      record(
        "Multi-origin open-tabs scanning (4173 & 4174)",
        "PASS",
        `4173=${rec4173.measurement.estimatedTotalBytes} B, 4174=${rec4174.measurement.estimatedTotalBytes} B`,
      );

      // Capture real Dashboard Overview screenshot with Treemap!
      mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await dashboard.reload({ waitUntil: "networkidle" });
      await dashboard.waitForTimeout(300);
      await dashboard.screenshot({
        path: join(SCREENSHOT_DIR, "dashboard-overview.png"),
      });

      const openTabsRes = await sendExtMsg(dashboard, { type: "LIST_OPEN_TABS" });
      const t4173 = openTabsRes.data.find((t) => t.origin === "http://localhost:4173");
      const t4174 = openTabsRes.data.find((t) => t.origin === "http://localhost:4174");

      // 2. OPFS Explorer: traversal, large 4MiB chunked read, XSS SVG inert check, SHA-256
      const opfsRoot = await sendExtMsg(dashboard, {
        type: "INSPECT_OPFS_LIST",
        tabId: t4173.tabId,
        origin: t4173.origin,
        path: "",
      });
      assert.equal(opfsRoot.ok, true);
      assert.ok(opfsRoot.data.some((e) => e.name === "db" && e.kind === "directory"));

      const svgPreview = await sendExtMsg(dashboard, {
        type: "INSPECT_OPFS_PREVIEW",
        tabId: t4173.tabId,
        origin: t4173.origin,
        path: "untrusted/xss-test.svg",
      });
      assert.equal(svgPreview.ok, true);
      assert.equal(svgPreview.data.mode, "text", "SVG must be previewed as inert text, never active image/HTML");
      const xssTriggered = await dashboard.evaluate(() => Boolean(window.__frildisk_xss));
      assert.equal(xssTriggered, false);

      const largeChunk = await sendExtMsg(dashboard, {
        type: "INSPECT_OPFS_READ_CHUNK",
        tabId: t4173.tabId,
        origin: t4173.origin,
        path: "large/large-4mb.bin",
        offset: 0,
        length: 256 * 1024,
      });
      assert.equal(largeChunk.ok, true);
      assert.equal(largeChunk.data.totalBytes, 4 * 1024 * 1024);
      assert.equal(largeChunk.data.done, false);
      record("OPFS traversal, 4 MiB chunked read & inert SVG XSS guard", "PASS");

      // 3. IndexedDB Inspector (structured clone, Blob, no auto-creation)
      const idbDbs = await sendExtMsg(dashboard, {
        type: "INSPECT_IDB_DATABASES",
        tabId: t4173.tabId,
        origin: t4173.origin,
      });
      assert.equal(idbDbs.ok, true);
      assert.ok(idbDbs.data.some((d) => d.name === "frildisk-lab-db"));

      const missingDb = await sendExtMsg(dashboard, {
        type: "INSPECT_IDB_RECORDS",
        tabId: t4173.tabId,
        origin: t4173.origin,
        dbName: "must-not-auto-create-db",
        storeName: "s",
        offset: 0,
        limit: 10,
      });
      assert.equal(missingDb.ok, false);
      assert.equal(missingDb.error.code, "NOT_FOUND");
      const dbsAfter = await sendExtMsg(dashboard, {
        type: "INSPECT_IDB_DATABASES",
        tabId: t4173.tabId,
        origin: t4173.origin,
      });
      assert.equal(
        dbsAfter.data.some((d) => d.name === "must-not-auto-create-db"),
        false,
        "Inspector must NEVER auto-create a non-existent database",
      );

      const idbRecords = await sendExtMsg(dashboard, {
        type: "INSPECT_IDB_RECORDS",
        tabId: t4173.tabId,
        origin: t4173.origin,
        dbName: "frildisk-lab-db",
        storeName: "fixtures",
        offset: 0,
        limit: 10,
      });
      assert.equal(idbRecords.ok, true);
      assert.equal(idbRecords.data.records.length, 2);
      assert.ok(idbRecords.data.records.some((r) => r.containsSensitiveKeys));
      record("IndexedDB discovery, structured clone, sensitive flag & no auto-creation", "PASS");

      // 4. Cache Storage Inspector (Authorization redaction & opaque response honesty)
      const cachesList = await sendExtMsg(dashboard, {
        type: "INSPECT_CACHES_LIST",
        tabId: t4173.tabId,
        origin: t4173.origin,
      });
      assert.equal(cachesList.ok, true);
      assert.ok(cachesList.data.some((c) => c.name === "frildisk-lab-cache"));

      const cacheEntries = await sendExtMsg(dashboard, {
        type: "INSPECT_CACHE_ENTRIES",
        tabId: t4173.tabId,
        origin: t4173.origin,
        cacheName: "frildisk-lab-cache",
        offset: 0,
        limit: 20,
      });
      assert.equal(cacheEntries.ok, true);
      const binEntry = cacheEntries.data.entries.find((e) =>
        e.url.includes("/fixtures/synthetic.bin"),
      );
      const authHeader = binEntry?.headers.find(
        (h) => h.name.toLowerCase() === "authorization",
      );
      assert.equal(authHeader?.redacted, true, "Authorization header must be redacted");
      const opaqueEntry = cacheEntries.data.entries.find((e) => e.opaque);
      assert.ok(opaqueEntry, "Expected cross-origin opaque cache entry");
      assert.equal(opaqueEntry.contentLength, null, "Opaque response size must be null, never 0");
      record("Cache Storage redaction & honest opaque response handling", "PASS");

      // 5. Web Storage Inspector (Local & Session Storage + masking)
      const localItems = await sendExtMsg(dashboard, {
        type: "INSPECT_WEB_STORAGE_LIST",
        tabId: t4173.tabId,
        origin: t4173.origin,
        area: "local",
      });
      assert.equal(localItems.ok, true);
      const tokenItem = localItems.data.find((i) => i.key === "syntheticAuthToken");
      assert.equal(tokenItem?.isSensitive, true);
      assert.ok(tokenItem?.redactedValue.startsWith("[REDACTED"));
      record("Web Storage listing & sensitive value masking", "PASS");

      // 6. PWA, Storage Buckets, Local AI Artifacts & Duplicate Detection
      const [pwaRes, bucketsRes, aiRes, dupRes] = await Promise.all([
        sendExtMsg(dashboard, {
          type: "INSPECT_PWA_SUMMARY",
          tabId: t4173.tabId,
          origin: t4173.origin,
        }),
        sendExtMsg(dashboard, {
          type: "INSPECT_STORAGE_BUCKETS",
          tabId: t4173.tabId,
          origin: t4173.origin,
        }),
        sendExtMsg(dashboard, {
          type: "INSPECT_AI_ARTIFACTS",
          tabId: t4173.tabId,
          origin: t4173.origin,
        }),
        sendExtMsg(dashboard, {
          type: "FIND_DUPLICATES",
          tabId: t4173.tabId,
          origin: t4173.origin,
        }),
      ]);
      assert.equal(pwaRes.ok, true);
      assert.equal(bucketsRes.ok, true);
      assert.equal(aiRes.ok, true);
      assert.ok(
        aiRes.data.some((a) => a.detectedFormat === "gguf" && a.verification === "header-verified"),
        "Expected header-verified GGUF artifact",
      );
      assert.ok(
        aiRes.data.some((a) => a.detectedFormat === "wasm" && a.verification === "header-verified"),
        "Expected header-verified WASM artifact",
      );
      assert.equal(dupRes.ok, true);
      assert.ok(
        dupRes.data.some((g) => g.entries.length === 2),
        "Expected duplicate group for copy-a.bin & copy-b.bin",
      );
      record(
        "PWA, Storage Buckets, header-verified Local AI & OPFS duplicate detection",
        "PASS",
        `buckets=${bucketsRes.data.length}, ai=${aiRes.data.length}, dupGroups=${dupRes.data.length}`,
      );

      // Capture Inspector screenshot & verify live SQLite read + WAL rejection in the UI!
      await dashboard.goto(`chrome-extension://${extensionId}/dashboard.html#inspector`, {
        waitUntil: "networkidle",
      });
      await dashboard.reload({ waitUntil: "networkidle" });
      await dashboard.waitForTimeout(400);
      await dashboard.screenshot({
        path: join(SCREENSHOT_DIR, "dashboard-inspector.png"),
      });

      // Click into `db` folder in OPFS Explorer, inspect real sample.sqlite, verify tables & rows!
      await dashboard.getByRole("button", { name: "db", exact: true }).click();
      await dashboard.waitForTimeout(300);
      const sqliteButtons = dashboard.getByRole("button", { name: "SQLite", exact: true });
      await sqliteButtons.first().click();
      await dashboard.waitForTimeout(400);
      const sqliteText = await dashboard.textContent("body");
      assert.ok(sqliteText?.includes("documents"), "SQLite inspector must discover 'documents' table");
      assert.ok(sqliteText?.includes("Model Card"), "SQLite inspector must display rows from sample.sqlite");
      record("Live UI read-only SQLite inspector on OPFS sample.sqlite", "PASS");

      // Go back to OPFS -> db -> click SQLite on wal-sample.sqlite and verify WAL rejection!
      await dashboard.getByRole("tab", { name: "OPFS" }).click();
      await dashboard.waitForTimeout(300);
      const walRow = dashboard.locator("tr", { hasText: "wal-sample.sqlite" }).first();
      await walRow.getByRole("button", { name: "SQLite", exact: true }).click();
      await dashboard.waitForTimeout(400);
      const walText = await dashboard.textContent("body");
      assert.ok(walText?.includes("WAL"), "SQLite inspector must reject active WAL database with clear warning");
      record("Live UI SQLite inspector rejects active WAL database", "PASS");

      // 7. Protected Origin Core Enforcement (4174)
      await sendExtMsg(dashboard, {
        type: "SET_ORIGIN_PROTECTED",
        origin: "http://localhost:4174",
        protected: true,
      });
      const blockedPlan = await sendExtMsg(dashboard, {
        type: "CREATE_CLEANUP_PLAN",
        origin: "http://localhost:4174",
        tabId: t4174.tabId,
        mode: "cache-cleanup",
        targets: ["cache-storage"],
      });
      assert.equal(blockedPlan.ok, true);
      assert.equal(blockedPlan.data.status, "invalidated");
      const blockedExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: blockedPlan.data.id,
        userConfirmed: true,
        riskAcknowledged: true,
      });
      assert.equal(blockedExec.data.status, "blocked");
      record("Protected origin enforced in core cleanup engine", "PASS");

      // Unprotect 4174 for snapshot round-trip later
      await sendExtMsg(dashboard, {
        type: "SET_ORIGIN_PROTECTED",
        origin: "http://localhost:4174",
        protected: false,
      });

      // 8. Locked OPFS file + Safe Scoped Cleanup + Multi-Origin Isolation + Cookie Preservation
      await tab4173.evaluate(async () => {
        await window.__frildiskLab.toggleLock();
      });

      const cleanPlan = await sendExtMsg(dashboard, {
        type: "CREATE_CLEANUP_PLAN",
        origin: "http://localhost:4173",
        tabId: t4173.tabId,
        mode: "selective-cleanup",
        targets: ["cache-storage", "local-storage", "indexeddb", "opfs"],
      });
      assert.equal(cleanPlan.ok, true);
      assert.equal(cleanPlan.data.status, "ready");

      const cleanExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: cleanPlan.data.id,
        userConfirmed: true,
        riskAcknowledged: false,
      });
      assert.equal(cleanExec.ok, true);
      assert.equal(cleanExec.data.cookiesPreserved, true);
      // Verify 4173 cookie IS preserved!
      const cookie4173 = await tab4173.evaluate(() => document.cookie);
      assert.ok(
        cookie4173.includes("frildisk_lab_session=synthetic_cookie_preserved"),
        `Cookie on 4173 was NOT preserved! got: ${cookie4173}`,
      );
      // Verify 4173 localStorage & caches WERE cleared!
      const ls4173 = await tab4173.evaluate(() => localStorage.length);
      const caches4173 = await tab4173.evaluate(async () => (await caches.keys()).length);
      assert.equal(ls4173, 0, "4173 localStorage should be cleared");
      assert.equal(caches4173, 0, "4173 Cache Storage should be cleared");
      // Verify 4174 storage IS COMPLETELY UNTOUCHED!
      const ls4174 = await tab4174.evaluate(() => localStorage.getItem("frildisk-lab-origin"));
      const caches4174 = await tab4174.evaluate(async () => (await caches.keys()).length);
      assert.equal(ls4174, "http://localhost:4174", "4174 localStorage must be untouched");
      assert.ok(caches4174 >= 1, "4174 Cache Storage must be untouched");

      // Unlock OPFS file cleanly
      await tab4173.evaluate(async () => {
        await window.__frildiskLab.toggleLock();
      });
      record(
        "Scoped cleanup isolation, locked OPFS handling & cookie preservation",
        "PASS",
        `status=${cleanExec.data.status}, reclaimed=${cleanExec.data.reclaimedBytes} B`,
      );

      // 9. Navigation invalidates pending cleanup plan
      const navPlan = await sendExtMsg(dashboard, {
        type: "CREATE_CLEANUP_PLAN",
        origin: "http://localhost:4173",
        tabId: t4173.tabId,
        mode: "cache-cleanup",
        targets: ["cache-storage"],
      });
      assert.equal(navPlan.data.status, "ready");
      await tab4173.goto("http://localhost:4173/page-b", { waitUntil: "networkidle" });
      await tab4173.waitForTimeout(200);
      const navExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: navPlan.data.id,
        userConfirmed: true,
        riskAcknowledged: false,
      });
      assert.equal(navExec.data.status, "blocked", "Navigated plan must be invalidated and blocked");
      record("Navigation invalidates pending cleanup plan", "PASS");

      // 10. Full Snapshot Export -> Modify -> Selective Restore Round-Trip on 4174
      const exported = await sendExtMsg(dashboard, {
        type: "EXPORT_FULL_SNAPSHOT_DATA",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        kinds: ["local-storage", "opfs"],
      });
      assert.equal(exported.ok, true);
      assert.equal(exported.data.manifest.restorable, true);

      // Delete a localStorage key & OPFS file on 4174, then restore from snapshot!
      await tab4174.evaluate(async () => {
        localStorage.removeItem("frildisk-lab-origin");
        const root = await navigator.storage.getDirectory();
        const docs = await root.getDirectoryHandle("docs");
        await docs.removeEntry("readme.txt");
      });

      const restorePlanRes = await sendExtMsg(dashboard, {
        type: "PLAN_RESTORE",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: exported.data.manifest,
        conflictPolicy: "skip",
      });
      assert.equal(restorePlanRes.ok, true);
      assert.equal(restorePlanRes.data.valid, true);

      const restoreExecRes = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        plan: restorePlanRes.data,
        payloads: exported.data.filesBase64,
        confirmed: true,
      });
      assert.equal(restoreExecRes.ok, true);
      assert.ok(restoreExecRes.data.restoredCount >= 2);

      const restoredLs = await tab4174.evaluate(() =>
        localStorage.getItem("frildisk-lab-origin"),
      );
      assert.equal(restoredLs, "http://localhost:4174", "LocalStorage key must be restored");
      record(
        "Full Snapshot export & selective restore round-trip",
        "PASS",
        `restored=${restoreExecRes.data.restoredCount}, skipped=${restoreExecRes.data.skippedCount}`,
      );

      // 11. Rules Engine live evaluation & deduplication
      const ruleSave = await sendExtMsg(dashboard, {
        type: "SAVE_RULE",
        rule: {
          id: "rule-e2e-1",
          name: "E2E High Usage Alert",
          enabled: true,
          originPattern: "http://localhost:4174",
          category: "total",
          thresholdBytes: 1024,
          growthThresholdBytes: null,
          maxMeasurementAgeMinutes: 60,
          checkIntervalMinutes: 30,
          action: "notify",
          autoCleanupOptIn: false,
          excludeProtected: true,
          createdAt: Date.now(),
          lastEvaluatedAt: null,
          lastTriggeredAt: null,
        },
      });
      assert.equal(ruleSave.ok, true);
      const run1 = await sendExtMsg(dashboard, { type: "RUN_RULES_NOW" });
      assert.equal(run1.ok, true);
      assert.ok(run1.data.some((l) => l.outcome === "notified"));
      const run2 = await sendExtMsg(dashboard, { type: "RUN_RULES_NOW" });
      assert.ok(run2.data.some((l) => l.outcome === "skipped-deduplicated"));
      record("Rules Engine evaluation & alert deduplication", "PASS");

      // Capture Popup screenshot with real measured data on 4174!
      await tab4174.bringToFront();
      const popup2 = await context.newPage();
      await popup2.setViewportSize({ width: 400, height: 540 });
      await popup2.goto(`chrome-extension://${extensionId}/popup.html`, {
        waitUntil: "networkidle",
      });
      await popup2.waitForTimeout(300);
      await popup2.screenshot({ path: join(SCREENSHOT_DIR, "popup.png") });
    } finally {
      await context.close();
      rmSync(userDataDir, { recursive: true, force: true });
      rmSync(tempExtDir, { recursive: true, force: true });
    }

    console.log(`\nReal Chromium E2E Summary: ${results.length}/${results.length} PASSED.`);
  } finally {
    for (const s of servers) s.close();
  }
}

runSuite().catch((err) => {
  console.error("Chromium E2E test failed:", err);
  process.exit(1);
});
