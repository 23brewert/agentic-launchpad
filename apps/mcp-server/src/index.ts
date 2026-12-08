import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./server.js";
import { loadSkills } from "./skills.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillsDir = process.env.SKILLS_DIR ?? path.resolve(here, "../../../skills");
const port = Number(process.env.PORT ?? 8081);

const skills = await loadSkills(skillsDir);

// Stateless Streamable HTTP: each request gets a fresh server and transport.
// OAuth (PingOne in production, authentik locally) is added in front of /mcp next.
const http = createServer(async (req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
    return;
  }
  if (req.url !== "/mcp") {
    res.writeHead(404).end();
    return;
  }
  const server = createMcpServer(skills);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
});

http.listen(port, () => {
  console.log(`MCP server listening on :${port}/mcp with ${skills.length} skills`);
});
