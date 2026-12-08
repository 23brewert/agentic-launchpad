import { useEffect, useState } from "react";

type Theme = "light" | "dark";

function initialTheme(): Theme {
  const saved = localStorage.getItem("lp-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// Portal shell on the Launchpad UI kit tokens. Screens and components come next.
export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("lp-theme", theme);
  }, [theme]);

  return (
    <>
      <header className="shell-header">
        <span className="shell-brand">Agentic Launchpad</span>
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
    </>
  );
}
