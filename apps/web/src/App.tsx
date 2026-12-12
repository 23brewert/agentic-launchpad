import { type Branding, DEFAULT_BRANDING } from "@launchpad/core";
import { useCallback, useEffect, useState } from "react";
import { AccessPage } from "./access/AccessPage.js";
import { ApiError, ApiUnreachableError, api } from "./api.js";
import { applyBranding, loadBranding } from "./branding.js";
import { ConnectPage } from "./connect/ConnectPage.js";
import { ConnectionMapPage } from "./connections/ConnectionMapPage.js";
import { ApprovePage } from "./oauth/ApprovePage.js";
import { ROLE_LABELS } from "./lib/model.js";
import { Link, usePath } from "./lib/router.js";
import { makeSession, type PortalSession, SessionContext } from "./lib/session.js";
import { OrgPage } from "./org/OrgPage.js";
import { NewProjectPage } from "./projects/NewProjectPage.js";
import { ProjectDetailPage } from "./projects/ProjectDetailPage.js";
import { ProjectsPage } from "./projects/ProjectsPage.js";
import { EnvironmentsPage } from "./settings/EnvironmentsPage.js";
import { BrandingPage } from "./settings/BrandingPage.js";
import { ClusterWizard } from "./settings/ClusterWizard.js";
import { ClustersPage } from "./settings/ClustersPage.js";
import { ImagesPage } from "./settings/ImagesPage.js";
import { UpgradePolicyPage } from "./settings/UpgradePolicyPage.js";
import { SignIn } from "./SignIn.js";
import { SpendPage } from "./spend/SpendPage.js";
import { ProvisioningPage } from "./identity/ProvisioningPage.js";
import { TeardownPolicyPage } from "./lifecycle/TeardownPolicyPage.js";
import { SecretStoresPage } from "./secrets/SecretStoresPage.js";
import { ContextPage } from "./context/ContextPage.js";
import { ContextDocumentPage } from "./context/ContextDocumentPage.js";
import { ErrorMessage } from "./StatusMessage.js";
import { AlertBell, AlertDetailPage, AlertsPage } from "./capacity/AlertsPage.js";
import { AlertSettingsPage } from "./capacity/AlertSettingsPage.js";
import { ClusterDetailPage } from "./capacity/ClusterDetailPage.js";
import { NotificationsPage } from "./capacity/NotificationsPage.js";
import { canReadClusters } from "./capacity/capacity.js";
import { AgentPolicyPage } from "./agents/AgentPolicyPage.js";
import { ApprovalDetailPage, ApprovalsPage } from "./agents/ApprovalsPage.js";
import { DeploymentsPage } from "./deployments/DeploymentsPage.js";
import { AuditPage } from "./audit/AuditPage.js";
import { canManageAgents, canReadAudit } from "./lib/model.js";

type Session = { kind: "loading" } | { kind: "signed-out" } | { kind: "unreachable" } | { kind: "busy"; status: number } | { kind: "signed-in"; session: PortalSession };

type Theme = "light" | "dark";

