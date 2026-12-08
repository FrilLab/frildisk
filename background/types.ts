import type { ScanCoordinator } from "../core/discovery/scanner";
import type { FrilDiskStore } from "../core/persistence/db";
import type { StorageError } from "../core/storage/types";
import type { FrilDiskResponse } from "../core/transport/protocol";
import type { ExecutionContextService } from "./services/execution-context";
import type { StorageMutationCoordinator } from "./services/mutation-coordinator";
import type { OperationRegistry } from "./services/operation-registry";
import type { PermissionService } from "./services/permission-service";

export const EXTENSION_VERSION = "2.0.0-rc.3";

export interface BackgroundContext {
  readonly store: FrilDiskStore;
  readonly scanner: ScanCoordinator;
  readonly execution: ExecutionContextService;
  readonly mutations: StorageMutationCoordinator;
  readonly operations: OperationRegistry;
  readonly permissions: PermissionService;
  syncRulesAlarm: () => Promise<void>;
  evaluateAllRules: (
    force?: boolean,
  ) => Promise<import("../core/storage/types").RuleExecutionRecord[]>;
}

export function ok<T>(data: T): FrilDiskResponse<T> {
  return { ok: true, data };
}

export function fail(error: StorageError): FrilDiskResponse<never> {
  return { ok: false, error };
}

export function toStorageError(err: unknown, origin?: string): StorageError {
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    return err as StorageError;
  }
  const message = err instanceof Error ? err.message : String(err);
  const isPerm =
    message.toLowerCase().includes("cannot access") ||
    message.toLowerCase().includes("permission");
  return {
    code: isPerm ? "PERMISSION_REQUIRED" : "EXECUTION_FAILED",
    message,
    recoverable: true,
    ...(origin ? { origin } : {}),
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) u8[i] = bin.charCodeAt(i);
  return u8;
}
