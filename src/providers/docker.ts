import { spawn } from "node:child_process";
import {
  ProviderError,
  type Capabilities,
  type CreateOptions,
  type ExecOptions,
  type ExecResult,
  type PortUrl,
  type SandboxInfo,
  type SandboxProvider,
} from "../types.js";

export interface DockerProviderOptions {
  /** Path to the docker CLI. Default: "docker". */
  dockerPath?: string;
  /** Image used when CreateOptions.image is omitted. Default: "alpine:3". */
  defaultImage?: string;
  /** Max processes per sandbox (fork-bomb guard). Default: 256. */
  pidsLimit?: number;
}

interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
  timedOut: boolean;
}

interface RunOptions {
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

const LABEL = "boxwell.sandbox=1";

/**
 * Local Docker adapter. Intended for development, tests and self-hosting.
 * NOTE: containers share the host kernel; this is not a hardened sandbox for
 * hostile code. Use a microVM provider (E2B, Daytona, ...) or gVisor for that.
 */
export class DockerProvider implements SandboxProvider {
  readonly name = "docker";
  readonly capabilities: Capabilities = { persist: false, gpu: false, internet: true, ports: true };

  private readonly docker: string;
  private readonly defaultImage: string;
  private readonly pidsLimit: number;

  constructor(opts: DockerProviderOptions = {}) {
    this.docker = opts.dockerPath ?? "docker";
    this.defaultImage = opts.defaultImage ?? "alpine:3";
    this.pidsLimit = opts.pidsLimit ?? 256;
  }

  async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    if (opts.ports?.length && !opts.internet) {
      // Docker cannot publish ports from a container on network "none".
      throw new ProviderError("docker: exposing ports requires internet: true (network 'none' blocks port publishing)", this.name, false);
    }
    const args = [
      "run", "-d", "--rm",
      "--init", // reaps orphaned background processes (otherwise they linger as zombies)
      "--label", LABEL,
      "--pids-limit", String(this.pidsLimit),
      "--security-opt", "no-new-privileges",
      "--cap-drop", "ALL",
      "--network", opts.internet ? "bridge" : "none",
    ];
    if (opts.resources?.cpu) args.push("--cpus", String(opts.resources.cpu));
    if (opts.resources?.memoryMb) args.push("--memory", `${opts.resources.memoryMb}m`);
    for (const [k, v] of Object.entries(opts.env ?? {})) args.push("-e", `${k}=${v}`);
    for (const [k, v] of Object.entries(opts.metadata ?? {})) args.push("--label", `boxwell.meta.${k}=${v}`);
    // Publish on localhost only, to a random free host port.
    for (const port of opts.ports ?? []) args.push("-p", `127.0.0.1::${port}`);

    // The container's main process controls its lifetime: with --rm it is
    // removed automatically when the timeout elapses, even if we crash.
    const keepAlive = opts.timeoutSec ? ["sleep", String(opts.timeoutSec)] : ["tail", "-f", "/dev/null"];
    args.push(opts.image ?? this.defaultImage, ...keepAlive);

    const res = await this.run(args);
    if (res.code !== 0) throw this.toError("create failed", res.stderr);
    const id = res.stdout.toString().trim().split("\n").pop()!;
    return { id, provider: this.name, createdAt: new Date(), metadata: opts.metadata };
  }

  async exec(id: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const args = ["exec"];
    if (opts.cwd) args.push("-w", opts.cwd);
    for (const [k, v] of Object.entries(opts.env ?? {})) args.push("-e", `${k}=${v}`);
    args.push(id, "sh", "-c", command);

    const start = Date.now();
    const res = await this.run(args, {
      timeoutMs: opts.timeoutSec ? opts.timeoutSec * 1000 : undefined,
      onStdout: opts.onStdout,
      onStderr: opts.onStderr,
    });
    this.throwIfDaemonError(res);
    return {
      stdout: res.stdout.toString(),
      stderr: res.stderr,
      exitCode: res.timedOut ? 124 : res.code,
      durationMs: Date.now() - start,
    };
  }

