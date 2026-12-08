import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHttpHandler } from "./http.js";
import { loadSkills } from "./skills.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const skillsDir = env.SKILLS_DIR ?? path.resolve(here, "../../../skills");
const port = Number(env.MCP_PORT ?? 8081);
const apiUrl = env.LAUNCHPAD_API_URL ?? "http://localhost:8080";
// Agents reach the MCP server through the portal URL, which also hosts the OAuth server.
const appUrl = env.LAUNCHPAD_APP_URL ?? "http://localhost:5173";
const resourceUrl = env.LAUNCHPAD_MCP_URL ?? new URL("/mcp", appUrl).href;

const skills = await loadSkills(skillsDir);

createServer(createHttpHandler({ skills, apiUrl, resourceUrl, issuer: appUrl })).listen(port, () => {
  console.log(`MCP server listening on :${port}/mcp with ${skills.length} skills, API at ${apiUrl}, resource ${resourceUrl}`);
});
