import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import { reportClientError } from './components/ErrorBoundary';

window.addEventListener('error', event => reportClientError(event.error ?? event.message));
window.addEventListener('unhandledrejection', event => reportClientError(event.reason));

// After a deploy, open tabs can fail to load old lazy chunks.
// Reload once, guarded by a sessionStorage flag to avoid loops.
window.addEventListener("vite:preloadError", () => {
  try {
    if (sessionStorage.getItem("chunk-reload") === "1") return;
    sessionStorage.setItem("chunk-reload", "1");
    window.location.reload();
  } catch {
    window.location.reload();
  }
});

createRoot(document.getElementById("root")!).render(<App />);
