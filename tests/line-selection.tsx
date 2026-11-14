import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useStore } from "../src/store";
import Settings from "../src/pages/Settings";
import Profile from "../src/pages/Profile";
import { api } from "../src/api";
import { ToastHost } from "../src/components/ui";
import { autoLineEnabled, initAutoLine, pickLine } from "../src/autoLine";
import "../src/index.css";

const controls = { autoLineEnabled, initAutoLine, pickLine, login: async () => {} };
Object.assign(window, { lineSelectionControls: controls });
initAutoLine();

function Probe() {
  const store = useStore();
  useEffect(() => {
    Object.assign(window, { lineSelectionSnapshot: { lineEpoch: store.lineEpoch, user: store.user, ready: store.strictSecurityReady } });
    Object.assign(controls, {
      login: async () => { const result = await api.login("fixture-user", "fixture-password"); store.setUser(result.user); },
    });
  }, [store]);
  return null;
}

createRoot(document.querySelector("#root")!).render(
  <AppProvider>
    {new URLSearchParams(location.search).has("profile") ? <Profile wide /> : <Settings wide={innerWidth >= 900} onBack={() => {}} />}
    <ToastHost />
    <Probe />
  </AppProvider>,
);
