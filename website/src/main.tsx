import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import AdminApp from "./admin/AdminApp";
import StatusApp from "./status/StatusApp";
import "./index.css";

const isAdminRoute =
  window.location.pathname === "/admin" ||
  window.location.pathname.startsWith("/admin/");

const isStatusRoute =
  window.location.pathname === "/status" ||
  window.location.pathname === "/status/";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isAdminRoute ? <AdminApp /> : isStatusRoute ? <StatusApp /> : <App />}
  </StrictMode>,
);
