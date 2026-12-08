import { loadSettings } from "../../core/persistence/settings";
import { validateDocumentScope } from "../../core/security/guard";
import type { PageOpResult } from "../../core/storage/adapters/types";
import {
  canonicalOrigin,
  isInspectableUrl,
  originsEqual,
} from "../../core/storage/origin";
import type {
  ExecutionContextRef,
  StorageError,
  StoragePartitionState,
} from "../../core/storage/types";

export type PrivilegedOperationClass = "read-only" | "export" | "destructive";

export interface VerifiedDocumentContext {
  origin: string;
  context: ExecutionContextRef;
  partition: StoragePartitionState;
}

/**
 * Single unified privileged execution boundary for all tab/document interactions.
 *
 * Guarantees:
 * - Verifies canonical origin, inspectable URL, live tab state, and documentId.
 * - Never substitutes an empty documentId or unverified first-party partition.
 * - Binds `chrome.scripting.executeScript` to `target.documentIds: [documentId]`
 *   whenever a verified documentId is pinned, preventing silent fallback to a new
 *   document after same-origin or cross-origin navigation/reload!
 * - Enforces fresh Protected Origin checks for every `destructive` operation.
 */
export class ExecutionContextService {
  /**
   * Probe and establish a VerifiedDocumentContext for the top-level document of a tab.
   */
  async resolveDocumentContext(
    tabId: number,
    expectedOrigin: string,
  ): Promise<VerifiedDocumentContext> {
    const canonical = canonicalOrigin(expectedOrigin);
    if (!canonical) {
      throw {
        code: "INVALID_ORIGIN",
        message: "Target origin is not a valid HTTP(S) web origin.",
        recoverable: false,
      } satisfies StorageError;
    }

    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.id === undefined) {
      throw {
        code: "NOT_FOUND",
        message: "Target tab no longer exists.",
        recoverable: false,
        origin: canonical,
      } satisfies StorageError;
    }
    if (!tab.url || !isInspectableUrl(tab.url)) {
      throw {
        code: "RESTRICTED_URL",
        message: "Target tab is not an inspectable HTTP(S) page.",
        recoverable: false,
      } satisfies StorageError;
    }
    const liveOrigin = canonicalOrigin(tab.url);
    if (!liveOrigin || !originsEqual(liveOrigin, canonical)) {
      throw {
        code: "NAVIGATION_CHANGED",
        message: `Tab navigated away from ${canonical}.`,
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    let probeResults: chrome.scripting.InjectionResult<{
      origin: string;
      isTop: boolean;
    }>[];
    try {
      probeResults = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: () => ({
          origin: window.location.origin,
          isTop: window.top === window,
        }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw {
        code: "PERMISSION_REQUIRED",
        message: msg,
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    const frame = probeResults[0];
    const result = frame?.result;
    if (!frame || !result || !originsEqual(result.origin, canonical)) {
      throw {
        code: "NAVIGATION_CHANGED",
        message: "Document origin changed during context verification.",
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    const documentId =
      typeof frame.documentId === "string" ? frame.documentId : "";
    const partition: StoragePartitionState =
      result.isTop === true
        ? "first-party"
        : result.isTop === false
          ? "third-party-partitioned"
          : "unknown";

    return {
      origin: canonical,
      context: {
        tabId,
        frameId: 0,
        documentId,
        incognito: Boolean(tab.incognito),
      },
      partition,
    };
  }

  /**
   * Execute an allowlisted self-contained page adapter function inside a verified
   * document context. If `pinnedContext` is provided, binds scripting execution
   * directly to `documentIds: [pinnedContext.documentId]` so navigation or reload
   * fails closed instead of mutating a new document!
   */
  async execute<T, Args extends unknown[]>(params: {
    tabId: number;
    expectedOrigin: string;
    operationClass: PrivilegedOperationClass;
    pinnedContext?: ExecutionContextRef;
    pinnedPartition?: StoragePartitionState;
    /** Require a verified documentId binding (fail closed; never fall back to frameIds: [0]). */
    requirePinnedDocument?: boolean;
    func: (...args: Args) => Promise<PageOpResult<T>>;
    args: Args;
  }): Promise<T> {
    const canonical = canonicalOrigin(params.expectedOrigin);
    if (!canonical) {
      throw {
        code: "INVALID_ORIGIN",
        message: "Invalid canonical origin.",
        recoverable: false,
      } satisfies StorageError;
    }

    // Fresh Protected Origin gate for ALL destructive operations
    if (params.operationClass === "destructive") {
      const settings = await loadSettings();
      if (settings.protectedOrigins.some((p) => originsEqual(p, canonical))) {
        throw {
          code: "PROTECTED_ORIGIN",
          message:
            "Operation blocked: origin is marked as protected in FrilDisk Settings.",
          recoverable: false,
          origin: canonical,
        } satisfies StorageError;
      }
    }

    const tab = await chrome.tabs.get(params.tabId).catch(() => null);
    if (!tab || tab.id === undefined) {
      throw {
        code: "NOT_FOUND",
        message: "Target tab was closed before execution.",
        recoverable: false,
        origin: canonical,
      } satisfies StorageError;
    }
    if (!tab.url || !isInspectableUrl(tab.url)) {
      throw {
        code: "RESTRICTED_URL",
        message: "Target tab is not an inspectable HTTP(S) page.",
        recoverable: false,
      } satisfies StorageError;
    }

    const liveOrigin = canonicalOrigin(tab.url);
    if (!liveOrigin || !originsEqual(liveOrigin, canonical)) {
      throw {
        code: "NAVIGATION_CHANGED",
        message: `Tab navigated away from ${canonical}. Refresh target before continuing.`,
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    if (params.pinnedContext) {
      const scopeCheck = validateDocumentScope({
        expectedOrigin: canonical,
        actualUrl: tab.url,
        expectedContext: params.pinnedContext,
        actualContext: {
          tabId: tab.id,
          frameId: 0,
        },
        partition: params.pinnedPartition ?? "unknown",
        requireFirstPartyForMutation: params.operationClass === "destructive",
      });
      if (!scopeCheck.ok) {
        throw scopeCheck.error;
      }
    }

    // P0-6: NEVER fall back to frameIds: [0] for destructive operations or document-bound sessions!
    const pinnedDocId = params.pinnedContext?.documentId;
    if (
      (params.operationClass === "destructive" ||
        params.requirePinnedDocument) &&
      !pinnedDocId
    ) {
      throw {
        code: "STALE_DOCUMENT",
        message:
          "Operation refused: missing verified documentId binding (refusing unsafe frameIds fallback).",
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    const target: chrome.scripting.InjectionTarget = pinnedDocId
      ? { tabId: params.tabId, documentIds: [pinnedDocId] }
      : { tabId: params.tabId, frameIds: [0] };

    let injected: chrome.scripting.InjectionResult<PageOpResult<T>>[];
    try {
      injected = await chrome.scripting.executeScript({
        target,
        func: params.func,
        args: params.args,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      if (
        pinnedDocId &&
        (lower.includes("document") ||
          lower.includes("no frame") ||
          lower.includes("invalid"))
      ) {
        throw {
          code: "STALE_DOCUMENT",
          message:
            "Target document was reloaded or navigated away before execution.",
          recoverable: true,
          origin: canonical,
        } satisfies StorageError;
      }
      throw {
        code:
          lower.includes("cannot access") || lower.includes("permission")
            ? "PERMISSION_REQUIRED"
            : "EXECUTION_FAILED",
        message: msg,
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    const frameRes = injected[0];
    if (
      pinnedDocId &&
      frameRes?.documentId &&
      frameRes.documentId !== pinnedDocId
    ) {
      throw {
        code: "STALE_DOCUMENT",
        message: "Document identity changed during execution.",
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }

    const op = frameRes?.result;
    if (!op?.ok) {
      throw {
        code: (op?.errorCode as StorageError["code"]) ?? "EXECUTION_FAILED",
        message: op?.errorMessage ?? "Page operation failed.",
        recoverable: true,
        origin: canonical,
      } satisfies StorageError;
    }
    return op.data as T;
  }
}
