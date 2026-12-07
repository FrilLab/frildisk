import { createActivitySample } from "../history/analytics";
import {
  extractBreakdownMap,
  markMeasurementStale,
  normalizeMeasurement,
} from "../measurement/normalize";
import type { FrilDiskStore } from "../persistence/db";
import { loadSettings } from "../persistence/settings";
import { pageMeasureStorage } from "../storage/adapters/page-bridge";
import {
  canonicalOrigin,
  isInspectableUrl,
  originsEqual,
  parseOriginIdentity,
} from "../storage/origin";
import type {
  ExecutionContextRef,
  HistoryEntry,
  OriginScanRecord,
  ScanMode,
  ScanSession,
  StorageError,
} from "../storage/types";

export class ScanCoordinator {
  private readonly inFlightByKey = new Map<string, AbortController>();
  private readonly lastPassiveScanByOrigin = new Map<string, number>();
  private activeSession: ScanSession | null = null;

  constructor(private readonly store: FrilDiskStore) {}

  getActiveSession(): ScanSession | null {
    return this.activeSession;
  }

  abortOperation(requestId: string): boolean {
    const ctrl = this.inFlightByKey.get(requestId);
    if (!ctrl) return false;
    ctrl.abort();
    this.inFlightByKey.delete(requestId);
    if (this.activeSession?.id === requestId) {
      this.activeSession = {
        ...this.activeSession,
        status: "cancelled",
        finishedAt: Date.now(),
      };
    }
    return true;
  }

  isScanInFlight(key: string): boolean {
    return this.inFlightByKey.has(key);
  }

  /**
   * Scan a single tab by executing the self-contained read-only measurement
   * script inside its top-level document context.
   * Prevents duplicate concurrent scans for the same origin+tabId.
   */
  async scanTab(
    tab: {
      id: number;
      url?: string;
      incognito?: boolean;
    },
    options?: {
      requestId?: string;
      signal?: AbortSignal;
      isPassive?: boolean;
    },
  ): Promise<OriginScanRecord> {
    if (!isInspectableUrl(tab.url)) {
      throw {
        code: "RESTRICTED_URL",
        message: "This page uses a browser-restricted or non-HTTP(S) URL.",
        recoverable: false,
      } satisfies StorageError;
    }

    const parsed = parseOriginIdentity(tab.url!);
    if (!parsed) {
      throw {
        code: "INVALID_ORIGIN",
        message: "Unable to canonicalize tab origin.",
        recoverable: false,
      } satisfies StorageError;
    }

    const settings = await loadSettings();
    const dedupeKey = `${parsed.origin}#${tab.id}`;

    if (options?.isPassive) {
      if (tab.incognito) {
        throw {
          code: "UNSUPPORTED_SCOPE",
          message:
            "Passive scanning skips incognito tabs to avoid mixing private data.",
          recoverable: false,
          origin: parsed.origin,
        } satisfies StorageError;
      }
      const lastTs = this.lastPassiveScanByOrigin.get(parsed.origin) ?? 0;
      if (Date.now() - lastTs < settings.passiveScanCooldownSeconds * 1000) {
        const existing = await this.store.getOrigin(parsed.origin);
        if (existing) return existing;
      }
    }

    if (this.inFlightByKey.has(dedupeKey)) {
      const existing = await this.store.getOrigin(parsed.origin);
      if (existing) return existing;
    }

    const controller = new AbortController();
    this.inFlightByKey.set(dedupeKey, controller);
    if (options?.requestId) {
      this.inFlightByKey.set(options.requestId, controller);
    }

    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onExternalAbort);

