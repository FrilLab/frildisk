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
  const record = (phase, name, status, detail = "") => {
    results.push({ phase, name, status, detail });
    console.log(`[${status}] [${phase}] ${name}${detail ? ` — ${detail}` : ""}`);
  };

  try {
    // =========================================================================
    // PHASE A: Unmodified Production Build (Least-Privilege & Boundary Audit)
    // =========================================================================
    {
      const prodManifest = JSON.parse(
        readFileSync(join(EXTENSION_DIR, "manifest.json"), "utf-8"),
      );
      assert.equal(prodManifest.version, "1.99.2", "Expected CWS-compatible pre-release numeric version 1.99.2");
      assert.equal(prodManifest.version_name, "2.0.0-rc.2", "Expected version_name 2.0.0-rc.2");
      assert.equal(
        prodManifest.host_permissions,
        undefined,
        "Production manifest MUST NOT declare mandatory host_permissions",
      );
      assert.ok(
        !(prodManifest.permissions ?? []).includes("<all_urls>"),
        "Production manifest MUST NOT include <all_urls>",
      );
      assert.ok(
        !JSON.stringify(prodManifest).includes("wasm-unsafe-eval"),
        "Production manifest MUST NOT include wasm-unsafe-eval",
      );
      record("PROD-UNMODIFIED", "Manifest version, least-privilege & CSP audit", "PASS", `v=${prodManifest.version} (${prodManifest.version_name})`);

      const { context, userDataDir, extensionId } = await launchWithExtension(
        EXTENSION_DIR,
        executablePath,
      );
      try {
        const labTab = await context.newPage();
        await labTab.goto("http://localhost:4173/", { waitUntil: "networkidle" });

        // Open real Popup, Dashboard, Side Panel, and DevTools panel HTML
        const popup = await context.newPage();
        await popup.goto(`chrome-extension://${extensionId}/popup.html`, {
          waitUntil: "networkidle",
        });
        const popupHeading = await popup.locator("h1").textContent();
        assert.ok(popupHeading?.includes("FrilDisk"), "Popup failed to render FrilDisk title");
        record("PROD-UNMODIFIED", "MV3 load & Popup render", "PASS", `extId=${extensionId}`);

        const ping = await sendExtMsg(popup, { type: "PING" });
        assert.equal(ping.ok, true);
        assert.equal(ping.data.pong, true);

        // Verify optional permissions are NOT pre-granted in unmodified production build
        const stateRes = await sendExtMsg(popup, { type: "GET_STATE" });
        assert.equal(stateRes.ok, true);
        assert.equal(stateRes.data.capabilities.hasHostPermission, false);
        assert.equal(stateRes.data.capabilities.hasNotifications, false);
        assert.equal(stateRes.data.capabilities.hasAlarms, false);
        record("PROD-UNMODIFIED", "Optional permissions ungranted by default", "PASS");

        // Verify runtime request validation rejects malformed payloads at the boundary
        const malformedRes = await sendExtMsg(popup, {
          type: "EXECUTE_RESTORE_PLAN",
          planId: 12345,
          userConfirmed: "yes",
        });
        assert.equal(malformedRes.ok, false);
        assert.equal(malformedRes.error.code, "MALFORMED_DATA");
        const unknownTypeRes = await sendExtMsg(popup, { type: "NON_EXISTENT_OP" });
        assert.equal(unknownTypeRes.ok, false);
        assert.equal(unknownTypeRes.error.code, "INVALID_SENDER");
        record("PROD-UNMODIFIED", "Runtime schema validation rejects malformed requests", "PASS");

        // Verify least-privilege isolation: without optional host permission or toolbar activeTab click,
        // Chrome does not expose tab URLs to FrilDisk, and SCAN_OPEN_TABS skips unauthorized tabs.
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
          "PROD-UNMODIFIED",
          "Least-privilege isolation (no ungranted tab URL access)",
          "PASS",
          `skippedTargets=${openScanDenied.data.session.skippedTargets}`,
        );

        // Side panel & DevTools panel HTML load cleanly
        const sidepanel = await context.newPage();
        await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html`, {
          waitUntil: "networkidle",
        });
        const spText = await sidepanel.textContent("body");
        assert.ok(spText?.includes("FrilDisk Inspector"), "Side Panel did not render");

        const devtoolsPanel = await context.newPage();
        await devtoolsPanel.goto(`chrome-extension://${extensionId}/devtools-panel.html`, {
          waitUntil: "networkidle",
        });
        const dtText = await devtoolsPanel.textContent("body");
        assert.ok(dtText?.includes("FrilDisk"), "DevTools panel HTML did not render");
        record("PROD-UNMODIFIED", "Side Panel & DevTools Panel render cleanly", "PASS");
      } finally {
        await context.close();
        rmSync(userDataDir, { recursive: true, force: true });
      }
    }

    // =========================================================================
    // PHASE B: Authorized Localhost Test Harness
    // Note: Playwright headless Chromium cannot click Chrome's native toolbar
    // activeTab / permissions.request() OS dialog, so Phase B uses an isolated
    // temporary copy of the built extension with localhost-only host permissions
    // to exercise post-grant runtime execution paths. Phase A above tests the
    // unmodified production manifest without host_permissions.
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
        "HARNESS-LOCALHOST",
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

      // 2. OPFS Explorer: traversal, large 4MiB chunked read, XSS SVG inert check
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
      record("HARNESS-LOCALHOST", "OPFS traversal, 4 MiB chunked read & inert SVG XSS guard", "PASS");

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
      record("HARNESS-LOCALHOST", "IndexedDB discovery, structured clone, sensitive flag & no auto-creation", "PASS");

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
      record("HARNESS-LOCALHOST", "Cache Storage redaction & honest opaque response handling", "PASS");

      // 5. Web Storage Inspector: omits raw sensitive value unless revealSensitive=true
      const localItems = await sendExtMsg(dashboard, {
        type: "INSPECT_WEB_STORAGE_LIST",
        tabId: t4173.tabId,
        origin: t4173.origin,
        area: "local",
      });
      assert.equal(localItems.ok, true);
      const tokenItem = localItems.data.find((i) => i.key === "syntheticAuthToken");
      assert.equal(tokenItem?.isSensitive, true);
      assert.equal(
        tokenItem?.value,
        undefined,
        "Default Web Storage listing MUST omit raw sensitive value over IPC",
      );
      assert.ok(tokenItem?.redactedValue.startsWith("[REDACTED"));

      const localItemsRevealed = await sendExtMsg(dashboard, {
        type: "INSPECT_WEB_STORAGE_LIST",
        tabId: t4173.tabId,
        origin: t4173.origin,
        area: "local",
        revealSensitive: true,
      });
      assert.equal(localItemsRevealed.ok, true);
      const revealedToken = localItemsRevealed.data.find(
        (i) => i.key === "syntheticAuthToken",
      );
      assert.ok(
        typeof revealedToken?.value === "string" && revealedToken.value.length > 0,
        "Explicit revealSensitive=true should return raw sensitive value",
      );
      record("HARNESS-LOCALHOST", "Web Storage omits raw sensitive value by default & reveals on explicit opt-in", "PASS");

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
        "HARNESS-LOCALHOST",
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
      record("HARNESS-LOCALHOST", "Live UI read-only SQLite inspector on OPFS sample.sqlite", "PASS");

      // Go back to OPFS -> db -> click SQLite on wal-sample.sqlite and verify WAL rejection!
      await dashboard.getByRole("tab", { name: "OPFS" }).click();
      await dashboard.waitForTimeout(300);
      const walRow = dashboard.locator("tr", { hasText: "wal-sample.sqlite" }).first();
      await walRow.getByRole("button", { name: "SQLite", exact: true }).click();
      await dashboard.waitForTimeout(400);
      const walText = await dashboard.textContent("body");
      assert.ok(walText?.includes("WAL"), "SQLite inspector must reject active WAL database with clear warning");
      record("HARNESS-LOCALHOST", "Live UI SQLite inspector rejects active WAL database", "PASS");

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
      record("HARNESS-LOCALHOST", "Protected origin enforced in core cleanup engine", "PASS");

      // Unprotect 4174 for snapshot round-trip later
      await sendExtMsg(dashboard, {
        type: "SET_ORIGIN_PROTECTED",
        origin: "http://localhost:4174",
        protected: false,
      });

      // 8. Locked OPFS file + Risk Acknowledgement + Safe Scoped Cleanup + Single-Use + Cookie Preservation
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
      assert.equal(cleanPlan.data.disclosures.requiresRiskAcknowledgement, true);

      // Must block when riskAcknowledged=false for OPFS/IDB
      const unackExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: cleanPlan.data.id,
        userConfirmed: true,
        riskAcknowledged: false,
      });
      assert.equal(unackExec.ok, true);
      assert.equal(unackExec.data.status, "blocked");

      // Create fresh plan & execute with riskAcknowledged=true
      const cleanPlan2 = await sendExtMsg(dashboard, {
        type: "CREATE_CLEANUP_PLAN",
        origin: "http://localhost:4173",
        tabId: t4173.tabId,
        mode: "selective-cleanup",
        targets: ["cache-storage", "local-storage", "indexeddb", "opfs"],
      });
      assert.equal(cleanPlan2.data.status, "ready");

      const cleanExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: cleanPlan2.data.id,
        userConfirmed: true,
        riskAcknowledged: true,
      });
      assert.equal(cleanExec.ok, true);
      assert.equal(cleanExec.data.cookiesPreserved, true);
      assert.equal(cleanExec.data.physicalDiskRecovery, "unknown");

      // Duplicate execution of the same planId MUST be blocked (single-use)
      const duplicateCleanup = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: cleanPlan2.data.id,
        userConfirmed: true,
        riskAcknowledged: true,
      });
      assert.equal(duplicateCleanup.ok, false);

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
        "HARNESS-LOCALHOST",
        "Scoped cleanup isolation, risk-ack, single-use, locked OPFS & cookie preservation",
        "PASS",
        `status=${cleanExec.data.status}, logicalRemoved=${cleanExec.data.logicalRemovedBytes} B`,
      );

      // 9. Navigation & Same-Origin Reload invalidate pending cleanup plan (documentId binding)
      const navPlan = await sendExtMsg(dashboard, {
        type: "CREATE_CLEANUP_PLAN",
        origin: "http://localhost:4173",
        tabId: t4173.tabId,
        mode: "cache-cleanup",
        targets: ["cache-storage"],
      });
      assert.equal(navPlan.data.status, "ready");
      await tab4173.reload({ waitUntil: "networkidle" });
      await tab4173.waitForTimeout(200);
      const navExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_CLEANUP_PLAN",
        planId: navPlan.data.id,
        userConfirmed: true,
        riskAcknowledged: false,
      });
      assert.equal(
        navExec.data.status,
        "blocked",
        "Same-origin reload MUST invalidate documentId and block cleanup plan",
      );
      record("HARNESS-LOCALHOST", "Same-origin reload invalidates pinned documentId for cleanup", "PASS");

      // 10. Complete Snapshot Pagination (>500 OPFS files & >100 IDB records + Cache + Sensitive Exclusion)
      await tab4174.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const bulkDir = await root.getDirectoryHandle("bulk-520", { create: true });
        // Write 520 small OPFS files in parallel batches to test >500 pagination
        for (let batch = 0; batch < 520; batch += 40) {
          await Promise.all(
            Array.from({ length: 40 }, async (_, idx) => {
              const n = batch + idx;
              const fh = await bulkDir.getFileHandle(`f-${String(n).padStart(3, "0")}.txt`, {
                create: true,
              });
              const w = await fh.createWritable();
              await w.write(`file-${n}`);
              await w.close();
            }),
          );
        }

        // Write 130 IndexedDB records to test >100 cursor pagination
        await new Promise((resolvePromise, rejectPromise) => {
          const req = indexedDB.open("frildisk-lab-db");
          req.onerror = () => rejectPromise(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("fixtures", "readwrite");
            const store = tx.objectStore("fixtures");
            for (let i = 0; i < 130; i++) {
              store.put({ id: `bulk-${String(i).padStart(3, "0")}`, seq: i, label: `item-${i}` });
            }
            tx.oncomplete = () => {
              db.close();
              resolvePromise();
            };
            tx.onerror = () => {
              db.close();
              rejectPromise(tx.error);
            };
          };
        });
      });

      const exported = await sendExtMsg(dashboard, {
        type: "EXPORT_FULL_SNAPSHOT_DATA",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        kinds: ["local-storage", "opfs", "indexeddb", "cache-storage"],
      });
      assert.equal(exported.ok, true, `Snapshot export failed: ${JSON.stringify(exported)}`);
      assert.equal(exported.data.manifest.restorable, true);

      const exportedOpfs = exported.data.manifest.entries.filter((e) => e.kind === "opfs");
      assert.ok(
        exportedOpfs.length >= 520,
        `Expected >=520 OPFS files exported without 500 truncation, got ${exportedOpfs.length}`,
      );

      // Verify >100 IndexedDB records exported
      const idbEntry = exported.data.manifest.entries.find(
        (e) => e.kind === "indexeddb" && e.path === "frildisk-lab-db/fixtures",
      );
      assert.ok(idbEntry?.archivePath, "Expected IndexedDB store archive entry");
      const idbJson = JSON.parse(
        Buffer.from(exported.data.filesBase64[idbEntry.archivePath], "base64").toString("utf-8"),
      );
      assert.ok(
        idbJson.records.length >= 131,
        `Expected >=131 IDB records exported without 100 truncation, got ${idbJson.records.length}`,
      );

      // Verify Cache Storage exported non-opaque entries & honestly omitted opaque + sensitive keys
      const exportedCache = exported.data.manifest.entries.filter(
        (e) => e.kind === "cache-storage",
      );
      assert.ok(exportedCache.length >= 1, "Expected non-opaque Cache Storage entries exported");
      assert.equal(
        exported.data.manifest.completeness,
        "partial",
        "Manifest with omitted sensitive/opaque entries MUST declare completeness='partial'",
      );
      assert.ok(
        exported.data.manifest.omittedEntries.some(
          (o) =>
            o.kind === "local-storage" &&
            o.reason === "sensitive-excluded-by-default",
        ),
        "Expected sensitive localStorage key in omittedEntries by default",
      );
      assert.ok(
        exported.data.manifest.omittedEntries.some(
          (o) =>
            o.kind === "cache-storage" &&
            o.reason === "opaque-response-unreadable",
        ),
        "Expected opaque cache entry in omittedEntries",
      );
      record(
        "HARNESS-LOCALHOST",
        "Complete snapshot pagination (>500 OPFS, >100 IDB, Cache) & honest partial omissions",
        "PASS",
        `opfs=${exportedOpfs.length}, idbRecords=${idbJson.records.length}, cache=${exportedCache.length}, omitted=${exported.data.manifest.omittedEntries.length}`,
      );

      // 11. Trusted Restore Security: Tampered Payload, Post-Plan Conflict, Duplicate Use, Protected Origin, Same-Origin Reload
      // 11a. Tampered payload MUST be rejected by PREPARE_RESTORE_PLAN
      const firstOpfsArchive = exportedOpfs[0].archivePath;
      const tamperedPayloads = {
        ...exported.data.filesBase64,
        [firstOpfsArchive]: Buffer.from("TAMPERED-BYTES").toString("base64"),
      };
      const tamperedRes = await sendExtMsg(dashboard, {
        type: "PREPARE_RESTORE_PLAN",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: exported.data.manifest,
        conflictPolicy: "skip",
        payloads: tamperedPayloads,
      });
      assert.equal(tamperedRes.ok, false, "Tampered payload MUST fail SHA-256 verification");
      assert.equal(tamperedRes.error.code, "ARCHIVE_UNSAFE");

      // Delete selected items on 4174 so we can restore them and test live post-plan conflicts!
      await tab4174.evaluate(async () => {
        localStorage.removeItem("frildisk-lab-origin");
        const root = await navigator.storage.getDirectory();
        const docs = await root.getDirectoryHandle("docs");
        await docs.removeEntry("readme.txt");
        const bulk = await root.getDirectoryHandle("bulk-520");
        await bulk.removeEntry("f-000.txt");
        await caches.delete("frildisk-lab-cache");
      });

      // Prepare trusted background-owned restore plan (skip policy)
      const prepPlanRes = await sendExtMsg(dashboard, {
        type: "PREPARE_RESTORE_PLAN",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: exported.data.manifest,
        conflictPolicy: "skip",
        payloads: exported.data.filesBase64,
      });
      assert.equal(prepPlanRes.ok, true, `PREPARE_RESTORE_PLAN failed: ${JSON.stringify(prepPlanRes)}`);
      assert.equal(prepPlanRes.data.valid, true);

      // 11b. Create a NEW file between PREPARE and EXECUTE at `bulk-520/f-000.txt`!
      // Live conflict revalidation under `skip` MUST preserve the newly created content!
      await tab4174.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const bulk = await root.getDirectoryHandle("bulk-520");
        const fh = await bulk.getFileHandle("f-000.txt", { create: true });
        const w = await fh.createWritable();
        await w.write("CREATED-AFTER-PLAN");
        await w.close();
      });

      // 11c. Newly protected origin after PREPARE must block EXECUTE
      await sendExtMsg(dashboard, {
        type: "SET_ORIGIN_PROTECTED",
        origin: "http://localhost:4174",
        protected: true,
      });
      const protectedRestoreExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE_PLAN",
        planId: prepPlanRes.data.id,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      });
      assert.equal(protectedRestoreExec.ok, true);
      assert.equal(
        protectedRestoreExec.data.status,
        "blocked",
        "Protected origin added after PREPARE must block EXECUTE",
      );
      assert.ok(
        ["PROTECTED_ORIGIN", "NOT_FOUND"].includes(
          protectedRestoreExec.data.errors[0]?.code,
        ),
        `Expected PROTECTED_ORIGIN or invalidated NOT_FOUND, got ${JSON.stringify(protectedRestoreExec.data.errors)}`,
      );
      // Also verify PREPARE_RESTORE_PLAN while protected produces an invalid plan even under skip
      const prepWhileProtected = await sendExtMsg(dashboard, {
        type: "PREPARE_RESTORE_PLAN",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: exported.data.manifest,
        conflictPolicy: "skip",
        payloads: exported.data.filesBase64,
      });
      assert.equal(prepWhileProtected.ok, true);
      assert.equal(
        prepWhileProtected.data.valid,
        false,
        "Protected origin MUST block restore plan even under skip policy",
      );

      // Unprotect & prepare a fresh plan (previous plan was invalidated/blocked cleanly)
      await sendExtMsg(dashboard, {
        type: "SET_ORIGIN_PROTECTED",
        origin: "http://localhost:4174",
        protected: false,
      });
      // Re-remove f-000.txt so PREPARE sees it as missing, then re-create it AFTER PREPARE!
      await tab4174.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const bulk = await root.getDirectoryHandle("bulk-520");
        await bulk.removeEntry("f-000.txt");
      });
      const prepPlan2 = await sendExtMsg(dashboard, {
        type: "PREPARE_RESTORE_PLAN",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: exported.data.manifest,
        conflictPolicy: "skip",
        payloads: exported.data.filesBase64,
      });
      assert.equal(prepPlan2.ok, true);
      await tab4174.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const bulk = await root.getDirectoryHandle("bulk-520");
        const fh = await bulk.getFileHandle("f-000.txt", { create: true });
        const w = await fh.createWritable();
        await w.write("CREATED-AFTER-PLAN-2");
        await w.close();
      });

      const restoreExecRes = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE_PLAN",
        planId: prepPlan2.data.id,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      });
      assert.equal(restoreExecRes.ok, true, `EXECUTE_RESTORE_PLAN failed: ${JSON.stringify(restoreExecRes)}`);
      assert.ok(restoreExecRes.data.restoredCount >= 3);

      // Verify live conflict preserved CREATED-AFTER-PLAN-2, while deleted items & Cache Storage were restored!
      const verifyRestore = await tab4174.evaluate(async () => {
        const lsVal = localStorage.getItem("frildisk-lab-origin");
        const root = await navigator.storage.getDirectory();
        const bulk = await root.getDirectoryHandle("bulk-520");
        const f0 = await (await bulk.getFileHandle("f-000.txt")).getFile();
        const f0Text = await f0.text();
        const docs = await root.getDirectoryHandle("docs");
        const readme = await (await docs.getFileHandle("readme.txt")).getFile();
        const readmeText = await readme.text();
        const cache = await caches.open("frildisk-lab-cache");
        const keys = await cache.keys();
        return { lsVal, f0Text, readmeText, cacheCount: keys.length };
      });
      assert.equal(verifyRestore.lsVal, "http://localhost:4174");
      assert.equal(
        verifyRestore.f0Text,
        "CREATED-AFTER-PLAN-2",
        "Post-plan OPFS file MUST be preserved under skip conflict policy",
      );
      assert.ok(verifyRestore.readmeText.length > 0, "Deleted OPFS readme.txt must be restored");
      assert.ok(verifyRestore.cacheCount >= 1, "Deleted Cache Storage entries must be semantically restored");

      // 11d. Duplicate EXECUTE_RESTORE_PLAN on already-used planId MUST be blocked (single-use)
      const dupRestoreExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE_PLAN",
        planId: prepPlan2.data.id,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      });
      assert.equal(dupRestoreExec.ok, true);
      assert.equal(
        dupRestoreExec.data.status,
        "blocked",
        "Duplicate restore execution MUST be blocked",
      );
      assert.equal(dupRestoreExec.data.errors[0]?.code, "NOT_FOUND");

      // 11e. Same-origin reload invalidates restore plan documentId
      const prepPlanReload = await sendExtMsg(dashboard, {
        type: "PREPARE_RESTORE_PLAN",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: exported.data.manifest,
        conflictPolicy: "skip",
        payloads: exported.data.filesBase64,
      });
      assert.equal(prepPlanReload.ok, true);
      await tab4174.reload({ waitUntil: "networkidle" });
      await tab4174.waitForTimeout(200);
      const reloadRestoreExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE_PLAN",
        planId: prepPlanReload.data.id,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      });
      assert.equal(reloadRestoreExec.ok, true);
      assert.equal(
        reloadRestoreExec.data.status,
        "blocked",
        "Same-origin reload MUST invalidate pinned documentId and block restore",
      );
      assert.ok(
        ["STALE_DOCUMENT", "NOT_FOUND"].includes(
          reloadRestoreExec.data.errors[0]?.code,
        ),
        `Expected STALE_DOCUMENT or invalidated NOT_FOUND, got ${JSON.stringify(reloadRestoreExec.data.errors)}`,
      );
      record(
        "HARNESS-LOCALHOST",
        "Trusted Restore: SHA-256 tamper block, live post-plan skip, Cache restore, single-use, protected & reload invalidation",
        "PASS",
        `restored=${restoreExecRes.data.restoredCount}, skipped=${restoreExecRes.data.skippedCount}`,
      );

      // 12. Rules Engine: strict origin validation, honest skipped-permission, prepare-plan pending UI plans
      const badOriginRule = await sendExtMsg(dashboard, {
        type: "SAVE_RULE",
        rule: {
          id: "rule-bad-origin",
          name: "Invalid Origin",
          enabled: true,
          originPattern: "not-a-valid-origin",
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
      assert.equal(badOriginRule.ok, false, "Invalid rule origin pattern MUST be rejected");

      const wildcardAutoRule = await sendExtMsg(dashboard, {
        type: "SAVE_RULE",
        rule: {
          id: "rule-wildcard-auto",
          name: "Wildcard Auto Cleanup",
          enabled: true,
          originPattern: "*",
          category: "cache-storage",
          thresholdBytes: 1024,
          growthThresholdBytes: null,
          maxMeasurementAgeMinutes: 60,
          checkIntervalMinutes: 30,
          action: "auto-cache-cleanup",
          autoCleanupOptIn: true,
          excludeProtected: true,
          createdAt: Date.now(),
          lastEvaluatedAt: null,
          lastTriggeredAt: null,
        },
      });
      assert.equal(wildcardAutoRule.ok, false, "Wildcard auto-cache-cleanup MUST be rejected");

      // Notify rule WITHOUT notifications permission MUST honestly log skipped-permission (never false notified)
      const notifyRuleSave = await sendExtMsg(dashboard, {
        type: "SAVE_RULE",
        rule: {
          id: "rule-e2e-notify",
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
      assert.equal(notifyRuleSave.ok, true);

      // Prepare-plan rule MUST create a reviewable pending cleanup plan in GET_STATE.pendingPlans
      const planRuleSave = await sendExtMsg(dashboard, {
        type: "SAVE_RULE",
        rule: {
          id: "rule-e2e-plan",
          name: "E2E Prepare Cache Plan",
          enabled: true,
          originPattern: "http://localhost:4174",
          category: "total",
          thresholdBytes: 1024,
          growthThresholdBytes: null,
          maxMeasurementAgeMinutes: 60,
          checkIntervalMinutes: 30,
          action: "prepare-plan",
          autoCleanupOptIn: false,
          excludeProtected: true,
          createdAt: Date.now(),
          lastEvaluatedAt: null,
          lastTriggeredAt: null,
        },
      });
      assert.equal(planRuleSave.ok, true);

      const run1 = await sendExtMsg(dashboard, { type: "RUN_RULES_NOW" });
      assert.equal(run1.ok, true);
      assert.ok(
        run1.data.some((l) => l.ruleId === "rule-e2e-notify" && l.outcome === "skipped-permission"),
        `Expected skipped-permission when notifications not granted, got: ${JSON.stringify(run1.data)}`,
      );
      assert.ok(
        run1.data.some((l) => l.ruleId === "rule-e2e-plan" && l.outcome === "plan-prepared"),
        `Expected plan-prepared outcome, got: ${JSON.stringify(run1.data)}`,
      );
      const stateWithPlan = await sendExtMsg(dashboard, { type: "GET_STATE" });
      assert.ok(
        stateWithPlan.data.pendingPlans.some((p) => p.origin === "http://localhost:4174"),
        "Prepared rule cleanup plan must be visible in GET_STATE.pendingPlans",
      );

      const run2 = await sendExtMsg(dashboard, { type: "RUN_RULES_NOW" });
      assert.ok(
        run2.data.some((l) => l.ruleId === "rule-e2e-plan" && l.outcome === "skipped-deduplicated"),
        "Second run must deduplicate per-origin",
      );
      record(
        "HARNESS-LOCALHOST",
        "Rules Engine: invalid/wildcard rejection, honest skipped-permission, prepare-plan & per-origin deduplication",
        "PASS",
      );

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

    const prodCount = results.filter((r) => r.phase === "PROD-UNMODIFIED").length;
    const harnessCount = results.filter((r) => r.phase === "HARNESS-LOCALHOST").length;
    console.log(
      `\nReal Chromium E2E Summary: ${results.length}/${results.length} PASSED (${prodCount} unmodified-prod + ${harnessCount} localhost-harness).`,
    );
  } finally {
    for (const s of servers) s.close();
  }
}

runSuite().catch((err) => {
  console.error("Chromium E2E test failed:", err);
  process.exit(1);
});
