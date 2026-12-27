import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { registerServiceWorker } from "./api/push";
import { InvitePage, inviteToken } from "./pages/Invite";
import { LoginPage } from "./pages/Login";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");

const invite = inviteToken(window.location.pathname);

createRoot(root).render(
  <StrictMode>
    {invite ? (
      // Phase 11: accepting an invite, outside the app (no session yet).
      <InvitePage token={invite} />
    ) : window.location.pathname === "/login" ? (
      // The password login page (BROKK_LOGIN=password), outside the app.
      <LoginPage />
    ) : (
      // The service worker (/sw.js, scope "/") shows pushes and opens brokk
      // when one is tapped; it is registered once the owner is logged in.
      <App onSignedIn={() => void registerServiceWorker()} />
    )}
  </StrictMode>,
);
