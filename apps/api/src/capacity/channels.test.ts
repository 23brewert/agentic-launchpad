import { describe, expect, it } from "vitest";
import { type AlertMessage, createSender, signature } from "./channels.js";

const alert: AlertMessage = {
  id: "a1",
  fingerprint: "capacity.cpu_requested_pct|rke2-dev|cluster",
  state: "firing",
  severity: "critical",
  category: "capacity",
  metric: "capacity.cpu_requested_pct",
  cluster: "rke2-dev",
  project: null,
  team: null,
  subject: "cluster",
  value: 95,
  threshold: 90,
  since: "2026-12-08T10:00:00.000Z",
  message: "CPU requests on rke2-dev are at 95%",
  action: "Add nodes or move environments",
  link: "https://launchpad.example.com/alerts/a1",
};

function recorder() {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const secrets: Record<string, string> = {
  "slack-ops": "https://hooks.slack.example.com/services/T/B/X",
  hook: "https://receiver.example.com/launchpad",
  "hook-signing": "s3cret",
  insecure: "http://receiver.example.com/launchpad",
};
const readSecret = async (key: string) => {
  const v = secrets[key];
  if (!v) throw new Error(`no secret ${key}`);
  return v;
};

describe("notification channels", () => {
  it("posts Slack Block Kit with open, acknowledge and silence buttons", async () => {
    const { calls, fetchImpl } = recorder();
    await createSender(readSecret, fetchImpl)({ kind: "slack", name: "ops", config: {}, secretKey: "slack-ops" }, [alert]);
    expect(calls[0]!.url).toBe(secrets["slack-ops"]);
    const body = JSON.parse(String(calls[0]!.init.body));
    const urls = body.blocks[1].elements.map((e: { url: string }) => e.url);
    expect(urls).toEqual([alert.link, `${alert.link}?action=ack`, `${alert.link}?action=silence`]);
  });

  it("signs generic webhooks so receivers can verify them", async () => {
    const { calls, fetchImpl } = recorder();
    await createSender(readSecret, fetchImpl)(
      { kind: "webhook", name: "hook", config: { format: "launchpad", signingSecretKey: "hook-signing" }, secretKey: "hook" },
      [alert],
    );
    const headers = calls[0]!.init.headers as Record<string, string>;
    const ts = headers["x-launchpad-timestamp"]!;
    expect(headers["x-launchpad-signature"]).toBe(signature("s3cret", ts, String(calls[0]!.init.body)));
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ version: 1, alerts: [{ id: "a1" }] });
  });

  it("refuses plain http webhook URLs", async () => {
    const { fetchImpl } = recorder();
    await expect(
      createSender(readSecret, fetchImpl)({ kind: "webhook", name: "bad", config: {}, secretKey: "insecure" }, [alert]),
    ).rejects.toThrow();
  });

  it("forwards to Alertmanager with stable labels", async () => {
    const { calls, fetchImpl } = recorder();
    await createSender(readSecret, fetchImpl)(
      { kind: "alertmanager", name: "am", config: { url: "https://alertmanager.example.internal" }, secretKey: null },
      [alert],
    );
    expect(calls[0]!.url).toBe("https://alertmanager.example.internal/api/v2/alerts");
    const [sent] = JSON.parse(String(calls[0]!.init.body));
    expect(sent.labels).toMatchObject({ alertname: "capacity.cpu_requested_pct", severity: "critical", cluster: "rke2-dev" });
  });
});

describe("channel secrets on disk", () => {
  it("explains a missing key without repeating it, and checks keys before a channel is saved", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileSecretKeyCheck, fileSecretReader } = await import("./channels.js");
    const dir = await mkdtemp(join(tmpdir(), "channels-"));
    await writeFile(join(dir, "smtp-password"), "s3cret\n");
    expect(await fileSecretReader(dir)("smtp-password")).toBe("s3cret");
    const typedValue = "609ab2922596e3fd5e1913b57f95691b-52834eda";
    const error = await fileSecretReader(dir)(typedValue).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/not the secret value itself/);
    expect((error as Error).message).not.toContain(typedValue);
    expect(await fileSecretKeyCheck(dir)("smtp-password")).toBe(true);
    expect(await fileSecretKeyCheck(dir)(typedValue)).toBe(false);
    expect(await fileSecretKeyCheck(join(dir, "absent"))("smtp-password")).toBe(false);
  });
});
