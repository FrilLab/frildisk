import { describe, expect, it } from "vitest";
import { canonicalOrigin } from "../core/storage/origin";

describe("canonicalOrigin", () => {
  it("retains scheme and non-default port but not path", () => {
    expect(canonicalOrigin("https://Example.com:8443/path?token=secret")).toBe(
      "https://example.com:8443",
    );
    expect(canonicalOrigin("http://localhost:4173/")).not.toBe(
      canonicalOrigin("http://localhost:4174/"),
    );
  });

  it("rejects unsupported schemes, malformed URLs and credentials", () => {
    for (const value of [
      "chrome://settings",
      "file:///tmp/a",
      "blob:https://example.com/id",
      "https://u:p@example.com",
      "invalid",
    ]) {
      expect(canonicalOrigin(value)).toBeNull();
    }
  });
});
