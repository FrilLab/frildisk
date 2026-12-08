import { getCapability } from "../capabilities/matrix";
import { canonicalOrigin, originsEqual } from "../storage/origin";
import type {
  CleanableStorageKind,
  CleanupPlan,
  ExecutionContextRef,
  StorageError,
  StoragePartitionState,
} from "../storage/types";

export type ValidationResult =
  | { ok: true }
  | { ok: false; error: StorageError };

/**
 * Validate that a Chrome runtime message comes from this extension itself
 * (popup, dashboard, side panel, devtools panel, or background), never from an
 * external website or another extension.
 */
export function validateRuntimeSender(
  sender:
    | {
        id?: string | undefined;
        url?: string | undefined;
        tab?: { id?: number | undefined } | undefined;
      }
    | undefined,
  expectedExtensionId: string,
): ValidationResult {
  if (!sender || !expectedExtensionId) {
    return {
      ok: false,
      error: {
        code: "INVALID_SENDER",
        message: "Missing runtime sender or extension identity.",
        recoverable: false,
      },
    };
  }
  if (sender.id !== expectedExtensionId) {
    return {
      ok: false,
      error: {
        code: "INVALID_SENDER",
        message: "Rejected message from untrusted sender ID.",
        recoverable: false,
      },
    };
  }
  const allowedPrefix = `chrome-extension://${expectedExtensionId}/`;
  if (sender.url && !sender.url.startsWith(allowedPrefix)) {
    return {
      ok: false,
      error: {
        code: "INVALID_SENDER",
        message: "Rejected message originating outside this extension context.",
        recoverable: false,
      },
    };
  }
  return { ok: true };
}

/**
 * Verify that the live document/tab context matches the expected scope before
 * executing any inspection or destructive mutation.
 */
export function validateDocumentScope(params: {
  expectedOrigin: string;
  actualUrl: string | undefined;
  expectedContext: ExecutionContextRef;
  actualContext: Partial<ExecutionContextRef>;
  partition: StoragePartitionState;
  requireFirstPartyForMutation: boolean;
}): ValidationResult {
  const expectedCanonical = canonicalOrigin(params.expectedOrigin);
  const actualCanonical = params.actualUrl
    ? canonicalOrigin(params.actualUrl)
    : null;

  if (!expectedCanonical) {
    return {
      ok: false,
      error: {
        code: "INVALID_ORIGIN",
        message: "Target origin is not a valid HTTP(S) web origin.",
        recoverable: false,
      },
    };
  }

  if (!actualCanonical || !originsEqual(expectedCanonical, actualCanonical)) {
    return {
      ok: false,
      error: {
        code: "NAVIGATION_CHANGED",
        message:
          "Tab navigated to a different origin. Re-scan before proceeding.",
        recoverable: true,
        origin: expectedCanonical,
      },
    };
  }

  if (
    params.actualContext.tabId !== undefined &&
    params.actualContext.tabId !== params.expectedContext.tabId
  ) {
    return {
      ok: false,
      error: {
        code: "STALE_DOCUMENT",
        message: "Target tab ID no longer matches the planned context.",
        recoverable: true,
        origin: expectedCanonical,
      },
    };
  }

  if (
    params.actualContext.frameId !== undefined &&
    params.actualContext.frameId !== params.expectedContext.frameId
  ) {
    return {
      ok: false,
      error: {
        code: "STALE_DOCUMENT",
        message: "Target frame ID no longer matches the planned context.",
        recoverable: true,
        origin: expectedCanonical,
      },
    };
  }

  if (
    params.actualContext.documentId !== undefined &&
    params.expectedContext.documentId !== "" &&
    params.actualContext.documentId !== params.expectedContext.documentId
  ) {
    return {
      ok: false,
      error: {
        code: "STALE_DOCUMENT",
        message:
          "Document was reloaded or replaced since planning. Revalidate before executing.",
        recoverable: true,
        origin: expectedCanonical,
      },
    };
  }

  if (
    params.requireFirstPartyForMutation &&
    params.partition !== "first-party"
  ) {
    return {
      ok: false,
      error: {
        code: "AMBIGUOUS_PARTITION",
        message:
          "Destructive operation blocked: storage partition identity is not verified first-party.",
        recoverable: false,
        origin: expectedCanonical,
      },
    };
  }

  return { ok: true };
}

/**
 * Core fail-closed safety gate for cleanup execution.
 * Enforces protected origins, partition verification, scope validity,
 * permission presence, and navigation state regardless of UI state.
 */
