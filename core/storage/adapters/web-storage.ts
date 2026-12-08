import type { WebStorageItem } from "../types";
import type { PageOpResult } from "./types";

/**
 * List Local or Session Storage items.
 * When `revealSensitive` is false (default), raw `value` is omitted for sensitive
 * keys so secret payloads are never transmitted during normal read-only inspection.
 */
export async function pageWebStorageList(
  expectedOrigin: string,
  area: "local" | "session",
  revealSensitive = false,
): Promise<PageOpResult<WebStorageItem[]>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    const store =
      area === "local" ? window.localStorage : window.sessionStorage;
    const sensitiveRe =
      /(token|auth|session|secret|password|passwd|pwd|jwt|bearer|api[_-]?key|credential|cookie|csrf|xsrf)/i;
    const jwtRe =
      /^eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
    const items: WebStorageItem[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key === null) continue;
      const value = store.getItem(key) ?? "";
      const isSensitive =
        sensitiveRe.test(key) ||
        jwtRe.test(value.trim()) ||
        /^Bearer\s+[A-Za-z0-9._~+/-]{12,}=*$/i.test(value.trim());
      items.push({
        key,
        ...(!isSensitive || revealSensitive ? { value } : {}),
        redactedValue: isSensitive
          ? `[REDACTED • ${value.length} chars]`
          : value,
        isSensitive,
        logicalBytes: (key.length + value.length) * 2,
      });
    }
    items.sort((a, b) => a.key.localeCompare(b.key));
    return { ok: true, data: items };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pageWebStorageMutate(
  expectedOrigin: string,
  area: "local" | "session",
  action: "set" | "delete",
  key: string,
  value: string,
  conflictPolicy: "skip" | "replace" | "rename" = "replace",
): Promise<PageOpResult<{ ok: true; skipped?: boolean; finalKey: string }>> {
  try {
    if (window.location.origin !== expectedOrigin) {
      return {
        ok: false,
        errorCode: "NAVIGATION_CHANGED",
        errorMessage: "Origin changed.",
      };
    }
    if (window.top !== window) {
      return {
        ok: false,
        errorCode: "AMBIGUOUS_PARTITION",
        errorMessage: "Blocked outside top-level document.",
      };
    }
    const store =
      area === "local" ? window.localStorage : window.sessionStorage;
    if (action === "delete") {
      store.removeItem(key);
      return { ok: true, data: { ok: true, finalKey: key } };
    }

    let finalKey = key;
    const exists = store.getItem(key) !== null;
    if (exists) {
      if (conflictPolicy === "skip") {
        return { ok: true, data: { ok: true, skipped: true, finalKey: key } };
      }
      if (conflictPolicy === "rename") {
        let found = false;
        for (let n = 1; n <= 999; n += 1) {
          const candidate = `${key}.restored-${n}`;
          if (store.getItem(candidate) === null) {
            finalKey = candidate;
            found = true;
            break;
          }
        }
        if (!found) {
          return {
            ok: false,
            errorCode: "EXECUTION_FAILED",
            errorMessage: "Unable to find a collision-free key name.",
          };
        }
      }
    }

    store.setItem(finalKey, value);
    return { ok: true, data: { ok: true, finalKey } };
  } catch (err) {
    return {
      ok: false,
      errorCode: "EXECUTION_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}
