import { createRoot } from "react-dom/client";
import App from "./App";
import { AddonsProvider } from "./lib/addons";
import "./styles.css";

const container = document.getElementById("root");
if (!container) throw new Error("Root container missing in index.html");

createRoot(container).render(
  <AddonsProvider>
    <App />
  </AddonsProvider>,
);
