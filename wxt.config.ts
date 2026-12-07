import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: "FrilDisk – Browser Storage Manager",
    short_name: "FrilDisk",
    description: "Local-first browser storage management.",
    permissions: ["storage", "activeTab", "scripting"],
    optional_host_permissions: ["http://*/*", "https://*/*"],
  },
});
