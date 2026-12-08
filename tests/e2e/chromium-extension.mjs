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
      assert.equal(prodManifest.version, "1.99.3", "Expected CWS-compatible pre-release numeric version 1.99.3");
      assert.equal(prodManifest.version_name, "2.0.0-rc.3", "Expected version_name 2.0.0-rc.3");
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

        // P0-8: Verify unmodified production permission containment, idempotent revoke & passive-scan gate
        const permState = await popup.evaluate(async () => {
          const hasHostBefore = await chrome.permissions.contains({
            origins: ["http://localhost:4173/*"],
          });
          const hasNotifBefore = await chrome.permissions.contains({
            permissions: ["notifications"],
          });
          const removeUngranted = await chrome.permissions.remove({
            origins: ["http://localhost:4173/*"],
          });
          const hasHostAfter = await chrome.permissions.contains({
            origins: ["http://localhost:4173/*"],
          });
          return {
            hasHostBefore,
            hasNotifBefore,
            removeUngranted,
            hasHostAfter,
          };
        });
        assert.equal(permState.hasHostBefore, false);
        assert.equal(permState.hasNotifBefore, false);
        assert.equal(permState.hasHostAfter, false);

        // Enable passiveScanEnabled in Settings on unmodified prod build & reload labTab -> MUST NOT scan ungranted origin!
        await sendExtMsg(popup, {
          type: "UPDATE_SETTINGS",
          patch: { passiveScanEnabled: true },
        });
        await labTab.reload({ waitUntil: "networkidle" });
        await labTab.waitForTimeout(350);
        const stateAfterPassive = await sendExtMsg(popup, { type: "GET_STATE" });
        assert.equal(
          stateAfterPassive.data.origins.length,
          0,
          "Passive scanning MUST NOT record ungranted origins on unmodified production build",
        );

        // P0-8: Verify stale/unknown plan IDs fail closed (simulating post-SW-restart in-memory clearance)
        const stalePlanAfterRestart = await sendExtMsg(popup, {
          type: "EXECUTE_RESTORE_PLAN",
          planId: "restore-sw-restarted-nonexistent",
          userConfirmed: true,
          overwriteRiskAcknowledged: false,
        });
        assert.equal(stalePlanAfterRestart.ok, true);
        assert.equal(stalePlanAfterRestart.data.status, "blocked");
        assert.equal(stalePlanAfterRestart.data.errors[0]?.code, "NOT_FOUND");
        record("PROD-UNMODIFIED", "Permission containment, ungranted passive-scan block & post-SW-restart fail-closed plan check", "PASS");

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

      // P0-4 & P0-6: Full 4 MiB document-bound OPFS read session transfer
      const opfsSess = await sendExtMsg(dashboard, {
        type: "START_OPFS_READ_SESSION",
        tabId: t4173.tabId,
        origin: t4173.origin,
        path: "large/large-4mb.bin",
      });
      assert.equal(opfsSess.ok, true);
      let opfsStreamedBytes = 0;
      let opfsDone = false;
      while (!opfsDone) {
        const ch = await sendExtMsg(dashboard, {
          type: "READ_OPFS_SESSION_CHUNK",
          sessionId: opfsSess.data.sessionId,
          offset: opfsStreamedBytes,
          length: 256 * 1024,
        });
        assert.equal(ch.ok, true);
        opfsStreamedBytes += Buffer.from(ch.data.base64, "base64").byteLength;
        opfsDone = ch.data.done;
      }
      assert.equal(opfsStreamedBytes, 4 * 1024 * 1024);
      record(
        "HARNESS-LOCALHOST",
        "OPFS traversal, 4 MiB document-bound chunked download & inert SVG XSS guard",
        "PASS",
        `streamedOpfs=${opfsStreamedBytes} B`,
      );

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

      // 9. Navigation & Same-Origin Reload invalidate pending cleanup plan, OPFS download session & pinned Inspector mutation (P0-6)
      // Re-seed one OPFS file on 4173 so we can verify pinned reload protection on both download & delete
      await tab4173.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const fh = await root.getFileHandle("reload-guard.txt", { create: true });
        const w = await fh.createWritable();
        await w.write("MUST-SURVIVE-RELOAD");
        await w.close();
      });
      const pinnedBeforeReload = await sendExtMsg(dashboard, {
        type: "RESOLVE_INSPECTOR_CONTEXT",
        tabId: t4173.tabId,
        origin: "http://localhost:4173",
      });
      assert.equal(pinnedBeforeReload.ok, true);
      const dlSessBeforeReload = await sendExtMsg(dashboard, {
        type: "START_OPFS_READ_SESSION",
        tabId: t4173.tabId,
        origin: "http://localhost:4173",
        path: "reload-guard.txt",
        pinnedContext: pinnedBeforeReload.data.context,
      });
      assert.equal(dlSessBeforeReload.ok, true);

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
      const dlAfterReload = await sendExtMsg(dashboard, {
        type: "READ_OPFS_SESSION_CHUNK",
        sessionId: dlSessBeforeReload.data.sessionId,
        offset: 0,
        length: 64,
      });
      assert.equal(dlAfterReload.ok, false, "OPFS read session MUST fail closed after same-origin reload");
      assert.equal(dlAfterReload.error.code, "STALE_DOCUMENT");

      const delAfterReload = await sendExtMsg(dashboard, {
        type: "INSPECT_OPFS_DELETE",
        tabId: t4173.tabId,
        origin: "http://localhost:4173",
        path: "reload-guard.txt",
        confirmed: true,
        pinnedContext: pinnedBeforeReload.data.context,
        pinnedPartition: pinnedBeforeReload.data.partition,
      });
      assert.equal(delAfterReload.ok, false, "Pinned Inspector delete MUST fail closed after same-origin reload");
      assert.equal(delAfterReload.error.code, "STALE_DOCUMENT");
      const survivedText = await tab4173.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const f = await (await root.getFileHandle("reload-guard.txt")).getFile();
        return await f.text();
      });
      assert.equal(survivedText, "MUST-SURVIVE-RELOAD");
      record("HARNESS-LOCALHOST", "Same-origin reload invalidates cleanup, OPFS download session & pinned Inspector delete", "PASS");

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

      // 10b. P0-1, P0-2, P0-4, P0-7: Lossless >256 KiB IndexedDB + Multi-Variant Cache Streaming Backup & Chunked Restore
      await tab4174.evaluate(async () => {
        // Seed rich IndexedDB store with >256 KiB Blob, ArrayBuffer, Float64Array, DataView,
        // Uint8ClampedArray, BigInt64Array, BigUint64Array, Map, Set, Date, cycle, shared ref, and __frildisk_sc__ collision
        await new Promise((resolvePromise, rejectPromise) => {
          const req = indexedDB.open("frildisk-rc3-idb", 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            const store = db.createObjectStore("rich", { keyPath: "id" });
            store.createIndex("byKind", "kind", { unique: false });
          };
          req.onerror = () => rejectPromise(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("rich", "readwrite");
            const store = tx.objectStore("rich");

            const blobBytes = new Uint8Array(320 * 1024);
            for (let i = 0; i < blobBytes.length; i += 1) blobBytes[i] = (i * 29 + 3) & 0xff;
            const bigBlob = new Blob([blobBytes], { type: "application/x-fril-rc3" });

            const bigAb = new ArrayBuffer(280 * 1024);
            const abView = new Uint8Array(bigAb);
            for (let i = 0; i < abView.length; i += 1) abView[i] = (i * 17 + 1) & 0xff;

            const bigF64 = new Float64Array(36 * 1024); // 288 KiB
            for (let i = 0; i < bigF64.length; i += 1) bigF64[i] = i * 0.5 - 10;

            const dv = new DataView(new ArrayBuffer(16));
            dv.setUint32(0, 0xcafebabe, false);
            dv.setFloat64(8, 3.1415926535, true);

            const shared = { tag: "shared-rc3", n: 42 };
            const cycle = { label: "cycle-root" };
            cycle.self = cycle;
            const nestedMap = new Map([["nestedSet", new Set(["alpha", 99])]]);
            nestedMap.set("self", nestedMap);

            store.put({
              id: "rich-1",
              kind: "full-types",
              bigBlob,
              bigAb,
              bigF64,
              dv,
              clamped: new Uint8ClampedArray([1, 127, 255]),
              bi64: new BigInt64Array([-9007199254740993n, 9007199254740995n]),
              bu64: new BigUint64Array([0n, 18446744073709551615n]),
              dt: new Date(1_735_000_000_000),
              nestedMap,
              cycle,
              sharedA: shared,
              sharedB: shared,
              reserved: { __frildisk_sc__: "user-literal-rc3" },
            });
            store.put({ id: "rich-2", kind: "plain", note: "second-record" });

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

        // Seed multi-variant Cache Storage (Vary: X-Variant request header identity + query variants + 204 + sensitive header/query)
        const vCache = await caches.open("frildisk-variants-cache");
        await vCache.put(
          new Request("http://localhost:4174/api/greet", {
            headers: { "X-Variant": "ko" },
          }),
          new Response("Annyeong-KO", {
            status: 200,
            headers: { "Content-Type": "text/plain", Vary: "X-Variant" },
          }),
        );
        await vCache.put(
          new Request("http://localhost:4174/api/item?variant=a"),
          new Response("Variant-A", { status: 200, headers: { "Content-Type": "text/plain" } }),
        );
        await vCache.put(
          new Request("http://localhost:4174/api/item?variant=b"),
          new Response("Variant-B", { status: 200, headers: { "Content-Type": "text/plain" } }),
        );
        await vCache.put(
          new Request("http://localhost:4174/api/empty"),
          new Response(null, { status: 204, statusText: "No Content" }),
        );
        await vCache.put(
          new Request("http://localhost:4174/api/with-secret-header"),
          new Response("hdr-secret", {
            status: 200,
            headers: { "X-API-Key": "super-secret-api-key" },
          }),
        );
        await vCache.put(
          new Request("http://localhost:4174/api/secret?token=supersecret123"),
          new Response("secret-body", { status: 200 }),
        );
      });

      // Stream export via START_SNAPSHOT_EXPORT_SESSION -> NEXT_SNAPSHOT_EXPORT_CHUNK (P0-4!)
      const streamStart = await sendExtMsg(dashboard, {
        type: "START_SNAPSHOT_EXPORT_SESSION",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        kinds: ["indexeddb", "cache-storage"],
      });
      assert.equal(streamStart.ok, true, `Stream export start failed: ${JSON.stringify(streamStart)}`);
      const streamedChunks = new Map();
      let streamedManifest = null;
      let streamedExportBytes = 0;
      while (!streamedManifest) {
        const nextEv = await sendExtMsg(dashboard, {
          type: "NEXT_SNAPSHOT_EXPORT_CHUNK",
          sessionId: streamStart.data.sessionId,
        });
        assert.equal(nextEv.ok, true, `Stream chunk failed: ${JSON.stringify(nextEv)}`);
        if (nextEv.data.event === "entry-chunk") {
          const arr = streamedChunks.get(nextEv.data.archivePath) ?? [];
          if (nextEv.data.base64) {
            const buf = Buffer.from(nextEv.data.base64, "base64");
            arr.push(buf);
            streamedExportBytes += buf.byteLength;
          }
          streamedChunks.set(nextEv.data.archivePath, arr);
        } else {
          streamedManifest = nextEv.data.manifest;
        }
      }
      assert.ok(streamedManifest, "Streaming export must emit final manifest");
      assert.ok(
        streamedManifest.omittedEntries.some(
          (o) =>
            o.kind === "cache-storage" &&
            o.path.includes("with-secret-header") &&
            o.reason === "sensitive-excluded-by-default",
        ),
        "Cache entry with sensitive X-API-Key header MUST be omitted rather than silently stripped",
      );
      assert.ok(
        streamedManifest.omittedEntries.some(
          (o) =>
            o.kind === "cache-storage" &&
            o.path.includes("token=") &&
            o.reason === "sensitive-excluded-by-default",
        ),
        "Sensitive query param cache URL MUST be excluded by default",
      );
      assert.ok(
        streamedManifest.entries.some((e) => e.metadata?.binarySidecar === true),
        "Expected >64 KiB IndexedDB binaries exported as separate binarySidecar archive entries",
      );

      // P0-2: Rename conflict policy MUST be rejected for IndexedDB/Cache manifest
      const renameStart = await sendExtMsg(dashboard, {
        type: "START_RESTORE_STAGING",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: streamedManifest,
        conflictPolicy: "rename",
      });
      assert.equal(renameStart.ok, true);
      for (const entry of streamedManifest.entries) {
        if (!entry.archivePath) continue;
        const fullBuf = Buffer.concat(streamedChunks.get(entry.archivePath) ?? []);
        const ap = await sendExtMsg(dashboard, {
          type: "APPEND_RESTORE_CHUNK",
          sessionId: renameStart.data.sessionId,
          archivePath: entry.archivePath,
          base64: fullBuf.toString("base64"),
          done: true,
        });
        assert.equal(ap.ok, true);
      }
      const renamePlan = await sendExtMsg(dashboard, {
        type: "FINALIZE_RESTORE_PLAN",
        sessionId: renameStart.data.sessionId,
      });
      assert.equal(renamePlan.ok, true);
      assert.equal(
        renamePlan.data.valid,
        false,
        "Conflict policy 'rename' MUST be rejected for IndexedDB & Cache Storage manifests",
      );

      // Clear frildisk-rc3-idb/rich AND frildisk-variants-cache, then restore via chunked staging!
      await tab4174.evaluate(async () => {
        await caches.delete("frildisk-variants-cache");
        await new Promise((resolvePromise, rejectPromise) => {
          const req = indexedDB.open("frildisk-rc3-idb");
          req.onerror = () => rejectPromise(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("rich", "readwrite");
            tx.objectStore("rich").clear();
            tx.oncomplete = () => {
              db.close();
              resolvePromise();
            };
          };
        });
      });

      const stageStart = await sendExtMsg(dashboard, {
        type: "START_RESTORE_STAGING",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: streamedManifest,
        conflictPolicy: "skip",
      });
      assert.equal(stageStart.ok, true);
      let stagedRestoreBytes = 0;
      for (const entry of streamedManifest.entries) {
        if (!entry.archivePath) continue;
        const fullBuf = Buffer.concat(streamedChunks.get(entry.archivePath) ?? []);
        stagedRestoreBytes += fullBuf.byteLength;
        for (let off = 0; off < fullBuf.byteLength || off === 0; off += 256 * 1024) {
          const end = Math.min(off + 256 * 1024, fullBuf.byteLength);
          const ap = await sendExtMsg(dashboard, {
            type: "APPEND_RESTORE_CHUNK",
            sessionId: stageStart.data.sessionId,
            archivePath: entry.archivePath,
            base64: fullBuf.subarray(off, end).toString("base64"),
            done: end >= fullBuf.byteLength,
          });
          assert.equal(ap.ok, true);
          if (end >= fullBuf.byteLength) break;
        }
      }
      const chunkedPlan = await sendExtMsg(dashboard, {
        type: "FINALIZE_RESTORE_PLAN",
        sessionId: stageStart.data.sessionId,
      });
      assert.equal(chunkedPlan.ok, true);
      assert.equal(chunkedPlan.data.valid, true);

      const chunkedRestoreExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE_PLAN",
        planId: chunkedPlan.data.id,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      });
      assert.equal(chunkedRestoreExec.ok, true);
      assert.equal(chunkedRestoreExec.data.status, "completed");
      assert.ok(chunkedRestoreExec.data.restoredRecords >= 2);
      assert.ok(
        chunkedRestoreExec.data.restoredCacheEntries >= 3,
        `Expected >=3 restoredCacheEntries, got ${JSON.stringify(chunkedRestoreExec.data)}; exportedCache=${JSON.stringify(streamedManifest.entries.filter((e) => e.kind === "cache-storage"))}; omitted=${JSON.stringify(streamedManifest.omittedEntries)}`,
      );

      // Inspect ACTUAL restored IndexedDB values & Cache variants directly inside Chromium!
      const verifiedRestored = await tab4174.evaluate(async () => {
        const rec = await new Promise((resolvePromise, rejectPromise) => {
          const req = indexedDB.open("frildisk-rc3-idb");
          req.onerror = () => rejectPromise(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("rich", "readonly");
            const g = tx.objectStore("rich").get("rich-1");
            g.onsuccess = () => {
              const r = g.result;
              db.close();
              resolvePromise(r);
            };
          };
        });
        const blobArr = new Uint8Array(await rec.bigBlob.arrayBuffer());
        let blobMatches = blobArr.byteLength === 320 * 1024;
        for (let i = 0; i < blobArr.byteLength && blobMatches; i += 1) {
          if (blobArr[i] !== ((i * 29 + 3) & 0xff)) blobMatches = false;
        }
        const abArr = new Uint8Array(rec.bigAb);
        let abMatches = abArr.byteLength === 280 * 1024;
        for (let i = 0; i < abArr.byteLength && abMatches; i += 1) {
          if (abArr[i] !== ((i * 17 + 1) & 0xff)) abMatches = false;
        }
        const vCache = await caches.open("frildisk-variants-cache");
        const enWrongVariantRes = await vCache.match(
          new Request("http://localhost:4174/api/greet", {
            headers: { "X-Variant": "en" },
          }),
          { ignoreVary: false },
        );
        const koRes = await vCache.match(
          new Request("http://localhost:4174/api/greet", {
            headers: { "X-Variant": "ko" },
          }),
          { ignoreVary: false },
        );
        const varARes = await vCache.match("http://localhost:4174/api/item?variant=a");
        const varBRes = await vCache.match("http://localhost:4174/api/item?variant=b");
        const emptyRes = await vCache.match("http://localhost:4174/api/empty");
        return {
          isBlob: rec.bigBlob instanceof Blob,
          blobType: rec.bigBlob?.type,
          blobMatches,
          isAb: rec.bigAb instanceof ArrayBuffer,
          abMatches,
          isF64: rec.bigF64 instanceof Float64Array,
          f64Len: rec.bigF64?.length,
          f64Sample: rec.bigF64?.[100],
          isDv: rec.dv instanceof DataView,
          dvU32: rec.dv?.getUint32(0, false),
          isClamped: rec.clamped instanceof Uint8ClampedArray,
          clampedVals: Array.from(rec.clamped ?? []),
          isBi64: rec.bi64 instanceof BigInt64Array,
          bi64First: rec.bi64?.[0]?.toString(),
          isBu64: rec.bu64 instanceof BigUint64Array,
          bu64Second: rec.bu64?.[1]?.toString(),
          isDate: rec.dt instanceof Date,
          dtMs: rec.dt?.getTime(),
          isMap: rec.nestedMap instanceof Map,
          mapSelfRef: rec.nestedMap?.get("self") === rec.nestedMap,
          setHasAlpha: rec.nestedMap?.get("nestedSet")?.has("alpha"),
          cyclePreserved: rec.cycle?.self === rec.cycle,
          sharedPreserved: rec.sharedA === rec.sharedB,
          reservedTagValue: rec.reserved?.__frildisk_sc__,
          enWrongMatched: Boolean(enWrongVariantRes),
          koText: koRes ? await koRes.text() : null,
          varAText: varARes ? await varARes.text() : null,
          varBText: varBRes ? await varBRes.text() : null,
          emptyStatus: emptyRes?.status ?? null,
        };
      });

      assert.equal(verifiedRestored.isBlob, true);
      assert.equal(verifiedRestored.blobType, "application/x-fril-rc3");
      assert.equal(verifiedRestored.blobMatches, true, "Restored 320 KiB Blob MUST match original bytes bit-for-bit");
      assert.equal(verifiedRestored.isAb, true);
      assert.equal(verifiedRestored.abMatches, true, "Restored 280 KiB ArrayBuffer MUST match bit-for-bit");
      assert.equal(verifiedRestored.isF64, true);
      assert.equal(verifiedRestored.f64Len, 36 * 1024);
      assert.equal(verifiedRestored.f64Sample, 100 * 0.5 - 10);
      assert.equal(verifiedRestored.isDv, true);
      assert.equal(verifiedRestored.dvU32, 0xcafebabe);
      assert.equal(verifiedRestored.isClamped, true);
      assert.deepEqual(verifiedRestored.clampedVals, [1, 127, 255]);
      assert.equal(verifiedRestored.isBi64, true);
      assert.equal(verifiedRestored.bi64First, "-9007199254740993");
      assert.equal(verifiedRestored.isBu64, true);
      assert.equal(verifiedRestored.bu64Second, "18446744073709551615");
      assert.equal(verifiedRestored.isDate, true);
      assert.equal(verifiedRestored.dtMs, 1_735_000_000_000);
      assert.equal(verifiedRestored.isMap, true);
      assert.equal(verifiedRestored.mapSelfRef, true);
      assert.equal(verifiedRestored.setHasAlpha, true);
      assert.equal(verifiedRestored.cyclePreserved, true);
      assert.equal(verifiedRestored.sharedPreserved, true);
      assert.equal(verifiedRestored.reservedTagValue, "user-literal-rc3");
      assert.equal(verifiedRestored.enWrongMatched, false, "Wrong Vary variant MUST NOT falsely match restored entry");
      assert.equal(verifiedRestored.koText, "Annyeong-KO", "Matching Vary request header MUST return exact restored variant");
      assert.equal(verifiedRestored.varAText, "Variant-A");
      assert.equal(verifiedRestored.varBText, "Variant-B");
      assert.equal(verifiedRestored.emptyStatus, 204);
      record(
        "HARNESS-LOCALHOST",
        "Lossless >256 KiB IDB & multi-variant Cache (Vary + 204) streaming export & chunked restore",
        "PASS",
        `streamedExport=${streamedExportBytes} B, chunkedRestore=${stagedRestoreBytes} B`,
      );

      // 10c. P0-2: Partial IndexedDB store restore accounting (2 committed + 1 keyPath mismatch -> status='partial', restoredRecords=2, failedCount=1)
      await tab4174.evaluate(async () => {
        await new Promise((resolvePromise, rejectPromise) => {
          const req = indexedDB.open("frildisk-rc3-idb");
          req.onerror = () => rejectPromise(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("rich", "readwrite");
            tx.objectStore("rich").clear();
            tx.oncomplete = () => {
              db.close();
              resolvePromise();
            };
          };
        });
      });
      const partialStorePayload = Buffer.from(
        JSON.stringify({
          codecVersion: 2,
          dbName: "frildisk-rc3-idb",
          version: 1,
          storeName: "rich",
          keyPath: "id",
          autoIncrement: false,
          indexes: [{ name: "byKind", keyPath: "kind", unique: false, multiEntry: false }],
          records: [
            { encodedKey: "p-1", encodedValue: { id: "p-1", kind: "ok" } },
            { encodedKey: "p-2", encodedValue: { id: "p-2", kind: "ok" } },
            // Deliberate inline keyPath mismatch on 3rd record!
            { encodedKey: "p-3-declared", encodedValue: { id: "p-3-WRONG", kind: "bad" } },
          ],
        }),
        "utf-8",
      );
      const { createHash } = await import("node:crypto");
      const partialSha = createHash("sha256").update(partialStorePayload).digest("hex");
      const partialManifest = {
        schemaVersion: "1.0.0",
        id: "snap-partial-acct-test",
        mode: "full",
        restorable: true,
        completeness: "complete",
        createdAt: Date.now(),
        extensionVersion: "2.0.0-rc.3",
        origin: "http://localhost:4174",
        partition: "first-party",
        includedKinds: ["indexeddb"],
        totalEntries: 1,
        totalMeasuredBytes: partialStorePayload.byteLength,
        selectedBytes: partialStorePayload.byteLength,
        exportedBytes: partialStorePayload.byteLength,
        counts: { selected: 1, exported: 1, skipped: 0, failed: 0, unsupported: 0 },
        omittedEntries: [],
        sensitiveIncluded: false,
        cookiesExcluded: true,
        sensitiveContentWarning: "test",
        entries: [
          {
            id: "idb:frildisk-rc3-idb:rich",
            kind: "indexeddb",
            path: "frildisk-rc3-idb/rich",
            bytes: partialStorePayload.byteLength,
            sha256: partialSha,
            archivePath: "indexeddb/store-0.json",
          },
        ],
      };
      const partialPrep = await sendExtMsg(dashboard, {
        type: "PREPARE_RESTORE_PLAN",
        tabId: t4174.tabId,
        origin: "http://localhost:4174",
        manifest: partialManifest,
        conflictPolicy: "skip",
        payloads: { "indexeddb/store-0.json": partialStorePayload.toString("base64") },
      });
      assert.equal(partialPrep.ok, true);
      const partialExec = await sendExtMsg(dashboard, {
        type: "EXECUTE_RESTORE_PLAN",
        planId: partialPrep.data.id,
        userConfirmed: true,
        overwriteRiskAcknowledged: false,
      });
      assert.equal(partialExec.ok, true);
      assert.equal(partialExec.data.status, "partial", "Must report partial when 2 records commit and 1 fails");
      assert.equal(partialExec.data.restoredRecords, 2, "Must report 2 committed IDB records");
      assert.equal(partialExec.data.failedCount, 1, "Must report 1 failed record");
      assert.ok(partialExec.data.partialStores.includes("frildisk-rc3-idb/rich"));
      const finalDbKeys = await tab4174.evaluate(async () => {
        return await new Promise((resolvePromise) => {
          const req = indexedDB.open("frildisk-rc3-idb");
          req.onsuccess = () => {
            const db = req.result;
            const g = db.transaction("rich", "readonly").objectStore("rich").getAllKeys();
            g.onsuccess = () => {
              const keys = g.result;
              db.close();
              resolvePromise(keys);
            };
          };
        });
      });
      assert.deepEqual(finalDbKeys.sort(), ["p-1", "p-2"], "Final DB MUST contain the 2 committed records");
      record("HARNESS-LOCALHOST", "Partial IndexedDB restore accounting accurately reports committed records + failed record", "PASS");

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
    const mem = process.memoryUsage();
    console.log(
      `\nReal Chromium E2E Summary: ${results.length}/${results.length} PASSED (${prodCount} unmodified-prod + ${harnessCount} localhost-harness).`,
    );
    console.log(
      `Observed E2E runner memory: rss=${(mem.rss / 1024 / 1024).toFixed(1)} MiB, heapUsed=${(mem.heapUsed / 1024 / 1024).toFixed(1)} MiB`,
    );
  } finally {
    for (const s of servers) s.close();
  }
}

runSuite().catch((err) => {
  console.error("Chromium E2E test failed:", err);
  process.exit(1);
});
