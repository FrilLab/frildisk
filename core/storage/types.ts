export type StorageKind =
  | "opfs"
  | "indexeddb"
  | "cache-storage"
  | "local-storage"
  | "session-storage";

export type StorageIdentity = Readonly<{
  origin: string;
  // Unknown partition identity must never be treated as unpartitioned.
  partition: "unknown" | "first-party";
  tabId: number;
  documentId: string;
}>;

export type StorageUsage =
  | { status: "estimated"; bytes: number; observedAt: number }
  | { status: "unavailable" | "not-scanned"; reason: string };

export interface StorageAdapter {
  readonly kind: StorageKind;
  measure(
    identity: StorageIdentity,
    signal: AbortSignal,
  ): Promise<StorageUsage>;
}
