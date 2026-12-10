import { createHmac } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { NotificationChannelRow } from "@launchpad/db";
import nodemailer from "nodemailer";
import { z } from "zod";

/**
 * Alert delivery. Channel secrets (webhook URLs, tokens, SMTP passwords) are
 * never stored in the database: a channel names a key of the channel-secrets
 * Secret mounted into the API, and the file is read at send time.
 */

export const CHANNEL_KINDS = ["webhook", "slack", "teams", "email", "alertmanager"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export const SECRET_KEY = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "a key of the channel-secrets Secret, such as slack-platform");

const HttpsUrl = z.url({ protocol: /^https$/ });
const AnyUrl = z.url({ protocol: /^https?$/ });

/** Non-secret settings per kind. */
export const ChannelConfig = {
  webhook: z
    .object({
      /** launchpad: the signed JSON alert; text: {"text": "..."}, the legacy notify webhook format. */
      format: z.enum(["launchpad", "text"]).default("launchpad"),
      /** Key of the HMAC signing secret; the URL itself is the channel's secretKey. */
      signingSecretKey: SECRET_KEY.optional(),
    })
    .strict(),
  slack: z.object({}).strict(),
  teams: z.object({}).strict(),
  email: z
    .object({
      to: z.array(z.email()).min(1).max(20),
      from: z.email(),
      host: z.string().min(1).max(253),
      port: z.number().int().min(1).max(65535).default(587),
      /** true for implicit TLS (port 465); otherwise STARTTLS is required. */
      secure: z.boolean().default(false),
      username: z.string().max(256).optional(),
      /** Send warnings as a digest; critical alerts always go out at once. */
      digest: z.boolean().default(true),
    })
    .strict(),
  alertmanager: z
    .object({
      url: AnyUrl,
    })
    .strict(),
} satisfies Record<ChannelKind, z.ZodType>;

/** What a channel sends about one alert. Never carries secrets or tokens. */
export interface AlertMessage {
  id: string;
  fingerprint: string;
  state: "firing" | "resolved" | "acknowledged";
  severity: "info" | "warning" | "critical";
  category: string;
  metric: string;
  cluster: string | null;
  project: string | null;
  team: string | null;
  subject: string;
  value: number;
  threshold: number | null;
  since: string;
  message: string;
  action: string | null;
  link: string;
}

export interface SecretReader {
  (key: string): Promise<string>;
}

/**
 * Tells whether the channel-secrets Secret holds a key. Errors never repeat
 * the key: a person may have typed the secret value itself into that field.
 */
export interface SecretKeyCheck {
  (key: string): Promise<boolean>;
}

const MISSING_KEY =
  "the channel's secret key is not in the channel secrets mounted into the API (chart value secrets.channels.name, at LAUNCHPAD_CHANNEL_SECRETS_DIR). " +
  "The field takes the name of a key in that Kubernetes Secret, such as smtp-password, not the secret value itself.";

