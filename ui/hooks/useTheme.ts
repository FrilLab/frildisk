import { useEffect } from "react";
import type { ThemePreference } from "../../core/storage/types";

export function useTheme(preference: ThemePreference): void {
  useEffect(() => {
    const root = document.documentElement;
    const apply = (dark: boolean) => {
      root.classList.toggle("dark", dark);
      root.style.colorScheme = dark ? "dark" : "light";
    };

    if (preference === "dark") {
      apply(true);
      return;
    }
    if (preference === "light") {
      apply(false);
      return;
    }

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    apply(mq.matches);
    const onChange = (e: MediaQueryListEvent) => apply(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [preference]);
}
