import { execFile } from "node:child_process";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  timeoutMs: number;
  env?: Record<string, string>;
}

/**
 * Runs one external tool. Implementations must never go through a shell:
 * `args` is passed to the program as is, so image references and paths can
 * not inject commands.
 */
export interface CommandRunner {
  run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult>;
}

/** Large enough for an SBOM or scan report of a big image. */
const MAX_BUFFER = 256 * 1024 * 1024;

export const execFileRunner: CommandRunner = {
  run(command, args, options) {
    return new Promise((resolve) => {
      execFile(
        command,
        [...args],
        {
          timeout: options.timeoutMs,
          maxBuffer: MAX_BUFFER,
          shell: false,
          windowsHide: true,
          env: { ...process.env, ...options.env },
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ exitCode: 0, stdout, stderr });
          const e = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
          let detail = stderr;
          if (e.killed) detail = `${command} timed out after ${options.timeoutMs} ms\n${stderr}`;
          else if (e.code === "ENOENT") detail = `${command} is not installed or not on PATH`;
          else if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") detail = `${command} output exceeded ${MAX_BUFFER} bytes`;
          resolve({ exitCode: typeof e.code === "number" ? e.code : 1, stdout: stdout ?? "", stderr: detail });
        },
      );
    });
  },
};

/** The last meaningful line of a tool's stderr, for an evidence error field. */
export function errorSummary(command: string, result: CommandResult): string {
  const lines = result.stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines.find((l) => /^error[:\s]/i.test(l)) ?? lines.at(-1);
  return (last ?? `${command} exited with code ${result.exitCode}`).slice(0, 500);
}
