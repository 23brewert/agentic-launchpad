// Documentation site for GitHub Pages. The knowledge base is generated from
// the repository's docs/ folder (scripts/sync-docs.mjs) on every build.
import starlight from "@astrojs/starlight";
import { defineConfig, passthroughImageService } from "astro/config";

const page = (slug) => `guides/${slug}`;

export default defineConfig({
  // Project pages URL. Set DOCS_SITE and DOCS_BASE for a custom domain (base "/").
  site: process.env.DOCS_SITE ?? "https://23brewert.github.io",
  base: process.env.DOCS_BASE ?? "/agentic-launchpad",
  trailingSlash: "always",
  image: { service: passthroughImageService() },
  integrations: [
    starlight({
      title: "Agentic Launchpad",
      description: "Open source control plane that lets AI coding agents ship apps to Kubernetes inside the guardrails your organization sets.",
      // The default brand. A white-label fork replaces these files and keeps the diagrams.
      logo: { light: "./src/assets/brand/lockup-light.svg", dark: "./src/assets/brand/lockup-dark.svg", replacesTitle: true },
      favicon: "/favicon.svg",
      head: [
        { tag: "meta", attrs: { property: "og:image", content: `${process.env.DOCS_SITE ?? "https://23brewert.github.io"}${process.env.DOCS_BASE ?? "/agentic-launchpad"}/og-card.png` } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
      ],
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/23brewert/agentic-launchpad" }],
      customCss: ["@fontsource/inter/400.css", "@fontsource/inter/600.css", "@fontsource/jetbrains-mono/400.css", "./src/styles/theme.css"],
      lastUpdated: false,
      pagination: true,
      sidebar: [
        { label: "Overview", items: [{ label: "What Launchpad is", link: "/" }, page("architecture")] },
        {
          label: "Get started",
          items: [page("prerequisites"), page("install"), page("homelab"), page("first-cluster"), page("helm-values"), page("terraform"), page("harness"), page("upgrading")],
        },
        {
          label: "Ship applications",
          items: [page("deploy"), page("launchpad-yaml"), page("logs"), page("environments"), page("gates"), page("secrets"), page("private-repositories"), page("upgrade-policy"), page("company-context")],
        },
        {
          label: "Operate",
          items: [page("capacity"), page("runtime"), page("costs"), page("teardown"), page("rbac"), page("scim"), page("agents"), page("audit"), page("backup-restore"), page("troubleshooting"), page("cilium-migration")],
        },
        {
          label: "Project",
          items: [page("threat-model"), page("supply-chain"), page("release-process")],
        },
      ],
    }),
  ],
});