function initialTheme(): Theme {
  const saved = localStorage.getItem("lp-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function BrandMark({ branding, theme }: { branding: Branding; theme: Theme }) {
  const logo = theme === "dark" ? (branding.logoDarkUrl ?? branding.logoUrl) : branding.logoUrl;
  if (logo) return <img className="shell-logo" src={logo} alt={branding.productName} />;
  // The bundled Agentic Launchpad logo only while the product keeps its default
  // name; a white-labeled install without a logo shows its own name instead.
  if (branding.productName === DEFAULT_BRANDING.productName) {
    return <img className="shell-logo" src={`/brand/lockup-${theme}.svg`} alt={branding.productName} />;
  }
  return <span className="shell-brand">{branding.productName}</span>;
}

interface NavItem {
  path: string;
  label: string;
  /** Paths below this one also mark it active. */
  prefix?: boolean;
  adminOnly?: boolean;
  /** Shown to platform admins, security admins and cluster viewers. */
  clusterReaders?: boolean;
  /** Shown to platform and security admins. */
  agentManagers?: boolean;
  /** Shown to people who can read the audit log. */
  auditReaders?: boolean;
}

const NAV: { head: string; items: NavItem[] }[] = [
  {
    head: "Build and run",
    items: [
      { path: "/projects", label: "Projects", prefix: true },
      { path: "/connect", label: "Connect an agent" },
      { path: "/deployments", label: "Deployments", prefix: true },
      { path: "/approvals", label: "Approvals", prefix: true },
      { path: "/alerts", label: "Alerts", prefix: true },
    ],
  },
  {
    head: "Govern",
    items: [
      { path: "/organization", label: "Organization" },
      { path: "/spend", label: "Spend" },
      { path: "/context", label: "Company context", prefix: true },
      { path: "/access", label: "Access", adminOnly: true },
      { path: "/audit", label: "Audit log", auditReaders: true },
    ],
  },
  {
    head: "Admin",
    items: [
      { path: "/admin/environments", label: "Environments", adminOnly: true },
      { path: "/admin/clusters", label: "Clusters", clusterReaders: true, prefix: true },
      { path: "/admin/alerts", label: "Capacity and alerts", clusterReaders: true },
      { path: "/admin/notifications", label: "Notifications" },
      { path: "/admin/images", label: "Images and mirrors" },
      { path: "/admin/secrets", label: "Secret stores" },
      { path: "/admin/upgrade-policy", label: "Upgrade policy" },
      { path: "/admin/agents", label: "AI agents", agentManagers: true },
      { path: "/admin/teardown", label: "Auto-teardown", adminOnly: true },
      { path: "/admin/provisioning", label: "Identity provisioning", adminOnly: true },
      { path: "/admin/branding", label: "Branding", adminOnly: true },
    ],
  },
];

function isActive(item: NavItem, path: string): boolean {
  return path === item.path || (!!item.prefix && path.startsWith(`${item.path}/`));
}

/** Short summary of the user's strongest roles for the sidebar footer. */
function roleSummary(session: PortalSession): string {
  if (session.isPlatformAdmin) return ROLE_LABELS.platform_admin;
  const roles = [...new Set(session.bindings.map((b) => ROLE_LABELS[b.role]))];
  if (roles.length === 0) return "No roles yet";
  return roles.slice(0, 2).join(", ") + (roles.length > 2 ? ` and ${roles.length - 2} more` : "");
}

function Page({ path, session, onBrandingChanged }: { path: string; session: PortalSession; onBrandingChanged: () => void }) {
  if (path === "/" || path === "/projects") return <ProjectsPage />;
  if (path === "/projects/new") return <NewProjectPage />;
  const project = /^\/projects\/([0-9a-f-]{36})$/i.exec(path);
  if (project) return <ProjectDetailPage key={project[1]} id={project[1]!} />;
  const connections = /^\/projects\/([0-9a-f-]{36})\/connections\/([a-z][a-z0-9-]{0,19})$/.exec(path);
  if (connections) return <ConnectionMapPage projectId={connections[1]!} tier={connections[2]!} />;
  if (path === "/connect") return <ConnectPage />;
  if (path === "/approve-agent") return <ApprovePage me={session.me} />;
  if (path === "/organization") return <OrgPage />;
  if (path === "/deployments") return <DeploymentsPage />;
  if (path === "/approvals") return <ApprovalsPage />;
  const approval = /^\/approvals\/([0-9a-f-]{36})$/i.exec(path);
  if (approval) return <ApprovalDetailPage key={approval[1]} id={approval[1]!} />;
  if (path === "/audit") return <AuditPage />;
  if (path === "/admin/agents" && canManageAgents(session.bindings)) return <AgentPolicyPage />;
  if (path === "/spend") return <SpendPage />;
  if (path === "/context") return <ContextPage />;
  const contextDoc = /^\/context\/([0-9a-f-]{36})$/i.exec(path);
  if (contextDoc) return <ContextDocumentPage key={contextDoc[1]} id={contextDoc[1]!} />;
  if (path === "/access" && session.isPlatformAdmin) return <AccessPage />;
  const clusterReader = canReadClusters(session.bindings);
  if (path === "/admin/clusters" && clusterReader) return <ClustersPage />;
  if (path === "/admin/clusters/new" && session.isPlatformAdmin) return <ClusterWizard />;
  const cluster = /^\/admin\/clusters\/([a-z0-9-]{1,63})$/.exec(path);
  if (cluster && cluster[1] !== "new" && clusterReader) return <ClusterDetailPage key={cluster[1]} name={cluster[1]!} />;
  if (path === "/admin/alerts" && clusterReader) return <AlertSettingsPage />;
  if (path === "/admin/notifications") return <NotificationsPage />;
  if (path === "/alerts") return <AlertsPage />;
  const alert = /^\/alerts\/([0-9a-f-]{36})$/i.exec(path);
  if (alert) return <AlertDetailPage key={alert[1]} id={alert[1]!} />;
  if (path === "/admin/images") return <ImagesPage />;
  if (path === "/admin/secrets") return <SecretStoresPage />;
  if (path === "/admin/upgrade-policy") return <UpgradePolicyPage />;
  if (path === "/admin/environments" && session.isPlatformAdmin) return <EnvironmentsPage />;
  if (path === "/admin/teardown" && session.isPlatformAdmin) return <TeardownPolicyPage />;
  if (path === "/admin/provisioning" && session.isPlatformAdmin) return <ProvisioningPage />;
  if (path === "/admin/branding" && session.isPlatformAdmin) return <BrandingPage onBrandingChanged={onBrandingChanged} />;
  return (
    <main className="shell-main">
      <ErrorMessage title="Page not found.">
        <Link to="/projects">Go to projects</Link>
      </ErrorMessage>
    </main>
  );
}

function Sidebar(props: { branding: Branding; theme: Theme; session: PortalSession; path: string; onSignOutEverywhere: () => void }) {
  const { session, path } = props;
  const [showId, setShowId] = useState(false);
  return (
    <div className="sidebar-col">
    <nav className="sidebar" aria-label="Main">
      <div className="sidebar-brand">
        <BrandMark branding={props.branding} theme={props.theme} />
      </div>
      {NAV.map((section) => {
        const items = section.items.filter(
          (item) =>
            (!item.adminOnly || session.isPlatformAdmin) &&
            (!item.clusterReaders || canReadClusters(session.bindings)) &&
            (!item.agentManagers || canManageAgents(session.bindings)) &&
            (!item.auditReaders || canReadAudit(session.bindings)),
        );
        if (items.length === 0) return null;
        return (
          <div className="sidebar-section" key={section.head}>
            <span className="eyebrow">{section.head}</span>
            {items.map((item) => (
              <Link key={item.path} to={item.path} className="sidebar-link" aria-current={isActive(item, path) ? "page" : undefined}>
                {item.label}
              </Link>
            ))}
          </div>
        );
      })}
      <div className="sidebar-user">
        <span className="avatar" aria-hidden="true">
          {(session.me.name || session.me.email).slice(0, 2).toUpperCase()}
        </span>
        <div className="sidebar-user-text">
          <span className="sidebar-user-name">{session.me.name || session.me.email}</span>
          <span className="hint">{roleSummary(session)}</span>
          <button type="button" className="link-button hint" aria-expanded={showId} onClick={() => setShowId(!showId)}>
            {showId ? "Hide user id" : "Show user id"}
          </button>
          {showId && <code className="user-id">{session.me.userId}</code>}
          <button type="button" className="link-button hint" onClick={props.onSignOutEverywhere}>
            Sign out everywhere
          </button>
        </div>
      </div>
    </nav>
    </div>
  );
}

// Portal shell on the Launchpad UI kit tokens: checks the session, then shows sign-in or the portal.
export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [branding, setBranding] = useState<Branding>(DEFAULT_BRANDING);
  const path = usePath();

  const reloadBranding = useCallback(() => {
    void loadBranding().then(setBranding);
  }, []);
  useEffect(reloadBranding, [reloadBranding]);

  useEffect(() => applyBranding(branding), [branding]);

  const [session, setSession] = useState<Session>({ kind: "loading" });
  const refresh = useCallback(() => {
    Promise.all([api.me(), api.myBindings()]).then(
      ([me, bindings]) => setSession({ kind: "signed-in", session: makeSession(me, bindings.items) }),
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 401) setSession({ kind: "signed-out" });
        else if (error instanceof ApiUnreachableError) setSession({ kind: "unreachable" });
        // A rate limit or a server error says nothing about the session: keep it and try again.
        else if (error instanceof ApiError && (error.status === 429 || error.status >= 500)) setSession({ kind: "busy", status: error.status });
        else setSession({ kind: "signed-out" });
      },
    );
  }, []);
  useEffect(refresh, [refresh]);
  useEffect(() => {
    if (session.kind !== "busy") return;
    const timer = setTimeout(refresh, 10_000);
    return () => clearTimeout(timer);
  }, [session, refresh]);

  function signOut() {
    void api.logout().finally(() => setSession({ kind: "signed-out" }));
  }
  function signOutEverywhere() {
    void api.logoutEverywhere().finally(() => setSession({ kind: "signed-out" }));
  }

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("lp-theme", theme);
  }, [theme]);

  const themeButton = (
    <button type="button" className="button button-small" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
      {theme === "dark" ? "Light theme" : "Dark theme"}
    </button>
  );
  const footer = branding.poweredBy && <footer className="shell-footer">Powered by {DEFAULT_BRANDING.productName}</footer>;

  if (session.kind === "signed-in") {
    return (
      <SessionContext.Provider value={session.session}>
        <div className="portal">
          <Sidebar branding={branding} theme={theme} session={session.session} path={path} onSignOutEverywhere={signOutEverywhere} />
          <div className="portal-body">
            <header className="topbar">
              {session.session.bindings.length === 0 && (
                <span className="hint no-roles" role="status">
                  You have no roles yet.{" "}
                  {session.session.me.groups.length
                    ? `Your sign-in carried these groups: ${session.session.me.groups.join(", ")}. `
                    : "Your sign-in carried no groups, so check the IdP groups claim. "}
                  A platform admin can grant one, or set LAUNCHPAD_ADMIN_GROUP to one of these groups.
                </span>
              )}
              <div className="shell-actions">
                <AlertBell />
                <a className="button button-small" href={branding.supportUrl ?? "https://23brewert.github.io/agentic-launchpad/"} target="_blank" rel="noreferrer">
                  Help
                </a>
                {themeButton}
                <button type="button" className="button button-small" onClick={signOut}>
                  Sign out
                </button>
              </div>
            </header>
            <Page path={path} session={session.session} onBrandingChanged={reloadBranding} />
            {footer}
          </div>
        </div>
      </SessionContext.Provider>
    );
  }

  return (
    <>
      <header className="shell-header">
        <div className="shell-left">
          <BrandMark branding={branding} theme={theme} />
        </div>
        <div className="shell-actions">{themeButton}</div>
      </header>
      {session.kind === "signed-out" && <SignIn productName={branding.productName} onSignedIn={refresh} />}
      {session.kind === "busy" && (
        <main className="shell-main">
          <ErrorMessage title={session.status === 429 ? "Launchpad is busy." : "Launchpad had a problem loading your session."}>
            {session.status === 429 ? "Too many requests in the last minute. " : `The server answered ${session.status}. `}
            You are still signed in. This page tries again in 10 seconds.{" "}
            <button type="button" className="button button-small" onClick={refresh}>
              Try now
            </button>
          </ErrorMessage>
        </main>
      )}
      {session.kind === "unreachable" && (
        <main className="shell-main">
          <ErrorMessage title="Cannot reach the Launchpad API.">
            Check that the API is running on port 8080, then reload this page.
          </ErrorMessage>
        </main>
      )}
      {footer}
    </>
  );
}