export function validateCleanupSafety(params: {
  plan: CleanupPlan;
  protectedOrigins: readonly string[];
  hasPermission: boolean;
  liveUrl: string | undefined;
  liveDocumentId?: string;
  liveTabId?: number;
  userConfirmed: boolean;
  riskAcknowledged: boolean;
}): ValidationResult {
  const { plan } = params;
  const canonical = canonicalOrigin(plan.origin);
  if (!canonical) {
    return {
      ok: false,
      error: {
        code: "INVALID_ORIGIN",
        message: "Cleanup plan does not target a valid HTTP(S) origin.",
        recoverable: false,
      },
    };
  }

  if (plan.status === "invalidated" || plan.status === "executed") {
    return {
      ok: false,
      error: {
        code: "STALE_DOCUMENT",
        message:
          plan.invalidationReason ??
          (plan.status === "executed"
            ? "Cleanup plan has already been executed (single-use)."
            : "Cleanup plan has been invalidated."),
        recoverable: true,
        origin: canonical,
      },
    };
  }

  if (Date.now() > plan.expiresAt) {
    return {
      ok: false,
      error: {
        code: "STALE_DOCUMENT",
        message: "Cleanup plan expired before execution. Create a fresh plan.",
        recoverable: true,
        origin: canonical,
      },
    };
  }

  if (!params.userConfirmed) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_SCOPE",
        message: "Explicit user confirmation is required before cleanup.",
        recoverable: true,
        origin: canonical,
      },
    };
  }

  if (
    plan.disclosures.requiresRiskAcknowledgement &&
    !params.riskAcknowledged
  ) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_SCOPE",
        message:
          "Site Reset requires explicit risk acknowledgement before execution.",
        recoverable: true,
        origin: canonical,
      },
    };
  }

  const isProtected =
    plan.protectedOrigin ||
    params.protectedOrigins.some((p) => originsEqual(p, canonical));
  if (isProtected) {
    return {
      ok: false,
      error: {
        code: "PROTECTED_ORIGIN",
        message:
          "Cleanup blocked: origin is marked as protected. Remove protection in Settings first.",
        recoverable: false,
        origin: canonical,
      },
    };
  }

  if (!params.hasPermission) {
    return {
      ok: false,
      error: {
        code: "PERMISSION_REVOKED",
        message:
          "Site access permission is missing or was revoked before execution.",
        recoverable: true,
        origin: canonical,
      },
    };
  }

  if (plan.targets.length === 0) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_SCOPE",
        message: "Cleanup plan has no valid targets.",
        recoverable: false,
        origin: canonical,
      },
    };
  }

  for (const kind of plan.targets) {
    const cap = getCapability(kind);
    if (!cap.canDeleteScoped) {
      return {
        ok: false,
        error: {
          code: "UNSUPPORTED_CAPABILITY",
          message: `Storage kind "${kind}" does not support verified scoped deletion.`,
          recoverable: false,
          kind,
          origin: canonical,
        },
      };
    }
  }

  return validateDocumentScope({
    expectedOrigin: canonical,
    actualUrl: params.liveUrl,
    expectedContext: plan.context,
    actualContext: {
      ...(params.liveTabId !== undefined ? { tabId: params.liveTabId } : {}),
      ...(params.liveDocumentId !== undefined
        ? { documentId: params.liveDocumentId }
        : {}),
      frameId: plan.context.frameId,
    },
    partition: plan.partition,
    requireFirstPartyForMutation: true,
  });
}

const SENSITIVE_KEY_PATTERN =
  /(token|auth|session|secret|password|passwd|pwd|jwt|bearer|api[_-]?key|credential|cookie|csrf|xsrf|refresh|access[_-]?key|private[_-]?key)/i;

const SENSITIVE_HEADER_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

const JWT_VALUE_PATTERN =
  /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_PATTERN.test(name.trim());
}

export function looksLikeSensitiveValue(value: string): boolean {
  const trimmed = value.trim();
  if (JWT_VALUE_PATTERN.test(trimmed)) return true;
  if (/^Bearer\s+[A-Za-z0-9._~+/-]{12,}=*$/i.test(trimmed)) return true;
  return false;
}

export function redactSensitiveValue(
  key: string,
  value: string,
): {
  redacted: string;
  isSensitive: boolean;
} {
  const sensitive = isSensitiveKeyName(key) || looksLikeSensitiveValue(value);
  if (!sensitive) {
    return { redacted: value, isSensitive: false };
  }
  const len = value.length;
  return {
    redacted: `[REDACTED • ${len} chars]`,
    isSensitive: true,
  };
}

export function redactHeaders(
  headers: readonly { name: string; value: string }[],
): readonly { name: string; value: string; redacted: boolean }[] {
  return headers.map((h) => {
    if (isSensitiveHeaderName(h.name) || looksLikeSensitiveValue(h.value)) {
      return {
        name: h.name,
        value: `[REDACTED • ${h.value.length} chars]`,
        redacted: true,
      };
    }
    return { name: h.name, value: h.value, redacted: false };
  });
}

/**
 * Validate and normalize a relative OPFS or snapshot archive path.
 * Blocks path traversal, absolute paths, null bytes, backslashes, and Windows drive letters.
 */
export function sanitizeRelativePath(rawPath: string): string | null {
  if (!rawPath || rawPath.length > 1024) return null;
  if (rawPath.includes("\0") || rawPath.includes("\\")) return null;
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) return null;

  const segments = rawPath.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) return null;

  for (const segment of segments) {
    if (segment === "." || segment === "..") return null;
    // Reject ASCII control characters
    for (let i = 0; i < segment.length; i += 1) {
      const code = segment.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return null;
    }
  }

  return segments.join("/");
}

/** Check if a storage kind list is strictly restricted to verified cleanable kinds. */
export function filterVerifiedCleanableTargets(
  targets: readonly CleanableStorageKind[],
): CleanableStorageKind[] {
  const seen = new Set<CleanableStorageKind>();
  const result: CleanableStorageKind[] = [];
  for (const kind of targets) {
    if (!seen.has(kind) && getCapability(kind).canDeleteScoped) {
      seen.add(kind);
      result.push(kind);
    }
  }
  return result;
}
