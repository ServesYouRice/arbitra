import "./app/fonts.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.js";
import { startTheme } from "./app/theme.js";

const root = document.getElementById("root");
if (root === null) throw new Error("ROOT_ELEMENT_MISSING");
// The theme this browser chose is set before the app's first render, so the app never renders in the other one first.
startTheme();
createRoot(root).render(<StrictMode><App /></StrictMode>);
