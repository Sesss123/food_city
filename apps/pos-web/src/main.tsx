import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RetailApp } from "@retail/ui";
import "./style.css";
import "./checkout.css";
import { Checkout } from "./checkout.js";
const root = document.getElementById("root");
if (!root) throw new Error("Root element missing");
const sharedDashboards = import.meta.env.VITE_SHARED_DASHBOARDS === "true";
createRoot(root).render(
  <StrictMode>
    <RetailApp
      title="Point of sale"
      apiUrl={
        import.meta.env.VITE_API_URL ||
        (import.meta.env.DEV ? "http://localhost:3100" : window.location.origin)
      }
      basename={import.meta.env.BASE_URL}
      sharedDashboards={sharedDashboards}
    >
      <Checkout sharedDashboards={sharedDashboards} />
    </RetailApp>
  </StrictMode>,
);
