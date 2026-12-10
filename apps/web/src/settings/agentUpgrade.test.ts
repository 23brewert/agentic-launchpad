import { describe, expect, it } from "vitest";
import { upgradeNote } from "./AgentPanel.js";

describe("agent upgrade notes", () => {
  it("says what a finished upgrade still waits for", () => {
    expect(upgradeNote({ state: "done", running: false, version: "0.2.0", error: null })).toContain("starting the new pod");
    expect(upgradeNote({ state: "done", running: true, version: "0.2.0", error: null })).toBe("The agent reports 0.2.0.");
    expect(upgradeNote({ state: "failed", running: false, version: "0.2.0", error: "signature did not verify" })).toBe("signature did not verify");
    expect(upgradeNote({ state: "verifying", running: false, version: "0.2.0", error: null })).toContain("signed");
  });
});
