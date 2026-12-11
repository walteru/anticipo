import "./polyfills.js";
import "./style.css";

import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";

// Mesh is large, so it loads after the page shows something.
const App = lazy(() => import("./App.js"));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Suspense fallback={<p className="boot">Loading Anticipo…</p>}>
      <App />
    </Suspense>
  </StrictMode>,
);
