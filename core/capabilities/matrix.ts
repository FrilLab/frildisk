import type { StorageCapability, StorageKind } from "../storage/types";

/**
 * Explicit browser storage capability matrix.
 * FrilDisk uses this matrix to determine what operations are genuinely supported
 * rather than pretending every storage type supports measurement, inspection, or deletion.
 */
export const STORAGE_CAPABILITIES: Readonly<
  Record<StorageKind, StorageCapability>
> = {
  opfs: {
    kind: "opfs",
    label: "Origin Private File System (OPFS)",
    canMeasure: true,
    measurementSemantics: "logical-payload",
    canInspect: true,
    canEdit: false,
    canDeleteScoped: true,
    canSnapshot: true,
    canRestore: true,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Subject to Chromium third-party storage partitioning. Top-level document access reflects the first-party partition.",
    limitations:
      "Locked files (SyncAccessHandle held by a worker) cannot be deleted or overwritten while open. Logical file sizes may differ from physical disk allocation.",
  },
  indexeddb: {
    kind: "indexeddb",
    label: "IndexedDB",
    canMeasure: true,
    measurementSemantics: "estimated-quota",
    canInspect: true,
    canEdit: true,
    canDeleteScoped: true,
    canSnapshot: true,
    canRestore: true,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Partitioned by storage key in third-party frames. Top-level document inspection reads the first-party partition.",
    limitations:
      "indexedDB.databases() returns database names and versions without creating databases. Active connections in open tabs may block database deletion or version upgrades.",
  },
  "cache-storage": {
    kind: "cache-storage",
    label: "Cache Storage",
    canMeasure: true,
    measurementSemantics: "logical-payload",
    canInspect: true,
    canEdit: false,
    canDeleteScoped: true,
    canSnapshot: true,
    canRestore: true,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Partitioned by storage key. Separate from the browser HTTP Cache.",
    limitations:
      "Opaque cross-origin responses have unreadable bodies and headers; their byte size is unknown to script (reported as unknown, never zero) even though they consume quota padding.",
  },
  "local-storage": {
    kind: "local-storage",
    label: "Local Storage",
    canMeasure: true,
    measurementSemantics: "logical-payload",
    canInspect: true,
    canEdit: true,
    canDeleteScoped: true,
    canSnapshot: true,
    canRestore: true,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Shared across same-origin top-level documents in the same profile; partitioned in third-party frames.",
    limitations:
      "Measured as logical UTF-16 byte length (key + value characters * 2). Not included in navigator.storage.estimate() in all Chromium builds.",
  },
  "session-storage": {
    kind: "session-storage",
    label: "Session Storage",
    canMeasure: true,
    measurementSemantics: "logical-payload",
    canInspect: true,
    canEdit: true,
    canDeleteScoped: true,
    canSnapshot: true,
    canRestore: true,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Strictly scoped to a single tab and browsing context. Never treated as an origin-wide global store.",
    limitations:
      "Cleared automatically when the tab closes. Logical UTF-16 byte length only.",
  },
  "storage-buckets": {
    kind: "storage-buckets",
    label: "Storage Buckets",
    canMeasure: true,
    measurementSemantics: "estimated-quota",
    canInspect: true,
    canEdit: false,
    canDeleteScoped: false,
    canSnapshot: false,
    canRestore: false,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Named storage buckets are feature-detected via navigator.storageBuckets. Partition identity follows the document storage key.",
    limitations:
      "Feature availability depends on Chromium version and secure context (HTTPS or localhost). Scoped bucket deletion and snapshotting are disabled by default to avoid unexpected app state loss.",
  },
  "service-workers": {
    kind: "service-workers",
    label: "Service Workers",
    canMeasure: false,
    measurementSemantics: "physical-disk-unavailable",
    canInspect: true,
    canEdit: false,
    canDeleteScoped: false,
    canSnapshot: false,
    canRestore: false,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Scoped by registration URL and storage key. Requires secure context.",
    limitations:
      "FrilDisk inspects registration state and scope only. Automatic Service Worker unregistration is disabled by policy.",
  },
  cookies: {
    kind: "cookies",
    label: "Cookies",
    canMeasure: false,
    measurementSemantics: "physical-disk-unavailable",
    canInspect: false,
    canEdit: false,
    canDeleteScoped: false,
    canSnapshot: false,
    canRestore: false,
    requiresDocumentContext: false,
    requiredPermissions: [],
    partitioningNotes:
      "Cookies follow domain/path/CHIPS rules distinct from origin storage.",
    limitations:
      "Cookies are intentionally excluded from FrilDisk permissions, snapshots, and cleanup. Preserving cookies does NOT guarantee continued login (apps may store tokens in Local Storage or IndexedDB).",
  },
  "http-cache": {
    kind: "http-cache",
    label: "HTTP Cache",
    canMeasure: false,
    measurementSemantics: "physical-disk-unavailable",
    canInspect: false,
    canEdit: false,
    canDeleteScoped: false,
    canSnapshot: false,
    canRestore: false,
    requiresDocumentContext: false,
    requiredPermissions: [],
    partitioningNotes:
      "Keyed by network isolation key (top-frame site + frame site + URL). Distinct from Cache Storage API.",
    limitations:
      "Chromium extensions cannot accurately measure per-origin HTTP Cache bytes or guarantee origin-only HTTP Cache removal across all versions. FrilDisk never fabricates HTTP Cache sizes or silently falls back to browser-wide clearing.",
  },
  other: {
    kind: "other",
    label: "Other / Unattributed Quota",
    canMeasure: true,
    measurementSemantics: "estimated-quota",
    canInspect: false,
    canEdit: false,
    canDeleteScoped: false,
    canSnapshot: false,
    canRestore: false,
    requiresDocumentContext: true,
    requiredPermissions: ["activeTab", "scripting"],
    partitioningNotes:
      "Represents the difference between navigator.storage.estimate().usage and known breakdown categories, including padding, internal metadata, or unsupported stores.",
    limitations:
      "Cannot be inspected or selectively deleted directly. Never double-counted on top of total estimate.",
  },
};

