import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { HolidayProvider } from "./holiday/Holiday";
import "./index.css";
import "./holiday/holiday.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("No se encontró el contenedor de la aplicación");
}

createRoot(root).render(
  <StrictMode>
    <HolidayProvider>
      <App />
    </HolidayProvider>
  </StrictMode>,
);
