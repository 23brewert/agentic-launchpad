#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { VerifierConfig } from "./config.js";
import { collectEvidence } from "./evidence.js";

/**
 * launchpad-verify <image@sha256:...> --config verifier.json
 * Prints {evidence, warnings} as JSON on stdout. Exit code 0 means evidence
 * was collected, not that the image passed: the gate engine decides that.
 */
async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { config: { type: "string", short: "c" } },
  });
  const ref = positionals[0];
  if (!ref || !values.config) {
    process.stderr.write("usage: launchpad-verify <image@sha256:...> --config verifier.json\n");
    return 2;
  }
  const config = VerifierConfig.parse(JSON.parse(await readFile(values.config, "utf8")));
  const result = await collectEvidence(ref, config);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`launchpad-verify: ${(error as Error).message}\n`);
    process.exit(1);
  },
);
