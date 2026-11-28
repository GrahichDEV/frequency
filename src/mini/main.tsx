import { createRoot } from "react-dom/client";
import { MiniPlayer } from "./MiniPlayer";
import "./mini.css";

const container = document.getElementById("mini-root");
if (!container) throw new Error("Root container missing in mini.html");

createRoot(container).render(<MiniPlayer />);
