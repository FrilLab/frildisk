import { canonicalOrigin } from "../storage/origin";
import type { CleanableStorageKind, StorageError } from "../storage/types";
import type { FrilDiskRequest } from "../transport/protocol";

const CLEANABLE_KINDS = new Set<string>([
  "opfs",
  "indexeddb",
  "cache-storage",
  "local-storage",
  "session-storage",
]);

const STORAGE_KINDS = new Set<string>([
  "opfs",
  "indexeddb",
  "cache-storage",
  "local-storage",
  "session-storage",
  "storage-buckets",
  "service-workers",
  "cookies",
  "http-cache",
  "other",
]);

const CLEANUP_MODES = new Set<string>([
  "cache-cleanup",
  "selective-cleanup",
  "site-reset",
]);

const CONFLICT_POLICIES = new Set<string>(["skip", "replace", "rename"]);

const ALLOWED_REQUEST_TYPES = new Set<string>([
  "PING",
  "GET_STATE",
  "GET_SETTINGS",
  "UPDATE_SETTINGS",
  "LIST_OPEN_TABS",
  "GET_ACTIVE_TAB_STATE",
  "SCAN_CURRENT_TAB",
  "SCAN_TAB",
  "SCAN_OPEN_TABS",
  "ABORT_OPERATION",
  "SET_ORIGIN_PROTECTED",
  "CREATE_CLEANUP_PLAN",
  "EXECUTE_CLEANUP_PLAN",
  "GET_HISTORY",
  "GET_CLEANUP_LOGS",
  "GET_ACTIVITY_SAMPLES",
  "CLEAR_HISTORY",
  "RESOLVE_INSPECTOR_CONTEXT",
  "START_OPFS_READ_SESSION",
  "READ_OPFS_SESSION_CHUNK",
  "CLOSE_OPFS_READ_SESSION",
  "INSPECT_OPFS_LIST",
  "INSPECT_OPFS_PREVIEW",
  "INSPECT_OPFS_READ_CHUNK",
  "INSPECT_OPFS_HASH",
  "INSPECT_OPFS_DELETE",
  "INSPECT_OPFS_LIST_ALL",
  "INSPECT_OPFS_TRAVERSE",
  "INSPECT_IDB_DATABASES",
  "INSPECT_IDB_RECORDS",
  "INSPECT_IDB_PUT_RECORD",
  "INSPECT_IDB_DELETE_RECORD",
  "INSPECT_IDB_CLEAR_STORE",
  "INSPECT_IDB_DELETE_DB",
  "INSPECT_CACHES_LIST",
  "INSPECT_CACHE_ENTRIES",
  "INSPECT_CACHE_PREVIEW",
  "INSPECT_CACHE_DELETE_ENTRY",
  "INSPECT_CACHE_DELETE_CACHE",
  "INSPECT_WEB_STORAGE_LIST",
  "INSPECT_WEB_STORAGE_SET",
  "INSPECT_WEB_STORAGE_DELETE",
  "INSPECT_PWA_SUMMARY",
  "INSPECT_AI_ARTIFACTS",
  "INSPECT_STORAGE_BUCKETS",
  "LIST_SNAPSHOTS",
  "CREATE_METADATA_SNAPSHOT",
  "EXPORT_FULL_SNAPSHOT_DATA",
  "START_SNAPSHOT_EXPORT_SESSION",
  "NEXT_SNAPSHOT_EXPORT_CHUNK",
  "CLOSE_SNAPSHOT_EXPORT_SESSION",
  "DELETE_SNAPSHOT",
  "PREPARE_RESTORE_PLAN",
  "START_RESTORE_STAGING",
  "APPEND_RESTORE_CHUNK",
  "FINALIZE_RESTORE_PLAN",
  "EXECUTE_RESTORE_PLAN",
  "LIST_RULES",
  "SAVE_RULE",
  "DELETE_RULE",
  "RUN_RULES_NOW",
  "GET_RULE_LOGS",
  "FIND_DUPLICATES",
  "OPEN_DASHBOARD",
  "OPEN_SIDE_PANEL",
]);

function err(
  message: string,
  code: StorageError["code"] = "MALFORMED_DATA",
): {
  ok: false;
  error: StorageError;
} {
  return { ok: false, error: { code, message, recoverable: false } };
}

function isFiniteInt(
  v: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): v is number {
  return (
    typeof v === "number" &&
    Number.isInteger(v) &&
    Number.isFinite(v) &&
    v >= min &&
    v <= max
  );
}

function isNonEmptyString(v: unknown, maxLen = 2048): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= maxLen;
}

function isValidOrigin(v: unknown): v is string {
  return typeof v === "string" && canonicalOrigin(v) !== null;
}

function isCleanableKindArray(v: unknown): v is CleanableStorageKind[] {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 10 &&
    v.every((item) => typeof item === "string" && CLEANABLE_KINDS.has(item))
  );
}

/**
 * Runtime schema validator for every incoming Chrome runtime message.
 * Rejects malformed, oversized, unknown-type, or type-confused payloads before
 * any privileged background handler executes.
 */
