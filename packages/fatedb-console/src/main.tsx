import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import "./styles.css";

const rootEl = document.getElementById("root");
if (rootEl === null) throw new Error("missing #root mount element");
createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
