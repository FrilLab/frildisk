import { describe, expect, it } from "vitest";
import {
  canonicalOrigin,
  extractSiteGroup,
  formatOriginLabel,
  isInspectableUrl,
  originsEqual,
  parseOriginIdentity,
  redactUrlToOrigin,
} from "../core/storage/origin";

describe("canonicalOrigin & origin identity", () => {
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
      "chrome-extension://abcdef/popup.html",
      "file:///tmp/a",
      "blob:https://example.com/id",
      "https://u:p@example.com",
      "about:blank",
      "invalid",
    ]) {
      expect(canonicalOrigin(value)).toBeNull();
    }
  });

  it("groups registrable domains and preserves localhost / IP literals", () => {
    expect(extractSiteGroup("app.docs.example.com")).toBe("example.com");
    expect(extractSiteGroup("sub.service.co.kr")).toBe("service.co.kr");
    expect(extractSiteGroup("localhost")).toBe("localhost");
    expect(extractSiteGroup("127.0.0.1")).toBe("127.0.0.1");
  });

  it("identifies restricted browser store URLs as non-inspectable", () => {
    expect(isInspectableUrl("https://example.com/app")).toBe(true);
    expect(isInspectableUrl("http://localhost:4173/")).toBe(true);
    expect(isInspectableUrl("https://chromewebstore.google.com/detail/x")).toBe(
      false,
    );
    expect(isInspectableUrl("chrome://extensions")).toBe(false);
    expect(isInspectableUrl(undefined)).toBe(false);
  });

  it("parses full OriginIdentity and redacts URLs to origin only", () => {
    const id = parseOriginIdentity(
      "https://Sub.Example.org:8443/secret?a=1#frag",
    );
    expect(id).toEqual({
      origin: "https://sub.example.org:8443",
      scheme: "https:",
      hostname: "sub.example.org",
      port: "8443",
      siteGroup: "example.org",
    });
    expect(formatOriginLabel("https://example.com")).toBe("example.com");
    expect(formatOriginLabel("http://localhost:4173")).toBe("localhost:4173");
    expect(originsEqual("https://EXAMPLE.com/a", "https://example.com/b")).toBe(
      true,
    );
    expect(redactUrlToOrigin("https://example.com/private?token=123")).toBe(
      "https://example.com",
    );
    expect(redactUrlToOrigin("chrome://settings")).toBe("[non-web-url]");
  });
});