export function validateRuntimeRequest(
  raw: unknown,
): { ok: true; request: FrilDiskRequest } | { ok: false; error: StorageError } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return err("Runtime request must be a plain object.", "INVALID_SENDER");
  }
  const msg = raw as Record<string, unknown>;
  if (typeof msg.type !== "string" || !ALLOWED_REQUEST_TYPES.has(msg.type)) {
    return err(
      `Unsupported runtime request type: ${String(msg.type)}`,
      "INVALID_SENDER",
    );
  }

  switch (msg.type) {
    case "SCAN_TAB":
      if (!isFiniteInt(msg.tabId, 0)) return err("Invalid tabId for SCAN_TAB.");
      break;
    case "ABORT_OPERATION":
      if (!isNonEmptyString(msg.requestId, 128))
        return err("Invalid requestId for ABORT_OPERATION.");
      break;
    case "SET_ORIGIN_PROTECTED":
      if (!isValidOrigin(msg.origin) || typeof msg.protected !== "boolean") {
        return err("Invalid origin or protected boolean.", "INVALID_ORIGIN");
      }
      break;
    case "CREATE_CLEANUP_PLAN":
      if (
        !isValidOrigin(msg.origin) ||
        !isFiniteInt(msg.tabId, 0) ||
        typeof msg.mode !== "string" ||
        !CLEANUP_MODES.has(msg.mode) ||
        !Array.isArray(msg.targets) ||
        !msg.targets.every(
          (k) => typeof k === "string" && CLEANABLE_KINDS.has(k),
        )
      ) {
        return err("Invalid CREATE_CLEANUP_PLAN parameters.");
      }
      break;
    case "EXECUTE_CLEANUP_PLAN":
      if (
        !isNonEmptyString(msg.planId, 128) ||
        typeof msg.userConfirmed !== "boolean" ||
        typeof msg.riskAcknowledged !== "boolean"
      ) {
        return err("Invalid EXECUTE_CLEANUP_PLAN parameters.");
      }
      break;
    case "INSPECT_OPFS_LIST":
    case "INSPECT_OPFS_PREVIEW":
    case "INSPECT_OPFS_HASH":
    case "INSPECT_OPFS_DELETE":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        typeof msg.path !== "string"
      ) {
        return err(`Invalid OPFS parameters for ${msg.type}.`);
      }
      if (
        msg.type === "INSPECT_OPFS_DELETE" &&
        typeof msg.confirmed !== "boolean"
      ) {
        return err("INSPECT_OPFS_DELETE requires boolean confirmed.");
      }
      break;
    case "INSPECT_OPFS_READ_CHUNK":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.path, 1024) ||
        !isFiniteInt(msg.offset, 0) ||
        !isFiniteInt(msg.length, 1, 1024 * 1024)
      ) {
        return err("Invalid INSPECT_OPFS_READ_CHUNK parameters.");
      }
      break;
    case "INSPECT_OPFS_LIST_ALL":
      if (!isFiniteInt(msg.tabId, 0) || !isValidOrigin(msg.origin)) {
        return err("Invalid INSPECT_OPFS_LIST_ALL parameters.");
      }
      break;
    case "INSPECT_IDB_DATABASES":
    case "INSPECT_CACHES_LIST":
    case "INSPECT_PWA_SUMMARY":
    case "INSPECT_AI_ARTIFACTS":
    case "INSPECT_STORAGE_BUCKETS":
    case "FIND_DUPLICATES":
      if (!isFiniteInt(msg.tabId, 0) || !isValidOrigin(msg.origin)) {
        return err(`Invalid tabId/origin for ${msg.type}.`);
      }
      break;
    case "INSPECT_IDB_RECORDS":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.dbName, 512) ||
        !isNonEmptyString(msg.storeName, 512) ||
        !isFiniteInt(msg.offset, 0) ||
        !isFiniteInt(msg.limit, 1, 500)
      ) {
        return err("Invalid INSPECT_IDB_RECORDS parameters.");
      }
      break;
    case "INSPECT_IDB_PUT_RECORD":
    case "INSPECT_IDB_DELETE_RECORD":
    case "INSPECT_IDB_CLEAR_STORE":
    case "INSPECT_IDB_DELETE_DB":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.dbName, 512) ||
        typeof msg.confirmed !== "boolean"
      ) {
        return err(`Invalid parameters for ${msg.type}.`);
      }
      break;
    case "INSPECT_CACHE_ENTRIES":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.cacheName, 512) ||
        !isFiniteInt(msg.offset, 0) ||
        !isFiniteInt(msg.limit, 1, 200)
      ) {
        return err("Invalid INSPECT_CACHE_ENTRIES parameters.");
      }
      break;
    case "INSPECT_CACHE_PREVIEW":
    case "INSPECT_CACHE_DELETE_ENTRY":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.cacheName, 512) ||
        !isNonEmptyString(msg.url, 4096)
      ) {
        return err(`Invalid parameters for ${msg.type}.`);
      }
      break;
    case "INSPECT_CACHE_DELETE_CACHE":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.cacheName, 512) ||
        typeof msg.confirmed !== "boolean"
      ) {
        return err("Invalid INSPECT_CACHE_DELETE_CACHE parameters.");
      }
      break;
    case "INSPECT_WEB_STORAGE_LIST":
    case "INSPECT_WEB_STORAGE_SET":
    case "INSPECT_WEB_STORAGE_DELETE":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        (msg.area !== "local" && msg.area !== "session")
      ) {
        return err(`Invalid parameters for ${msg.type}.`);
      }
      if (
        msg.type !== "INSPECT_WEB_STORAGE_LIST" &&
        (!isNonEmptyString(msg.key, 4096) || typeof msg.confirmed !== "boolean")
      ) {
        return err(`Missing key or confirmed flag for ${msg.type}.`);
      }
      break;
    case "CREATE_METADATA_SNAPSHOT":
    case "EXPORT_FULL_SNAPSHOT_DATA":
    case "START_SNAPSHOT_EXPORT_SESSION":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isCleanableKindArray(msg.kinds)
      ) {
        return err(`Invalid snapshot parameters for ${msg.type}.`);
      }
      break;
    case "RESOLVE_INSPECTOR_CONTEXT":
    case "INSPECT_OPFS_TRAVERSE":
      if (!isFiniteInt(msg.tabId, 0) || !isValidOrigin(msg.origin)) {
        return err(`Invalid parameters for ${msg.type}.`);
      }
      break;
    case "START_OPFS_READ_SESSION":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !isNonEmptyString(msg.path, 4096)
      ) {
        return err("Invalid START_OPFS_READ_SESSION parameters.");
      }
      break;
    case "READ_OPFS_SESSION_CHUNK":
      if (
        !isNonEmptyString(msg.sessionId, 128) ||
        !isFiniteInt(msg.offset, 0) ||
        !isFiniteInt(msg.length, 1, 1024 * 1024)
      ) {
        return err("Invalid READ_OPFS_SESSION_CHUNK parameters.");
      }
      break;
    case "CLOSE_OPFS_READ_SESSION":
    case "NEXT_SNAPSHOT_EXPORT_CHUNK":
    case "CLOSE_SNAPSHOT_EXPORT_SESSION":
    case "FINALIZE_RESTORE_PLAN":
      if (!isNonEmptyString(msg.sessionId, 128)) {
        return err(`Invalid sessionId for ${msg.type}.`);
      }
      break;
    case "START_RESTORE_STAGING":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !msg.manifest ||
        typeof msg.manifest !== "object" ||
        typeof msg.conflictPolicy !== "string" ||
        !CONFLICT_POLICIES.has(msg.conflictPolicy)
      ) {
        return err("Invalid START_RESTORE_STAGING parameters.");
      }
      break;
    case "APPEND_RESTORE_CHUNK":
      if (
        !isNonEmptyString(msg.sessionId, 128) ||
        !isNonEmptyString(msg.archivePath, 4096) ||
        typeof msg.base64 !== "string" ||
        typeof msg.done !== "boolean"
      ) {
        return err("Invalid APPEND_RESTORE_CHUNK parameters.");
      }
      break;
    case "DELETE_SNAPSHOT":
      if (!isNonEmptyString(msg.snapshotId, 128)) {
        return err("Invalid snapshotId.");
      }
      break;
    case "PREPARE_RESTORE_PLAN":
      if (
        !isFiniteInt(msg.tabId, 0) ||
        !isValidOrigin(msg.origin) ||
        !msg.manifest ||
        typeof msg.manifest !== "object" ||
        typeof msg.conflictPolicy !== "string" ||
        !CONFLICT_POLICIES.has(msg.conflictPolicy) ||
        !msg.payloads ||
        typeof msg.payloads !== "object"
      ) {
        return err("Invalid PREPARE_RESTORE_PLAN parameters.");
      }
      break;
    case "EXECUTE_RESTORE_PLAN":
      if (
        !isNonEmptyString(msg.planId, 128) ||
        typeof msg.userConfirmed !== "boolean" ||
        typeof msg.overwriteRiskAcknowledged !== "boolean"
      ) {
        return err("Invalid EXECUTE_RESTORE_PLAN parameters.");
      }
      break;
    case "SAVE_RULE": {
      const rule = msg.rule as Record<string, unknown> | undefined;
      if (
        !rule ||
        typeof rule !== "object" ||
        !isNonEmptyString(rule.id, 128) ||
        !isNonEmptyString(rule.name, 256) ||
        typeof rule.originPattern !== "string" ||
        (rule.category !== "total" && !STORAGE_KINDS.has(String(rule.category)))
      ) {
        return err("Invalid SAVE_RULE payload.");
      }
      break;
    }
    case "DELETE_RULE":
      if (!isNonEmptyString(msg.ruleId, 128)) {
        return err("Invalid ruleId.");
      }
      break;
    case "UPDATE_SETTINGS":
      if (
        !msg.patch ||
        typeof msg.patch !== "object" ||
        Array.isArray(msg.patch)
      ) {
        return err("Invalid UPDATE_SETTINGS patch.");
      }
      break;
    default:
      break;
  }

  return { ok: true, request: msg as FrilDiskRequest };
}
