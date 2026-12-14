import { createRoot } from "react-dom/client";
import { App } from "./App";
import { cleanupPreprocessStorage } from "./features/passthrough/preprocess";
import "./style.css";

void cleanupPreprocessStorage();

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing root element");
}

createRoot(root).render(<App />);
