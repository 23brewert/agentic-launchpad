import { describe, expect, it } from "vitest";
import { CLIENTS, isPublicHttps } from "./clients.js";

const info = { mcpUrl: "https://launchpad.example.com/mcp", serverName: "launchpad", oauth: true };

describe("connect instructions", () => {
  it("puts the server URL in every client's instructions", () => {
    for (const client of CLIENTS) {
      const text = JSON.stringify(client.blocks(info));
      expect(text, client.name).toContain(info.mcpUrl);
    }
  });

  it("writes valid JSON for every JSON snippet", () => {
    for (const client of CLIENTS) {
      for (const block of client.blocks(info)) {
        if (block.kind === "code" && block.label.endsWith(".json")) expect(() => JSON.parse(block.code)).not.toThrow();
      }
    }
  });

  it("tells every client how to sign in with OAuth", () => {
    for (const client of CLIENTS) expect(JSON.stringify(client.blocks(info)), client.name).toContain("Approve");
  });

  it("never asks for a token or header in a snippet", () => {
    for (const client of CLIENTS) expect(JSON.stringify(client.blocks(info))).not.toMatch(/lp_|Authorization|Bearer/);
  });

  it("never uses em dashes in copy", () => {
    for (const client of CLIENTS) expect(JSON.stringify(client.blocks(info))).not.toContain("\u2014");
  });

  it("only treats public https URLs as reachable from cloud clients", () => {
    expect(isPublicHttps("https://launchpad.example.com/mcp")).toBe(true);
    expect(isPublicHttps("http://launchpad.example.com/mcp")).toBe(false);
    expect(isPublicHttps("https://localhost:5173/mcp")).toBe(false);
    expect(isPublicHttps("https://launchpad.example.local/mcp")).toBe(false);
    expect(isPublicHttps("https://192.168.1.20/mcp")).toBe(false);
    expect(isPublicHttps("https://172.20.0.5/mcp")).toBe(false);
    expect(isPublicHttps("not a url")).toBe(false);
  });
});
