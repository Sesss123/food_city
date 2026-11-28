import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RetailApp, EnterpriseAdmin } from "@retail/ui";
import "./style.css";
const root = document.getElementById("root");
if (!root) throw new Error("Root element missing");
createRoot(root).render(
  <StrictMode>
    <RetailApp
      title="Administration"
      apiUrl={
        import.meta.env.VITE_API_URL ||
        (import.meta.env.DEV ? "http://localhost:3100" : window.location.origin)
      }
      basename={import.meta.env.BASE_URL}
      sharedDashboards={import.meta.env.VITE_SHARED_DASHBOARDS === "true"}
      wide
    >
      <EnterpriseAdmin />
    </RetailApp>
  </StrictMode>,
);
