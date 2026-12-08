import { type Branding, DEFAULT_BRANDING } from "@launchpad/core";
import type { Project } from "@launchpad/core";
import { useCallback, useEffect, useState } from "react";
import { ApiError, ApiUnreachableError, api, type Me } from "./api.js";
import { applyBranding, loadBranding } from "./branding.js";
import { ConnectPage } from "./connect/ConnectPage.js";
import { ApprovePage } from "./oauth/ApprovePage.js";
import { SignIn } from "./SignIn.js";
import { ErrorMessage } from "./StatusMessage.js";

type Session = { kind: "loading" } | { kind: "signed-out" } | { kind: "unreachable" } | { kind: "signed-in"; me: Me };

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

function Projects() {
  const [projects, setProjects] = useState<Project[] | undefined>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    api.projects().then(
      (result) => setProjects(result.items),
      () => setFailed(true),
    );
  }, []);

  return (
    <main className="shell-main">
      <h1>Projects</h1>
      <p className="shell-lead">Projects and deployments you can access will appear here.</p>
      {failed && <ErrorMessage title="Projects could not be loaded." />}
      {!failed && projects === undefined && <section className="panel">Loading projects.</section>}
      {projects?.length === 0 && <section className="panel">No projects yet.</section>}
      {projects && projects.length > 0 && (
        <section className="panel">
          <ul className="list">
            {projects.map((project) => (
              <li key={project.id}>
                <strong>{project.name}</strong> <span className="mono muted">{project.slug}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

const PAGES = [
  { path: "/", label: "Projects" },
  { path: "/connect", label: "Connect an agent" },
] as const;
type PagePath = (typeof PAGES)[number]["path"];

function currentPage(): PagePath {
  return PAGES.find((p) => p.path === window.location.pathname)?.path ?? "/";
}

// Portal shell on the Launchpad UI kit tokens: checks the session, then shows sign-in or the portal.
export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [branding, setBranding] = useState<Branding>(DEFAULT_BRANDING);

  useEffect(() => {
    void loadBranding().then(setBranding);
  }, []);

  useEffect(() => applyBranding(branding), [branding]);

  const [page, setPage] = useState<PagePath>(currentPage);
  useEffect(() => {
    const onPop = () => setPage(currentPage());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  function navigate(event: React.MouseEvent, path: PagePath) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    window.history.pushState(null, "", path);
    setPage(path);
  }

  const [session, setSession] = useState<Session>({ kind: "loading" });
  const refresh = useCallback(() => {
    api.me().then(
      (me) => setSession({ kind: "signed-in", me }),
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 401) setSession({ kind: "signed-out" });
        else if (error instanceof ApiUnreachableError) setSession({ kind: "unreachable" });
        else setSession({ kind: "signed-out" });
      },
    );
  }, []);
  useEffect(refresh, [refresh]);

  function signOut() {
    void api.logout().finally(() => setSession({ kind: "signed-out" }));
  }

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("lp-theme", theme);
  }, [theme]);

  return (
    <>
      <header className="shell-header">
        <div className="shell-left">
          <BrandMark branding={branding} theme={theme} />
          {session.kind === "signed-in" && (
            <nav className="shell-nav" aria-label="Main">
              {PAGES.map((p) => (
                <a
                  key={p.path}
                  href={p.path}
                  aria-current={page === p.path ? "page" : undefined}
                  onClick={(event) => navigate(event, p.path)}
                >
                  {p.label}
                </a>
              ))}
            </nav>
          )}
        </div>
        <div className="shell-actions">
          {session.kind === "signed-in" && (
            <>
              <span className="muted">{session.me.name || session.me.email}</span>
              <button type="button" className="button" onClick={signOut}>
                Sign out
              </button>
            </>
          )}
          <button
          type="button"
          className="button"
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        >
          {theme === "dark" ? "Light theme" : "Dark theme"}
          </button>
        </div>
      </header>
      {session.kind === "signed-in" &&
        (window.location.pathname === "/approve-agent" ? (
          <ApprovePage me={session.me} />
        ) : page === "/connect" ? (
          <ConnectPage />
        ) : (
          <Projects />
        ))}
      {session.kind === "signed-out" && <SignIn productName={branding.productName} onSignedIn={refresh} />}
      {session.kind === "unreachable" && (
        <main className="shell-main">
          <ErrorMessage title="Cannot reach the Launchpad API.">
            Check that the API is running on port 8080, then reload this page.
          </ErrorMessage>
        </main>
      )}
      {branding.poweredBy && (
        <footer className="shell-footer">Powered by {DEFAULT_BRANDING.productName}</footer>
      )}
    </>
  );
}
