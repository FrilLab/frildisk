import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: "__MSG_extName__",
    short_name: "FrilDisk",
    description: "__MSG_extDescription__",
    default_locale: "en",
    // Numeric MV3 version stays below 2.0.0 so a future production CWS upload of 2.0.0 is strictly increasing.
    version: "1.99.3",
    version_name: "2.0.0-rc.3",
    icons: {
      16: "icons/icon-16.png",
      32: "icons/icon-32.png",
      48: "icons/icon-48.png",
      128: "icons/icon-128.png",
    },
    permissions: ["storage", "activeTab", "scripting", "sidePanel"],
    optional_permissions: ["alarms", "notifications", "downloads"],
    optional_host_permissions: ["http://*/*", "https://*/*"],
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'",
    },
  },
});
