import "@/assets/main.css";

import App from "@/windows/App";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initTheme } from "@/lib/theme.utils";
import { initUpdateEvents } from "@/store/update.store";

initTheme();
// Subscribe before the first render: main can replay an available update on
// did-finish-load, and a send before ipcRenderer.on is registered is dropped.
initUpdateEvents();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