    try {
      if (controller.signal.aborted) {
        throw {
          code: "ABORTED",
          message: "Scan cancelled.",
          recoverable: true,
          origin: parsed.origin,
        } satisfies StorageError;
      }

      const injected = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: pageMeasureStorage,
        args: [parsed.origin],
      });

      if (controller.signal.aborted) {
        throw {
          code: "ABORTED",
          message: "Scan cancelled during execution.",
          recoverable: true,
          origin: parsed.origin,
        } satisfies StorageError;
      }

      const frameRes = injected[0];
      const opResult = frameRes?.result;
      if (!opResult || !opResult.ok || !opResult.data) {
        throw {
          code:
            (opResult?.errorCode as StorageError["code"]) ?? "EXECUTION_FAILED",
          message:
            opResult?.errorMessage ?? "Unable to read storage for this tab.",
          recoverable: true,
          origin: parsed.origin,
        } satisfies StorageError;
      }

      const context: ExecutionContextRef = {
        tabId: tab.id,
        frameId: 0,
        documentId: frameRes.documentId ?? "",
        incognito: Boolean(tab.incognito),
      };

      const measurement = normalizeMeasurement(opResult.data, context);
      const existing = await this.store.getOrigin(parsed.origin);
      const isProtected =
        existing?.protected ||
        settings.protectedOrigins.some((p) => originsEqual(p, parsed.origin));

      const record: OriginScanRecord = {
        origin: parsed.origin,
        siteGroup: parsed.siteGroup,
        firstSeenAt: existing?.firstSeenAt ?? measurement.observedAt,
        lastScannedAt: measurement.observedAt,
        protected: isProtected,
        measurement,
      };

      // Do NOT mix incognito tab data into persisted normal history!
      if (!tab.incognito) {
        await this.store.putOrigin(record);
        const histEntry: HistoryEntry = {
          id: `hist-${measurement.observedAt}-${Math.random().toString(36).slice(2, 7)}`,
          origin: parsed.origin,
          siteGroup: parsed.siteGroup,
          observedAt: measurement.observedAt,
          estimatedTotalBytes: measurement.estimatedTotalBytes,
          logicalMeasuredBytes: measurement.logicalMeasuredBytes,
          breakdownBytes: extractBreakdownMap(measurement),
          status: measurement.status,
        };
        await this.store.appendHistory(
          histEntry,
          settings.historyRetentionDays,
          settings.maxHistoryEntriesPerOrigin,
        );
        const sample = createActivitySample(
          existing?.measurement ?? null,
          measurement,
        );
        await this.store.appendActivity(sample);
        if (options?.isPassive) {
          this.lastPassiveScanByOrigin.set(parsed.origin, Date.now());
        }
      }

      return record;
    } catch (err) {
      if (err && typeof err === "object" && "code" in err) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isPerm =
        message.toLowerCase().includes("cannot access") ||
        message.toLowerCase().includes("permission") ||
        message.toLowerCase().includes("host");
      throw {
        code: isPerm ? "PERMISSION_REQUIRED" : "EXECUTION_FAILED",
        message,
        recoverable: true,
        origin: parsed.origin,
      } satisfies StorageError;
    } finally {
      options?.signal?.removeEventListener("abort", onExternalAbort);
      this.inFlightByKey.delete(dedupeKey);
      if (options?.requestId) {
        this.inFlightByKey.delete(options.requestId);
      }
    }
  }

  /**
   * Scan all open authorized HTTP(S) tabs with bounded concurrency,
   * deduplicating by canonical origin and supporting cancellation.
   */
  async scanOpenTabs(
    mode: ScanMode = "open-tabs",
    requestId?: string,
  ): Promise<{ session: ScanSession; records: OriginScanRecord[] }> {
    const id = requestId ?? `scan-${Date.now()}`;
    const controller = new AbortController();
    this.inFlightByKey.set(id, controller);

    const settings = await loadSettings();
    const tabs = await chrome.tabs.query({});
    const uniqueTargets: {
      id: number;
      url: string;
      incognito: boolean;
      origin: string;
    }[] = [];
    const seenOrigins = new Set<string>();
    let skipped = 0;

    for (const tab of tabs) {
      if (tab.id === undefined || !tab.url || !isInspectableUrl(tab.url)) {
        skipped += 1;
        continue;
      }
      const origin = canonicalOrigin(tab.url);
      if (!origin || seenOrigins.has(origin)) {
        continue;
      }
      seenOrigins.add(origin);
      uniqueTargets.push({
        id: tab.id,
        url: tab.url,
        incognito: Boolean(tab.incognito),
        origin,
      });
    }

    const errors: StorageError[] = [];
    const records: OriginScanRecord[] = [];
    let completed = 0;
    let failed = 0;

    this.activeSession = {
      id,
      mode,
      startedAt: Date.now(),
      finishedAt: null,
      status: "running",
      totalTargets: uniqueTargets.length,
      completedTargets: 0,
      skippedTargets: skipped,
      failedTargets: 0,
      errors: [],
    };

    const concurrency = Math.max(1, settings.maxConcurrentScans);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < uniqueTargets.length) {
        if (controller.signal.aborted) return;
        const idx = cursor;
        cursor += 1;
        const target = uniqueTargets[idx]!;
        try {
          const rec = await this.scanTab(target, {
            signal: controller.signal,
          });
          records.push(rec);
          completed += 1;
        } catch (err) {
          failed += 1;
          if (err && typeof err === "object" && "code" in err) {
            errors.push(err as StorageError);
          } else {
            errors.push({
              code: "EXECUTION_FAILED",
              message: err instanceof Error ? err.message : String(err),
              recoverable: true,
              origin: target.origin,
            });
          }
        }
        if (this.activeSession && this.activeSession.id === id) {
          this.activeSession = {
            ...this.activeSession,
            completedTargets: completed,
            failedTargets: failed,
            errors: [...errors],
          };
        }
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(concurrency, Math.max(1, uniqueTargets.length)) },
        () => worker(),
      ),
    );

    const finalSession: ScanSession = {
      id,
      mode,
      startedAt: this.activeSession.startedAt,
      finishedAt: Date.now(),
      status: controller.signal.aborted ? "cancelled" : "completed",
      totalTargets: uniqueTargets.length,
      completedTargets: completed,
      skippedTargets: skipped,
      failedTargets: failed,
      errors,
    };
    this.activeSession = finalSession;
    this.inFlightByKey.delete(id);

    return { session: finalSession, records };
  }

  /** Mark a previously scanned origin as stale when its tab navigates. */
  async markOriginStaleOnNavigation(
    origin: string,
    reason: string,
  ): Promise<void> {
    const existing = await this.store.getOrigin(origin);
    if (!existing?.measurement) return;
    await this.store.putOrigin({
      ...existing,
      measurement: markMeasurementStale(existing.measurement, reason),
    });
  }
}
