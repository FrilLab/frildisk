/** Accept only web origins; never retain paths or credentials. */
export function canonicalOrigin(input: string): string | null {
  try {
    const url = new URL(input);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}
