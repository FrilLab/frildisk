import { createRoot } from "react-dom/client";
import { DashboardApp } from "../../ui/dashboard/DashboardApp";
import "../../ui/theme.css";

const root = document.getElementById("root");
if (root) createRoot(root).render(<DashboardApp />);
