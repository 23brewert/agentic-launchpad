// Copies the repository's docs/*.md into the site's content collection, so the
// knowledge base and the repository never drift. Each page gets front matter
// from its first heading and paragraph, and links are rewritten: links to
// other docs become site links, links into the repository go to GitHub.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_URL = "https://github.com/23brewert/agentic-launchpad";

/** Rewrites one Markdown link target found in docs/<page>.md. */
export function rewriteLink(target) {
  if (/^([a-z]+:|#|\/)/i.test(target)) return target;
  const [path, hash = ""] = target.split("#");
  const anchor = hash ? `#${hash}` : "";
  if (/^[\w-]+\.md$/.test(path)) return `../${path.replace(/\.md$/, "")}/${anchor}`;
  // Anything else is relative to docs/ in the repository.
  const repoPath = posix.normalize(posix.join("docs", path));
  if (repoPath.startsWith("..")) return target;
  return `${REPO_URL}/blob/main/${repoPath}${anchor}`;
}

/**
 * Rewrites a docs/images picture. GitHub shows `#gh-light-mode-only` and
 * `#gh-dark-mode-only` pictures in one theme only; the site does the same with
 * Starlight's theme classes. `base` is the site base path.
 */
export function rewriteImage(alt, target, base = "") {
  const [path, hash = ""] = target.split("#");
  if (/^([a-z]+:|\/)/i.test(path) || !path.startsWith("images/")) return null;
  const hide = hash === "gh-light-mode-only" ? "dark:sl-hidden" : hash === "gh-dark-mode-only" ? "light:sl-hidden" : "";
  const cls = hide ? ` class="${hide}"` : "";
  const safeAlt = alt.replace(/"/g, "&quot;");
  return `<img src="${base}/${path}" alt="${safeAlt}"${cls} />`;
}

/** The first heading of a doc, its page title. */
export function titleOf(markdown) {
  const h1 = markdown.split("\n").find((l) => l.startsWith("# "));
  return h1 ? h1.slice(2).trim() : "Untitled";
}

/**
 * Turns docs/<name>.md into a Starlight page. `titles` maps file names to page
 * titles, so a link written as [install.md](install.md) reads "Installing
 * Launchpad on RKE2" on the site.
 */
export function toPage(markdown, titles = {}, base = "") {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const h1 = lines.findIndex((l) => l.startsWith("# "));
  const title = h1 >= 0 ? lines[h1].slice(2).trim() : "Untitled";
  const body = (h1 >= 0 ? lines.slice(h1 + 1) : lines).join("\n").trim();
  const firstParagraph = body.split(/\n\s*\n/).find((p) => p.trim() && !/^[#|`<>-]/.test(p.trim())) ?? "";
  const description = firstParagraph
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  let inFence = false;
  const rewritten = body
    .split("\n")
    .map((line) => {
      if (line.trimStart().startsWith("```")) inFence = !inFence;
      if (inFence) return line;
      return line.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, bang, text, t) => {
        if (bang) return rewriteImage(text, t, base) ?? whole;
        const file = t.split("#")[0];
        const label = text === file && titles[file] ? titles[file] : text;
        return `[${label}](${rewriteLink(t)})`;
      });
    })
    .join("\n");
  const front = ["---", `title: ${JSON.stringify(title)}`, `description: ${JSON.stringify(description)}`, "editUrl: false", "---", ""];
  return `${front.join("\n")}\n${rewritten}\n`;
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = join(here, "..", "..", "..", "docs");
  const target = join(here, "..", "src", "content", "docs", "guides");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const files = readdirSync(source).filter((f) => f.endsWith(".md"));
  const texts = Object.fromEntries(files.map((f) => [f, readFileSync(join(source, f), "utf8")]));
  const titles = Object.fromEntries(files.map((f) => [f, titleOf(texts[f])]));
  const base = (process.env.DOCS_BASE ?? "/agentic-launchpad").replace(/\/$/, "");
  for (const file of files) writeFileSync(join(target, file), toPage(texts[file], titles, base));
  const images = join(here, "..", "public", "images");
  rmSync(images, { recursive: true, force: true });
  if (existsSync(join(source, "images"))) cpSync(join(source, "images"), images, { recursive: true });
  console.log(`synced ${files.length} pages from docs/`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
