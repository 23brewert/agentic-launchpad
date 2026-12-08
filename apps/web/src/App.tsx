import { type Branding, DEFAULT_BRANDING } from "@launchpad/core";
import { useEffect, useState } from "react";
import { applyBranding, loadBranding } from "./branding.js";

type Theme = "light" | "dark";

function initialTheme(): Theme {
  const saved = localStorage.getItem("lp-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function BrandMark({ branding, theme }: { branding: Branding; theme: Theme }) {
  const logo = theme === "dark" ? (branding.logoDarkUrl ?? branding.logoUrl) : branding.logoUrl;
  if (logo) return <img className="shell-logo" src={logo} alt={branding.productName} />;
  return <span className="shell-brand">{branding.productName}</span>;
}

// Portal shell on the Launchpad UI kit tokens. Screens and components come next.
export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [branding, setBranding] = useState<Branding>(DEFAULT_BRANDING);

  useEffect(() => {
    void loadBranding().then(setBranding);
  }, []);

  useEffect(() => applyBranding(branding), [branding]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("lp-theme", theme);
  }, [theme]);

  return (
    <>
      <header className="shell-header">
        <BrandMark branding={branding} theme={theme} />
        <button
          type="button"
          className="button"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        >
          {theme === "dark" ? "Light theme" : "Dark theme"}
        </button>
      </header>
      <main className="shell-main">
        <h1>Projects</h1>
        <p className="shell-lead">Projects and deployments you can access will appear here.</p>
        <section className="panel">No projects yet.</section>
      </main>
      {branding.poweredBy && (
        <footer className="shell-footer">Powered by {DEFAULT_BRANDING.productName}</footer>
      )}
    </>
  );
}
