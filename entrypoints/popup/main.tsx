import { createRoot } from "react-dom/client";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("Popup root is missing");
createRoot(root).render(
  <main className="p-4">
    <h1 className="text-xl font-bold">
      <span className="text-[#1186CE]">Fril</span>Disk
    </h1>
    <p className="mt-2 text-sm">Browser Storage Manager</p>
    <p className="mt-4 text-sm">Development foundation. No sites scanned.</p>
  </main>,
);
