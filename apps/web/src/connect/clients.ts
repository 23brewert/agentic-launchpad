// How to connect the Launchpad MCP server to each agent client.
// Checked against each vendor's setup docs on 2026-12-08; recheck when a client changes its UI.
// Every client signs in with OAuth: the client opens a browser, the person signs in to
// Launchpad (through the organization's IdP) and approves the agent. No tokens to copy.

export interface ConnectInfo {
  mcpUrl: string;
  serverName: string;
  /** True when the MCP server offers OAuth sign-in for agents. */
  oauth: boolean;
}

export type Block =
  | { kind: "text"; text: string }
  | { kind: "steps"; items: string[] }
  | { kind: "code"; label: string; code: string };

export interface Client {
  id: string;
  name: string;
  /** Where the client runs; shown under the name. */
  kind: string;
  /** Connections come from the vendor's cloud, so the URL must be public HTTPS. */
  cloudHosted: boolean;
  docsUrl: string;
  blocks: (info: ConnectInfo) => Block[];
}

const json = (value: unknown) => JSON.stringify(value, null, 2);
const APPROVE = "A browser opens: sign in to Launchpad if asked, check the agent's name, and click Approve.";

export const CLIENTS: Client[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    kind: "Terminal and IDE",
    cloudHosted: false,
    docsUrl: "https://code.claude.com/docs/en/mcp",
    blocks: (info) => [
      { kind: "text", text: "Add the server for yourself, in every project:" },
      {
        kind: "code",
        label: "Terminal",
        code: `claude mcp add --transport http --scope user ${info.serverName} ${info.mcpUrl}`,
      },
      {
        kind: "text",
        text: "To share it with a repository's team, commit this .mcp.json at the repository root instead. Each developer signs in as themselves:",
      },
      {
        kind: "code",
        label: ".mcp.json",
        code: json({ mcpServers: { [info.serverName]: { type: "http", url: info.mcpUrl } } }),
      },
      {
        kind: "steps",
        items: [`Run /mcp inside Claude Code, pick ${info.serverName}, and choose Authenticate.`, APPROVE],
      },
    ],
  },
  {
    id: "claude-app",
    name: "Claude app",
    kind: "Web, desktop and mobile",
    cloudHosted: true,
    docsUrl: "https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp",
    blocks: (info) => [
      { kind: "text", text: "On Pro and Max plans, add it yourself:" },
      {
        kind: "steps",
        items: [
          "Open Customize, then Connectors (claude.ai/customize/connectors).",
          "Click Add, then Add custom connector.",
          `Enter the server URL: ${info.mcpUrl}`,
          "Leave the OAuth client fields empty; Claude registers itself.",
          "Click Add, then Connect.",
          APPROVE,
        ],
      },
      {
        kind: "text",
        text: "On Team and Enterprise plans, an owner adds it once under Organization settings, Connectors: click Add, then Custom, then Web. Members then click Connect under Customize, Connectors.",
      },
      {
        kind: "text",
        text: "The connector works in Claude on the web, desktop and mobile. Turn it on in a conversation from the + menu, under Connectors.",
      },
    ],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    kind: "Web",
    cloudHosted: true,
    docsUrl: "https://developers.openai.com/api/docs/guides/developer-mode",
    blocks: (info) => [
      {
        kind: "steps",
        items: [
          "Open chatgpt.com/plugins on the web.",
          "Click +, then Add custom MCP server.",
          `Enter a name, and under Connection enter the server URL: ${info.mcpUrl}`,
          "Under authentication, choose OAuth.",
          "Review the warning, select I understand and want to continue, then Create as a plugin.",
          APPROVE,
        ],
      },
      { kind: "text", text: "In a ChatGPT workspace, admins may need to allow custom MCP servers first." },
    ],
  },
  {
    id: "codex",
    name: "Codex CLI",
    kind: "Terminal",
    cloudHosted: false,
    docsUrl: "https://developers.openai.com/codex/mcp",
    blocks: (info) => [
      { kind: "text", text: "Add the server, then sign in:" },
      {
        kind: "code",
        label: "Terminal",
        code: [`codex mcp add ${info.serverName} --url ${info.mcpUrl}`, `codex mcp login ${info.serverName}`].join("\n"),
      },
      { kind: "text", text: APPROVE },
    ],
  },
  {
    id: "vscode",
    name: "VS Code",
    kind: "GitHub Copilot agent mode",
    cloudHosted: false,
    docsUrl: "https://code.visualstudio.com/docs/copilot/customization/mcp-servers",
    blocks: (info) => [
      {
        kind: "text",
        text: "Add it to ~/.copilot/mcp-config.json, which VS Code and the Copilot CLI both read:",
      },
      {
        kind: "code",
        label: "mcp-config.json",
        code: json({ mcpServers: { [info.serverName]: { type: "http", url: info.mcpUrl, tools: ["*"] } } }),
      },
      { kind: "text", text: `When VS Code asks to sign in to ${info.serverName}, click Allow. ${APPROVE}` },
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "IDE",
    cloudHosted: false,
    docsUrl: "https://cursor.com/docs/context/mcp",
    blocks: (info) => [
      {
        kind: "text",
        text: "Add the server to ~/.cursor/mcp.json for every project, or to .cursor/mcp.json in a repository to share it with the team:",
      },
      { kind: "code", label: "mcp.json", code: json({ mcpServers: { [info.serverName]: { url: info.mcpUrl } } }) },
      { kind: "text", text: `In Cursor Settings, MCP, click Connect next to ${info.serverName}. ${APPROVE}` },
    ],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    kind: "Terminal",
    cloudHosted: false,
    docsUrl: "https://www.geminicli.com/docs/tools/mcp-server",
    blocks: (info) => [
      {
        kind: "code",
        label: "Terminal",
        code: `gemini mcp add --transport http --scope user ${info.serverName} ${info.mcpUrl}`,
      },
      { kind: "text", text: `Start Gemini CLI and run /mcp auth ${info.serverName}. ${APPROVE}` },
    ],
  },
];

/** Cloud-hosted clients connect from the vendor's cloud: they need a public https URL. */
export function isPublicHttps(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname;
  if (parsed.protocol !== "https:") return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host === "[::1]") return false;
  return !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
}
