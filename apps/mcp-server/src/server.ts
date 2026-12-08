import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Skill } from "./skills.js";

/**
 * Builds the Launchpad MCP server. This first cut exposes the org skill
 * library; build, deploy and promotion tools arrive as the REST API grows.
 */
export function createMcpServer(skills: Skill[]): McpServer {
  const server = new McpServer({ name: "agentic-launchpad", version: "0.0.0" });
  const byName = new Map(skills.map((skill) => [skill.name, skill]));

  server.registerTool(
    "list_skills",
    {
      title: "List skills",
      description: "Lists the org-approved skills an agent can load, with a one-line description of each.",
      annotations: { readOnlyHint: true },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(skills.map(({ name, description }) => ({ name, description }))),
        },
      ],
    }),
  );

  server.registerTool(
    "get_skill",
    {
      title: "Get skill",
      description: "Returns the full instructions of one skill by name.",
      inputSchema: { name: z.string().describe("Skill name from list_skills") },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const skill = byName.get(name);
      if (!skill) {
        return { isError: true, content: [{ type: "text", text: `No skill named ${name}` }] };
      }
      return { content: [{ type: "text", text: skill.body }] };
    },
  );

  server.registerResource(
    "skill",
    new ResourceTemplate("skill://{name}", {
      list: async () => ({
        resources: skills.map((skill) => ({
          uri: `skill://${skill.name}`,
          name: skill.name,
          description: skill.description,
          mimeType: "text/markdown",
        })),
      }),
    }),
    { title: "Org skill", mimeType: "text/markdown" },
    async (uri, { name }) => {
      const skill = byName.get(String(name));
      if (!skill) throw new Error(`No skill named ${String(name)}`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: skill.body }] };
    },
  );

  return server;
}