/** Reads channel secrets from a mounted directory, one file per key. */
export function fileSecretReader(dir: string): SecretReader {
  return async (key: string) => {
    SECRET_KEY.parse(key);
    try {
      return (await readFile(join(dir, key), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(MISSING_KEY);
      throw new Error("the channel's secret could not be read from the mounted channel secrets");
    }
  };
}

/** Whether a key exists in the mounted channel-secrets directory. */
export function fileSecretKeyCheck(dir: string): SecretKeyCheck {
  return async (key: string) => {
    if (!SECRET_KEY.safeParse(key).success) return false;
    try {
      await access(join(dir, key));
      return true;
    } catch {
      return false;
    }
  };
}

export type Sender = (channel: Pick<NotificationChannelRow, "kind" | "config" | "secretKey" | "name">, alerts: AlertMessage[]) => Promise<void>;

const title = (a: AlertMessage) => `[${a.state === "resolved" ? "RESOLVED" : a.severity.toUpperCase()}] ${a.message}`;

function plain(a: AlertMessage): string {
  const lines = [
    title(a),
    `Cluster: ${a.cluster ?? "n/a"}${a.project ? `  Project: ${a.project}` : ""}`,
    `Value: ${a.value}${a.threshold !== null ? ` (threshold ${a.threshold})` : ""}, since ${a.since}`,
  ];
  if (a.action && a.state !== "resolved") lines.push(`Suggested action: ${a.action}`);
  lines.push(a.link);
  return lines.join("\n");
}

function digestText(alerts: AlertMessage[]): string {
  if (alerts.length === 1) return plain(alerts[0]!);
  return [`${alerts.length} alerts`, ...alerts.map((a) => `- ${title(a)} (${a.cluster ?? "n/a"}) ${a.link}`)].join("\n");
}

async function post(url: string, body: string, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<void> {
  let last: Error | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return;
      last = new Error(`answered ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (error) {
      last = error as Error;
    }
    await new Promise((r) => setTimeout(r, 250 * 4 ** attempt));
  }
  throw last ?? new Error("delivery failed");
}

/** Signs `timestamp.body` with HMAC-SHA256, as receivers verify it. */
export function signature(secret: string, timestamp: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

function slackBlocks(alerts: AlertMessage[]) {
  return {
    text: digestText(alerts),
    blocks: alerts.slice(0, 20).flatMap((a) => [
      { type: "section", text: { type: "mrkdwn", text: `*${title(a)}*\n${a.cluster ? `Cluster \`${a.cluster}\`` : ""}${a.project ? ` · Project \`${a.project}\`` : ""}\nValue ${a.value}${a.threshold !== null ? ` (threshold ${a.threshold})` : ""}${a.action && a.state !== "resolved" ? `\n_${a.action}_` : ""}` } },
      {
        type: "actions",
        elements: [
          { type: "button", text: { type: "plain_text", text: "Open" }, url: a.link },
          ...(a.state === "firing"
            ? [
                { type: "button", text: { type: "plain_text", text: "Acknowledge" }, url: `${a.link}?action=ack` },
                { type: "button", text: { type: "plain_text", text: "Silence" }, url: `${a.link}?action=silence` },
              ]
            : []),
        ],
      },
    ]),
  };
}

function teamsCard(alerts: AlertMessage[]) {
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.5",
          body: alerts.slice(0, 20).flatMap((a) => [
            { type: "TextBlock", text: title(a), weight: "Bolder", wrap: true, color: a.severity === "critical" && a.state !== "resolved" ? "Attention" : "Default" },
            { type: "FactSet", facts: [
              { title: "Cluster", value: a.cluster ?? "n/a" },
              ...(a.project ? [{ title: "Project", value: a.project }] : []),
              { title: "Value", value: `${a.value}${a.threshold !== null ? ` (threshold ${a.threshold})` : ""}` },
              ...(a.action && a.state !== "resolved" ? [{ title: "Action", value: a.action }] : []),
            ] },
          ]),
          actions: alerts.length === 1
            ? [
                { type: "Action.OpenUrl", title: "Open", url: alerts[0]!.link },
                ...(alerts[0]!.state === "firing"
                  ? [
                      { type: "Action.OpenUrl", title: "Acknowledge", url: `${alerts[0]!.link}?action=ack` },
                      { type: "Action.OpenUrl", title: "Silence", url: `${alerts[0]!.link}?action=silence` },
                    ]
                  : []),
              ]
            : [],
        },
      },
    ],
  };
}

function alertmanagerPayload(alerts: AlertMessage[]) {
  return alerts.map((a) => ({
    labels: {
      alertname: a.metric,
      launchpad_fingerprint: a.fingerprint,
      severity: a.severity,
      category: a.category,
      subject: a.subject,
      ...(a.cluster ? { cluster: a.cluster } : {}),
      ...(a.project ? { project: a.project } : {}),
      ...(a.team ? { team: a.team } : {}),
    },
    annotations: { summary: a.message, ...(a.action ? { action: a.action } : {}), value: String(a.value) },
    startsAt: a.since,
    ...(a.state === "resolved" ? { endsAt: new Date().toISOString() } : {}),
    generatorURL: a.link,
  }));
}

export function createSender(readSecret: SecretReader, fetchImpl: typeof fetch = fetch, mailer = nodemailer.createTransport): Sender {
  return async (channel, alerts) => {
    if (!alerts.length) return;
    const kind = channel.kind as ChannelKind;
    switch (kind) {
      case "webhook": {
        const config = ChannelConfig.webhook.parse(channel.config);
        if (!channel.secretKey) throw new Error("webhook channel has no URL secret");
        const url = HttpsUrl.parse(await readSecret(channel.secretKey));
        const body =
          config.format === "text" ? JSON.stringify({ text: digestText(alerts) }) : JSON.stringify({ version: 1, alerts });
        const headers: Record<string, string> = {};
        if (config.signingSecretKey) {
          const ts = String(Math.floor(Date.now() / 1000));
          headers["x-launchpad-timestamp"] = ts;
          headers["x-launchpad-signature"] = signature(await readSecret(config.signingSecretKey), ts, body);
        }
        return post(url, body, headers, fetchImpl);
      }
      case "slack": {
        if (!channel.secretKey) throw new Error("slack channel has no webhook secret");
        return post(HttpsUrl.parse(await readSecret(channel.secretKey)), JSON.stringify(slackBlocks(alerts)), {}, fetchImpl);
      }
      case "teams": {
        if (!channel.secretKey) throw new Error("teams channel has no workflow URL secret");
        return post(HttpsUrl.parse(await readSecret(channel.secretKey)), JSON.stringify(teamsCard(alerts)), {}, fetchImpl);
      }
      case "alertmanager": {
        const config = ChannelConfig.alertmanager.parse(channel.config);
        const headers: Record<string, string> = {};
        if (channel.secretKey) headers.authorization = `Bearer ${await readSecret(channel.secretKey)}`;
        return post(`${config.url.replace(/\/$/, "")}/api/v2/alerts`, JSON.stringify(alertmanagerPayload(alerts)), headers, fetchImpl);
      }
      case "email": {
        const config = ChannelConfig.email.parse(channel.config);
        const transport = mailer({
          host: config.host,
          port: config.port,
          secure: config.secure,
          requireTLS: !config.secure,
          ...(config.username && channel.secretKey ? { auth: { user: config.username, pass: await readSecret(channel.secretKey) } } : {}),
        });
        const first = alerts[0]!;
        await transport.sendMail({
          from: config.from,
          to: config.to,
          subject: alerts.length === 1 ? title(first) : `${alerts.length} Launchpad alerts`,
          text: digestText(alerts),
        });
        return;
      }
    }
  };
}
