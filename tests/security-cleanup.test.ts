import { describe, expect, it } from "vitest";
import {
  buildCleanupPlan,
  invalidateCleanupPlan,
  runSafeCleanupPipeline,
} from "../core/cleanup/engine";
import {
  redactHeaders,
  redactSensitiveValue,
  sanitizeRelativePath,
  validateCleanupSafety,
  validateDocumentScope,
  validateRuntimeSender,
} from "../core/security/guard";
import type { ExecutionContextRef } from "../core/storage/types";

const BASE_CTX: ExecutionContextRef = {
  tabId: 42,
  frameId: 0,
  documentId: "doc-abc",
  incognito: false,
};

describe("security boundaries & fail-closed cleanup", () => {
  it("validates runtime sender identity strictly", () => {
    expect(
      validateRuntimeSender(
        { id: "ext123", url: "chrome-extension://ext123/popup.html" },
        "ext123",
      ).ok,
    ).toBe(true);

    expect(
      validateRuntimeSender(
        { id: "attacker", url: "chrome-extension://attacker/bg.js" },
        "ext123",
      ).ok,
    ).toBe(false);

    expect(
      validateRuntimeSender(
        { id: "ext123", url: "https://evil.example/inject.js" },
        "ext123",
      ).ok,
    ).toBe(false);
  });

  it("blocks mutations on ambiguous/unknown partitions or stale documents", () => {
    const unknownPartition = validateDocumentScope({
      expectedOrigin: "https://example.com",
      actualUrl: "https://example.com/app",
      expectedContext: BASE_CTX,
      actualContext: BASE_CTX,
      partition: "unknown",
      requireFirstPartyForMutation: true,
    });
    expect(unknownPartition.ok).toBe(false);
    if (!unknownPartition.ok) {
      expect(unknownPartition.error.code).toBe("AMBIGUOUS_PARTITION");
    }

    const staleDoc = validateDocumentScope({
      expectedOrigin: "https://example.com",
      actualUrl: "https://example.com/app",
      expectedContext: BASE_CTX,
      actualContext: { ...BASE_CTX, documentId: "doc-reloaded" },
      partition: "first-party",
      requireFirstPartyForMutation: true,
    });
    expect(staleDoc.ok).toBe(false);
    if (!staleDoc.ok) {
      expect(staleDoc.error.code).toBe("STALE_DOCUMENT");
    }

    const navChanged = validateDocumentScope({
      expectedOrigin: "https://example.com",
      actualUrl: "https://other.example/app",
      expectedContext: BASE_CTX,
      actualContext: BASE_CTX,
      partition: "first-party",
      requireFirstPartyForMutation: true,
    });
    expect(navChanged.ok).toBe(false);
    if (!navChanged.ok) {
      expect(navChanged.error.code).toBe("NAVIGATION_CHANGED");
    }
  });

  it("enforces protected origins in core even if plan was created before protection", async () => {
    const plan = buildCleanupPlan({
      origin: "http://localhost:4173",
      mode: "cache-cleanup",
      requestedTargets: ["cache-storage"],
      context: BASE_CTX,
      partition: "first-party",
      measurement: null,
      protectedOrigins: [],
    });
    expect(plan.status).toBe("ready");

    // Origin becomes protected after planning
    const result = await runSafeCleanupPipeline({
      plan,
      protectedOrigins: ["http://localhost:4173"],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveDocumentId: "doc-abc",
      liveTabId: 42,
      userConfirmed: true,
      riskAcknowledged: false,
      beforeBytes: 1000,
      executeTargets: async () => {
        throw new Error("Should never execute for protected origin");
      },
      remeasureAfter: async () => 0,
    });

    expect(result.status).toBe("blocked");
    expect(result.error?.code).toBe("PROTECTED_ORIGIN");
    expect(result.cookiesPreserved).toBe(true);
  });

  it("requires explicit risk acknowledgement for Site Reset and rejects revoked permissions", () => {
    const resetPlan = buildCleanupPlan({
      origin: "http://localhost:4173",
      mode: "site-reset",
      requestedTargets: [],
      context: BASE_CTX,
      partition: "first-party",
      measurement: null,
      protectedOrigins: [],
    });
    expect(resetPlan.disclosures.requiresRiskAcknowledgement).toBe(true);
    expect(resetPlan.disclosures.cookiesPreserved).toBe(true);
    expect(resetPlan.disclosures.loginNotGuaranteed).toBe(true);

    const noRiskAck = validateCleanupSafety({
      plan: resetPlan,
      protectedOrigins: [],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveDocumentId: "doc-abc",
      liveTabId: 42,
      userConfirmed: true,
      riskAcknowledged: false,
    });
    expect(noRiskAck.ok).toBe(false);

    const revoked = validateCleanupSafety({
      plan: resetPlan,
      protectedOrigins: [],
      hasPermission: false,
      liveUrl: "http://localhost:4173/",
      liveDocumentId: "doc-abc",
      liveTabId: 42,
      userConfirmed: true,
      riskAcknowledged: true,
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe("PERMISSION_REVOKED");

    const invalidated = invalidateCleanupPlan(resetPlan, "Tab navigated");
    const afterNav = validateCleanupSafety({
      plan: invalidated,
      protectedOrigins: [],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveDocumentId: "doc-abc",
      liveTabId: 42,
      userConfirmed: true,
      riskAcknowledged: true,
    });
    expect(afterNav.ok).toBe(false);
  });

  it("records partial failures accurately during cleanup execution", async () => {
    const plan = buildCleanupPlan({
      origin: "http://localhost:4173",
      mode: "selective-cleanup",
      requestedTargets: ["cache-storage", "opfs"],
      context: BASE_CTX,
      partition: "first-party",
      measurement: null,
      protectedOrigins: [],
    });

    const result = await runSafeCleanupPipeline({
      plan,
      protectedOrigins: [],
      hasPermission: true,
      liveUrl: "http://localhost:4173/",
      liveDocumentId: "doc-abc",
      liveTabId: 42,
      userConfirmed: true,
      riskAcknowledged: false,
      beforeBytes: 2_000_000,
      executeTargets: async () => [
        { kind: "cache-storage", status: "deleted", itemsRemoved: 2 },
        {
          kind: "opfs",
          status: "partial",
          itemsRemoved: 3,
          error: {
            code: "LOCKED_FILE",
            message: "active-lock.bin is locked",
            recoverable: true,
            kind: "opfs",
          },
        },
      ],
      remeasureAfter: async () => 500_000,
    });

    expect(result.status).toBe("partial");
    expect(result.reclaimedBytes).toBe(1_500_000);
    expect(result.cookiesPreserved).toBe(true);
  });

  it("redacts sensitive values/headers and blocks path traversal", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.sigValue12345";
    expect(redactSensitiveValue("authToken", "abc").isSensitive).toBe(true);
    expect(redactSensitiveValue("plainKey", jwt).isSensitive).toBe(true);
    expect(redactSensitiveValue("theme", "dark").isSensitive).toBe(false);

    const headers = redactHeaders([
      { name: "Authorization", value: "Bearer secret-token-value" },
      { name: "Content-Type", value: "application/json" },
    ]);
    expect(headers[0]?.redacted).toBe(true);
    expect(headers[0]?.value).not.toContain("secret-token-value");
    expect(headers[1]?.redacted).toBe(false);

    expect(sanitizeRelativePath("docs/readme.txt")).toBe("docs/readme.txt");
    expect(sanitizeRelativePath("../etc/passwd")).toBeNull();
    expect(sanitizeRelativePath("a/../../b")).toBeNull();
    expect(sanitizeRelativePath("/abs/path")).toBeNull();
    expect(sanitizeRelativePath("C:\\windows\\file")).toBeNull();
    expect(sanitizeRelativePath("bad\0null")).toBeNull();
  });
});
