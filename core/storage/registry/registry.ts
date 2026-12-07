import { getCapability } from "../../capabilities/matrix";
import type {
  StorageAdapter,
  StorageCapability,
  StorageIdentity,
  StorageKind,
  StorageUsage,
} from "../types";

export class StorageAdapterRegistry {
  private readonly adapters = new Map<StorageKind, StorageAdapter>();

  register(adapter: StorageAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: StorageKind): StorageAdapter | undefined {
    return this.adapters.get(kind);
  }

  list(): readonly StorageAdapter[] {
    return Array.from(this.adapters.values());
  }

  listCapabilities(): readonly StorageCapability[] {
    return this.list().map((a) => a.capability);
  }

  async measureAll(
    identity: StorageIdentity,
    signal: AbortSignal,
  ): Promise<ReadonlyMap<StorageKind, StorageUsage>> {
    const results = new Map<StorageKind, StorageUsage>();
    for (const adapter of this.adapters.values()) {
      if (signal.aborted) {
        results.set(adapter.kind, {
          status: "unavailable",
          bytes: null,
          reason: "Operation aborted",
        });
        continue;
      }
      if (!adapter.capability.canMeasure) {
        results.set(adapter.kind, {
          status: "unavailable",
          bytes: null,
          reason: adapter.capability.limitations,
        });
        continue;
      }
      try {
        const usage = await adapter.measure(identity, signal);
        results.set(adapter.kind, usage);
      } catch (err) {
        results.set(adapter.kind, {
          status: "unavailable",
          bytes: null,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }
}

export function createUnavailableAdapter(kind: StorageKind): StorageAdapter {
  const capability = getCapability(kind);
  return {
    kind,
    capability,
    async measure(): Promise<StorageUsage> {
      return {
        status: "unavailable",
        bytes: null,
        reason: capability.limitations,
      };
    },
  };
}
