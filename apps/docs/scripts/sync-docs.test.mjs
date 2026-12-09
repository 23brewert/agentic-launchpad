import assert from "node:assert/strict";
import { test } from "node:test";
import { REPO_URL, rewriteLink, toPage } from "./sync-docs.mjs";

test("links between docs become site links", () => {
  assert.equal(rewriteLink("install.md"), "../install/");
  assert.equal(rewriteLink("runtime.md#connection-map"), "../runtime/#connection-map");
});

test("links into the repository go to GitHub", () => {
  assert.equal(rewriteLink("../deploy/helm/launchpad"), `${REPO_URL}/blob/main/deploy/helm/launchpad`);
  assert.equal(rewriteLink("../README.md#quick-start"), `${REPO_URL}/blob/main/README.md#quick-start`);
});

test("absolute links and anchors are kept", () => {
  assert.equal(rewriteLink("https://example.com/x.md"), "https://example.com/x.md");
  assert.equal(rewriteLink("#settings"), "#settings");
});

test("pages get front matter and keep code blocks as written", () => {
  const page = toPage("# Install\n\nSee [prerequisites.md](prerequisites.md) first.\n\n```md\n[x](y.md)\n```\n");
  assert.match(page, /^---\ntitle: "Install"\ndescription: "See prerequisites.md first."/);
  assert.match(page, /\]\(\.\.\/prerequisites\/\)/);
  assert.match(page, /\[x\]\(y\.md\)/);
  assert.doesNotMatch(page, /^# Install/m);
});

test("links named after a file read as that page's title", () => {
  const page = toPage("# A\n\nSee [install.md](install.md#step) and [the guide](install.md).\n", { "install.md": "Installing Launchpad" });
  assert.match(page, /\[Installing Launchpad\]\(\.\.\/install\/#step\)/);
  assert.match(page, /\[the guide\]\(\.\.\/install\/\)/);
});

test("docs/images pictures load from the site and keep their theme", () => {
  const page = toPage(
    "# A\n\nIntro.\n\n![Flow](images/flow-light.svg#gh-light-mode-only)\n![Flow](images/flow-dark.svg#gh-dark-mode-only)\n![Logo](https://example.com/x.png)\n",
    {},
    "/agentic-launchpad",
  );
  assert.match(page, /<img src="\/agentic-launchpad\/images\/flow-light\.svg" alt="Flow" class="dark:sl-hidden" \/>/);
  assert.match(page, /<img src="\/agentic-launchpad\/images\/flow-dark\.svg" alt="Flow" class="light:sl-hidden" \/>/);
  assert.match(page, /!\[Logo\]\(https:\/\/example\.com\/x\.png\)/);
});
