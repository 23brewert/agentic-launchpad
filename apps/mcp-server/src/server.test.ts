import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "./server.js";
import { parseSkill } from "./skills.js";

const skill = parseSkill(
  "---\nname: write-healthchecks\ndescription: Add liveness and readiness probes\n---\n# Health checks\nExpose /healthz.\n",
);

async function connect() {
  const server = createMcpServer([skill]);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe("MCP server", () => {
  it("lists skills", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "list_skills", arguments: {} });
    const [first] = result.content as Array<{ text: string }>;
    expect(JSON.parse(first!.text)).toEqual([
      { name: "write-healthchecks", description: "Add liveness and readiness probes" },
    ]);
  });

  it("returns a skill body and errors on unknown names", async () => {
    const client = await connect();
    const found = await client.callTool({ name: "get_skill", arguments: { name: "write-healthchecks" } });
    expect((found.content as Array<{ text: string }>)[0]!.text).toContain("Expose /healthz.");

    const missing = await client.callTool({ name: "get_skill", arguments: { name: "nope" } });
    expect(missing.isError).toBe(true);
  });

  it("serves skills as resources", async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(["launchpad://config/reference", "launchpad://config/schema.json", "skill://write-healthchecks"]);
    const read = await client.readResource({ uri: "skill://write-healthchecks" });
    expect((read.contents[0] as { text: string }).text).toContain("# Health checks");
  });
});
