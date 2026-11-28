import { spawn } from "node:child_process";
import { ProviderError } from "../types.js";

/** Quote a string for POSIX sh: 'it'"'"'s' style. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

/** Wrap a command with cwd + env so it runs the same way on any provider shell. */
export function wrapCommand(command: string, cwd?: string, env?: Record<string, string>): string {
  const vars = Object.entries(env ?? {}).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ProviderError(`invalid env var name: ${k}`, "boxwell", false);
    return `${k}=${shq(v)}`;
  });
  const run = `${vars.length ? `env ${vars.join(" ")} ` : ""}sh -c ${shq(command)}`;
  return cwd ? `cd ${shq(cwd)} && ${run}` : run;
}

export function dirname(path: string): string {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

export function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? new TextEncoder().encode(content) : content;
}

export function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? "";
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Network-level failures (fetch/axios/socket) are always worth trying elsewhere. */
export function isNetworkError(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? "";
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR/.test(code) || /fetch failed|network|socket hang up/i.test(errorMessage(e));
}

/** Load an optional peer-dependency SDK with a helpful error. */
export async function loadSdk<T>(pkg: string, provider: string): Promise<T> {
  try {
    return (await import(pkg)) as T;
  } catch (e) {
    throw new ProviderError(`${provider}: SDK "${pkg}" is not installed. Run: npm install ${pkg}`, provider, true, e);
  }
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
  timedOut: boolean;
}

export interface RunOptions {
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/**
 * Run a CLI (docker, podman, kubectl, ...) and collect its output. Never rejects for a non-zero exit;
 * rejects with a retryable ProviderError only if the binary cannot be started at all.
 */
export function runCli(cli: string, args: string[], provider: string, opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs)
      : undefined;

    child.stdout.on("data", (b: Buffer) => { out.push(b); opts.onStdout?.(b.toString()); });
    child.stderr.on("data", (b: Buffer) => { err += b.toString(); opts.onStderr?.(b.toString()); });
    child.stdin.on("error", () => { /* child exited before reading stdin; reported via exit code */ });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new ProviderError(`cannot run ${cli}: ${e.message}`, provider, true, e));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out), stderr: err, code: code ?? -1, timedOut });
    });

    if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
    else child.stdin.end();
  });
}