export function getCapability(kind: StorageKind): StorageCapability {
  return STORAGE_CAPABILITIES[kind];
}

export function listCapabilities(): readonly StorageCapability[] {
  return Object.values(STORAGE_CAPABILITIES);
}

export function isCleanableKind(
  kind: StorageKind,
): kind is
  | "opfs"
  | "indexeddb"
  | "cache-storage"
  | "local-storage"
  | "session-storage" {
  return STORAGE_CAPABILITIES[kind].canDeleteScoped;
}

export type RuntimeEnvironmentCapabilities = Readonly<{
  hasChromeScripting: boolean;
  hasSidePanel: boolean;
  hasAlarms: boolean;
  hasNotifications: boolean;
  hasDownloads: boolean;
  hasOptionalHostPermission: boolean;
}>;

export async function detectRuntimeCapabilities(): Promise<RuntimeEnvironmentCapabilities> {
  const hasChromeScripting =
    typeof chrome?.scripting?.executeScript === "function";
  const hasSidePanel = typeof chrome?.sidePanel?.open === "function";
  let hasAlarms = false;
  let hasNotifications = false;
  let hasDownloads = false;
  let hasOptionalHostPermission = false;

  if (typeof chrome?.permissions?.contains === "function") {
    try {
      const [alarms, notifications, downloads, hosts] = await Promise.all([
        chrome.permissions.contains({ permissions: ["alarms"] }),
        chrome.permissions.contains({ permissions: ["notifications"] }),
        chrome.permissions.contains({ permissions: ["downloads"] }),
        chrome.permissions.contains({ origins: ["http://*/*", "https://*/*"] }),
      ]);
      hasAlarms = alarms;
      hasNotifications = notifications;
      hasDownloads = downloads;
      hasOptionalHostPermission = hosts;
    } catch {
      // Non-extension test context or restricted environment
    }
  }

  return {
    hasChromeScripting,
    hasSidePanel,
    hasAlarms,
    hasNotifications,
    hasDownloads,
    hasOptionalHostPermission,
  };
}