  async writeFile(id: string, path: string, content: string | Uint8Array): Promise<void> {
    // Path is passed as a positional arg ($1), never interpolated into the script.
    const res = await this.run(
      ["exec", "-i", id, "sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path],
      { stdin: content },
    );
    this.throwIfDaemonError(res);
    if (res.code !== 0) throw new ProviderError(`writeFile ${path}: ${res.stderr.trim()}`, this.name, false);
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const res = await this.run(["exec", id, "cat", "--", path]);
    this.throwIfDaemonError(res);
    if (res.code !== 0) throw new ProviderError(`readFile ${path}: ${res.stderr.trim()}`, this.name, false);
    return new Uint8Array(res.stdout);
  }

  async destroy(id: string): Promise<void> {
    const res = await this.run(["rm", "-f", id]);
    // Already gone (e.g. timeout elapsed) counts as success: destroy is idempotent.
    if (res.code !== 0 && !/No such container/i.test(res.stderr)) {
      throw this.toError("destroy failed", res.stderr);
    }
  }

  async list(): Promise<SandboxInfo[]> {
    const ids = await this.run(["ps", "-q", "--no-trunc", "--filter", `label=${LABEL}`]);
    if (ids.code !== 0) throw this.toError("list failed", ids.stderr);
    const list = ids.stdout.toString().split("\n").filter(Boolean);
    if (!list.length) return [];
    const res = await this.run(["inspect", ...list]);
    if (res.code !== 0) throw this.toError("list failed", res.stderr);
    const items = JSON.parse(res.stdout.toString()) as { Id: string; Created: string; Config: { Labels: Record<string, string> | null } }[];
    return items.map((c) => {
      const metadata: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.Config.Labels ?? {})) {
        if (k.startsWith("boxwell.meta.")) metadata[k.slice("boxwell.meta.".length)] = v;
      }
      return { id: c.Id, provider: this.name, createdAt: new Date(c.Created), metadata };
    });
  }

  async getPortUrl(id: string, port: number): Promise<PortUrl> {
    const res = await this.run(["port", id, `${port}/tcp`]);
    this.throwIfDaemonError(res);
    const hostPort = res.stdout.toString().split("\n").find((l) => l.startsWith("127.0.0.1:"));
    if (res.code !== 0 || !hostPort) {
      throw new ProviderError(`docker: port ${port} was not exposed; pass ports: [${port}] (and internet: true) to create()`, this.name, false);
    }
    return { port, url: `http://${hostPort.trim()}` };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.run(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 5000 });
      return res.code === 0;
    } catch {
      return false;
    }
  }

  // --- internals -----------------------------------------------------------

  private throwIfDaemonError(res: RunResult): void {
    if (res.code !== 0 && /^Error response from daemon|Cannot connect to the Docker daemon/m.test(res.stderr)) {
      throw this.toError("docker error", res.stderr);
    }
  }

  private toError(context: string, stderr: string): ProviderError {
    const msg = stderr.trim();
    // Daemon down / overloaded => another provider may succeed.
    const retryable = /Cannot connect to the Docker daemon|connection refused|timeout|i\/o timeout/i.test(msg);
    return new ProviderError(`${context}: ${msg}`, this.name, retryable);
  }

  private run(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.docker, args, { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      let err = "";
      let timedOut = false;
      const timer = opts.timeoutMs
        ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs)
        : undefined;

      child.stdout.on("data", (b: Buffer) => { out.push(b); opts.onStdout?.(b.toString()); });
      child.stderr.on("data", (b: Buffer) => { err += b.toString(); opts.onStderr?.(b.toString()); });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(new ProviderError(`cannot run docker: ${e.message}`, this.name, true, e));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ stdout: Buffer.concat(out), stderr: err, code: code ?? -1, timedOut });
      });

      if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
      else child.stdin.end();
    });
  }
}
