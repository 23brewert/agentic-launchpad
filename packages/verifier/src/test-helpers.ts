import { readFileSync } from "node:fs";
import type { CommandResult, CommandRunner, RunOptions } from "./runner.js";

export const DIGEST = `sha256:${"a".repeat(64)}`;
export const BASE_DIGEST = `sha256:${"b".repeat(64)}`;

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

/** Wraps in-toto statements the way `cosign verify-attestation --output json` prints them. */
export function dsse(...statements: unknown[]): string {
  return statements
    .map((s) =>
      JSON.stringify({
        payloadType: "application/vnd.in-toto+json",
        payload: Buffer.from(JSON.stringify(s)).toString("base64"),
        signatures: [{ keyid: "", sig: "MEUCIQ..." }],
      }),
    )
    .join("\n");
}

export function statement(predicateType: string, predicate: unknown, digest = DIGEST): unknown {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: "ghcr.io/acme/payments", digest: { sha256: digest.replace("sha256:", "") } }],
    predicateType,
    predicate,
  };
}

export interface Call {
  command: string;
  args: readonly string[];
  options: RunOptions;
}

type Handler = (args: readonly string[]) => CommandResult | undefined;

/** A runner that answers from handlers and records every call. */
export function fakeRunner(handlers: Record<string, Handler>): CommandRunner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async run(command, args, options) {
      calls.push({ command, args, options });
      return (
        handlers[command]?.(args) ?? { exitCode: 1, stdout: "", stderr: `Error: ${command} ${args[0]}: not configured` }
      );
    },
  };
}

export const ok = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
export const fail = (stderr: string): CommandResult => ({ exitCode: 1, stdout: "", stderr });
