import { describe, expect, it } from "vitest";
import { errorSummary, execFileRunner } from "./runner.js";

describe("execFileRunner", () => {
  it("passes arguments without a shell", async () => {
    const result = await execFileRunner.run(process.execPath, ["-e", "process.stdout.write(process.argv[1])", "$(id); echo hi"], { timeoutMs: 10_000 });
    expect(result).toMatchObject({ exitCode: 0, stdout: "$(id); echo hi" });
  });
  it("reports missing tools and timeouts without throwing", async () => {
    const missing = await execFileRunner.run("launchpad-no-such-tool", [], { timeoutMs: 1000 });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("not installed");
    const slow = await execFileRunner.run(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
    expect(slow.stderr).toContain("timed out");
  });
  it("returns the exit code and stderr", async () => {
    const result = await execFileRunner.run(process.execPath, ["-e", "console.error('Error: boom'); process.exit(3)"], { timeoutMs: 10_000 });
    expect(result.exitCode).toBe(3);
    expect(errorSummary("node", result)).toBe("Error: boom");
  });
});
