import { randomBytes } from "node:crypto";
import {
  DEFAULT_EGRESS_PROXY_IMAGE, EGRESS_PROXY_PORT, EGRESS_PROXY_SCRIPT,
  normalizeEgressAllow, parseEgressLog, proxyConfigEnv, proxyEnv,
} from "../egress.js";
import {
  ProviderError,
  type Capabilities,
  type EgressLogEntry,
  type CreateOptions,
  type ExecOptions,
  type ExecResult,
  type Isolation,
  type PresetMap,
  type PortUrl,
  type SandboxInfo,
  type SandboxProvider,
} from "../types.js";
import { runCli, type RunOptions, type RunResult } from "./util.js";

export type { RunResult } from "./util.js";

export interface DockerProviderOptions {
  /** Provider name used for routing. Default: "docker" ("gvisor" when runtime is "runsc"). */
  name?: string;
  /** Path to the container CLI. Default: "docker". */
  dockerPath?: string;
  /**
   * OCI runtime passed as `--runtime`, e.g. "runsc" (gVisor) or "kata-runtime".
   * Default: the engine's default (runc).
   */
  runtime?: string;
  /** Isolation level reported to the router. Default: derived from `runtime`. */
  isolation?: Isolation;
  /** Image used when CreateOptions.image is omitted. Default: "alpine:3". */
  defaultImage?: string;
  /** Max processes per sandbox (fork-bomb guard). Default: 256. */
  pidsLimit?: number;
  /** Override or add preset → image mappings (merged over DOCKER_PRESETS). */
  presets?: PresetMap;
  /** Image for the egress proxy (see CreateOptions.egress). Default: "node:24-alpine". */
  egressProxyImage?: string;
}

/** Small official images that satisfy each preset's contract. */
export const DOCKER_PRESETS: Readonly<PresetMap> = {
  base: "alpine:3",
  python: "python:3.12-alpine",
  node: "node:24-alpine",
};

export interface InspectItem {
  Id: string;
  Created: string;
  Config: { Labels: Record<string, string> | null };
  HostConfig?: { Runtime?: string };
  /** Podman only. */
  OCIRuntime?: string;
}

const LABEL = "boxwell.sandbox=1";
/** On a sandbox: name of its egress proxy container and of its private network. */
const LABEL_PROXY = "boxwell.egress-proxy";
const LABEL_NET = "boxwell.network";
/** On Boxwell's private networks, so stale ones can be pruned. */
const NET_LABEL = "boxwell.net=1";
/**
 * Shared, normal (non-internal) network for egress proxies. A user-defined network rather than the
 * default bridge: the engine's DNS refuses external names to a container whose only user-defined
 * network is internal, which would break the proxy's own lookups.
 */
const EGRESS_NET = "boxwell-egress";

/** Runtimes we know the isolation level of. Anything else is reported as "container" unless overridden. */
export function isolationOf(runtime?: string): Isolation {
  if (!runtime) return "container";
  if (/^runsc|gvisor/i.test(runtime)) return "gvisor";
  if (/kata|firecracker|fc-/i.test(runtime)) return "microvm";
  return "container";
}

/**
 * Local Docker adapter, and the base for every docker-compatible CLI (Podman, Docker + gVisor).
 * Intended for development, tests and self-hosting.
 * NOTE: with the default runtime (runc) containers share the host kernel; that is not a
 * hardened sandbox for hostile code. Use the gVisor runtime or a microVM provider for that.
 */
export class DockerProvider implements SandboxProvider {
  readonly name: string;
  readonly capabilities: Capabilities;
  readonly presets: PresetMap;

  protected readonly cli: string;
  protected readonly runtime?: string;
  protected readonly defaultImage: string;
  protected readonly pidsLimit: number;
  protected readonly egressProxyImage: string;
  /** Human name of the engine, for error messages. */
  protected readonly engine: string = "docker";

  constructor(opts: DockerProviderOptions = {}) {
    this.cli = opts.dockerPath ?? "docker";
    this.runtime = opts.runtime;
    this.name = opts.name ?? (isolationOf(opts.runtime) === "gvisor" ? "gvisor" : "docker");
    this.defaultImage = opts.defaultImage ?? "alpine:3";
    this.pidsLimit = opts.pidsLimit ?? 256;
    this.egressProxyImage = opts.egressProxyImage ?? DEFAULT_EGRESS_PROXY_IMAGE;
    this.presets = { ...DOCKER_PRESETS, ...opts.presets };
    this.capabilities = { persist: false, gpu: false, internet: true, ports: true, egressAllowlist: true, isolation: opts.isolation ?? isolationOf(opts.runtime) };
  }

  async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    if (opts.egress && opts.internet) throw new ProviderError(`${this.name}: pass either internet or egress, not both`, this.name, false);
    // A sandbox without unrestricted internet that needs an allowlist or published ports gets a private
    // network whose only other member is a proxy: it filters egress and forwards the ports.
    if (opts.egress || (opts.ports?.length && !opts.internet)) return this.createBehindProxy(opts);
    return this.createContainer(opts, { network: opts.internet ? "bridge" : "none", publish: opts.ports ?? [] });
  }

  /** Private `--internal` network (no route out, no external DNS) + egress proxy container + sandbox. */
  private async createBehindProxy(opts: CreateOptions): Promise<SandboxInfo> {
    void this.run(["network", "prune", "-f", "--filter", `label=${NET_LABEL}`, "--filter", "until=10m"]).catch(() => {});
    const tag = randomBytes(5).toString("hex");
    const net = `boxwell-${tag}`;
    const proxy = `boxwell-egress-${tag}`;
    const allow = normalizeEgressAllow(opts.egress?.allow ?? []);
    const ports = opts.ports ?? [];

    const out = await this.run(["network", "create", "--label", "boxwell.egress-net=1", EGRESS_NET]);
    if (out.code !== 0 && !/already exists|network with name .* exists/i.test(out.stderr)) throw this.toError("create failed: egress network", out.stderr);
    const made = await this.run(["network", "create", "--internal", "--label", NET_LABEL, net]);
    if (made.code !== 0) throw this.toError("create failed: network", made.stderr);
    try {
      const args = [
        "run", "-d", "--rm", "--init", "--name", proxy, "--label", "boxwell.proxy=1",
        "--pids-limit", "64", "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
        "--read-only", "--user", "1000:1000", "--network", EGRESS_NET,
      ];
      const env = proxyConfigEnv({ allow, forward: ports.map((p) => ({ listen: p, host: "sandbox", port: p })), lifetimeSec: opts.timeoutSec });
      for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
      for (const p of ports) args.push("-p", `127.0.0.1::${p}`);
      args.push(this.resolveImage(this.egressProxyImage), "node", "-e", EGRESS_PROXY_SCRIPT);
      const started = await this.run(args);
      if (started.code !== 0) throw this.toError("create failed: egress proxy", started.stderr);
      const joined = await this.run(["network", "connect", "--alias", "egress", net, proxy]);
      if (joined.code !== 0) throw this.toError("create failed: egress proxy network", joined.stderr);
      await this.waitProxyReady(proxy);

      return await this.createContainer(
        { ...opts, env: { ...proxyEnv(`http://egress:${EGRESS_PROXY_PORT}`), ...opts.env } },
        { network: net, alias: "sandbox", publish: [], labels: { [LABEL_PROXY]: proxy, [LABEL_NET]: net } },
      );
    } catch (e) {
      await this.run(["rm", "-f", proxy]).catch(() => {});
      await this.run(["network", "rm", net]).catch(() => {});
      throw e;
    }
  }

  private async waitProxyReady(proxy: string): Promise<void> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const res = await this.run(["logs", proxy]);
      if (res.stdout.toString().includes('"event":"ready"')) return;
      if (Date.now() > deadline) throw new ProviderError(`create failed: egress proxy did not start: ${res.stderr.trim()}`, this.name, false);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async createContainer(
    opts: CreateOptions,
    net: { network: string; alias?: string; publish: number[]; labels?: Record<string, string> },
  ): Promise<SandboxInfo> {
    const args = [
      "run", "-d", "--rm",
      "--init", // reaps orphaned background processes (otherwise they linger as zombies)
      "--label", LABEL,
      "--pids-limit", String(this.pidsLimit),
      "--security-opt", "no-new-privileges",
      "--cap-drop", "ALL",
      "--network", net.network,
      ...(net.alias ? ["--network-alias", net.alias] : []),
      ...this.runtimeRunArgs(),
    ];
    for (const [k, v] of Object.entries(net.labels ?? {})) args.push("--label", `${k}=${v}`);
    if (opts.resources?.cpu) args.push("--cpus", String(opts.resources.cpu));
    if (opts.resources?.memoryMb) args.push("--memory", `${opts.resources.memoryMb}m`);
    for (const [k, v] of Object.entries(opts.env ?? {})) args.push("-e", `${k}=${v}`);
    for (const [k, v] of Object.entries(opts.metadata ?? {})) args.push("--label", `boxwell.meta.${k}=${v}`);
    // Publish on localhost only, to a random free host port.
    for (const port of net.publish) args.push("-p", `127.0.0.1::${port}`);

    // The container's main process controls its lifetime: with --rm it is
    // removed automatically when the timeout elapses, even if we crash.
    const keepAlive = opts.timeoutSec ? ["sleep", String(opts.timeoutSec)] : ["tail", "-f", "/dev/null"];
    args.push(this.resolveImage(opts.image ?? this.defaultImage), ...keepAlive);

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
    this.throwIfEngineError(res);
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
    this.throwIfEngineError(res);
    if (res.code !== 0) throw new ProviderError(`writeFile ${path}: ${res.stderr.trim()}`, this.name, false);
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const res = await this.run(["exec", id, "cat", "--", path]);
    this.throwIfEngineError(res);
    if (res.code !== 0) throw new ProviderError(`readFile ${path}: ${res.stderr.trim()}`, this.name, false);
    return new Uint8Array(res.stdout);
  }

  async destroy(id: string): Promise<void> {
    const { proxy, net } = await this.proxyOf(id);
    const res = await this.run(["rm", "-f", id]);
    // Already gone (e.g. timeout elapsed) counts as success: destroy is idempotent.
    if (res.code !== 0 && !this.isNoSuchContainer(res.stderr)) {
      throw this.toError("destroy failed", res.stderr);
    }
    if (proxy) await this.run(["rm", "-f", proxy]).catch(() => {});
    if (net) await this.run(["network", "rm", net]).catch(() => {});
  }

  async egressLog(id: string): Promise<EgressLogEntry[]> {
    const { proxy } = await this.proxyOf(id);
    if (!proxy) return [];
    const res = await this.run(["logs", proxy]);
    if (res.code !== 0) throw this.toError("egressLog failed", res.stderr);
    return parseEgressLog(res.stdout.toString());
  }

  /** The egress proxy and private network of a sandbox, if it has them. */
  private async proxyOf(id: string): Promise<{ proxy?: string; net?: string }> {
    const res = await this.run(["inspect", "--format", `{{index .Config.Labels "${LABEL_PROXY}"}}|{{index .Config.Labels "${LABEL_NET}"}}`, id]);
    if (res.code !== 0) return {};
    const [proxy, net] = res.stdout.toString().trim().split("|").map((x) => (x && x !== "<no value>" ? x : undefined));
    return { proxy, net };
  }

  async list(): Promise<SandboxInfo[]> {
    // Filter by runtime too, so "docker" and "gvisor" providers sharing one engine don't claim each other's sandboxes.
    const ids = await this.run(["ps", "-q", "--no-trunc", "--filter", `label=${LABEL}`]);
    if (ids.code !== 0) throw this.toError("list failed", ids.stderr);
    const list = ids.stdout.toString().split("\n").filter(Boolean);
    if (!list.length) return [];
    const res = await this.run(["inspect", ...list]);
    if (res.code !== 0) throw this.toError("list failed", res.stderr);
    const items = JSON.parse(res.stdout.toString()) as InspectItem[];
    return items
      .filter((c) => this.ownsRuntime(this.runtimeOf(c)))
      .map((c) => {
        const metadata: Record<string, string> = {};
        for (const [k, v] of Object.entries(c.Config.Labels ?? {})) {
          if (k.startsWith("boxwell.meta.")) metadata[k.slice("boxwell.meta.".length)] = v;
        }
        return { id: c.Id, provider: this.name, createdAt: new Date(c.Created), metadata };
      });
  }

  async getPortUrl(id: string, port: number): Promise<PortUrl> {
    // Behind a proxy, the proxy publishes the port and forwards it to the sandbox.
    const { proxy } = await this.proxyOf(id);
    const res = await this.run(["port", proxy ?? id, `${port}/tcp`]);
    this.throwIfEngineError(res);
    const hostPort = res.stdout.toString().split("\n").find((l) => l.startsWith("127.0.0.1:"));
    if (res.code !== 0 || !hostPort) {
      throw new ProviderError(`${this.name}: port ${port} was not exposed; pass ports: [${port}] to create()`, this.name, false);
    }
    return { port, url: `http://${hostPort.trim()}` };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.run(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 5000 });
      if (res.code !== 0) return false;
      if (!this.runtime) return true;
      // A configured runtime must actually be registered with the daemon.
      const rt = await this.run(["info", "--format", "{{json .Runtimes}}"], { timeoutMs: 5000 });
      return rt.code === 0 && this.runtime in (JSON.parse(rt.stdout.toString() || "{}") as Record<string, unknown>);
    } catch {
      return false;
    }
  }

  // --- hooks for docker-compatible engines ----------------------------------

  /** Flags on `run` that select the OCI runtime. */
  protected runtimeRunArgs(): string[] {
    return this.runtime ? ["--runtime", this.runtime] : [];
  }

  /** The runtime a listed container was started with, from `inspect` output. */
  protected runtimeOf(c: InspectItem): string | undefined {
    return c.HostConfig?.Runtime;
  }

  /** Map an image reference to what the engine needs (Podman wants fully-qualified names). */
  protected resolveImage(image: string): string {
    return image;
  }

  /** Whether a container with this runtime belongs to this provider (see list()). */
  protected ownsRuntime(runtime: string | undefined): boolean {
    const isDefault = !runtime || runtime === "runc" || runtime === "io.containerd.runc.v2" || runtime === "crun";
    return this.runtime ? runtime === this.runtime : isDefault;
  }

  protected isNoSuchContainer(stderr: string): boolean {
    return /No such container|no container with (name or )?ID/i.test(stderr);
  }

  /** Errors from the engine itself (as opposed to the command's own stderr) on exec/port/file ops. */
  protected isEngineError(res: RunResult): boolean {
    return res.code !== 0 && /^Error response from daemon|Cannot connect to the Docker daemon/m.test(res.stderr);
  }

  /** Errors another provider would not hit: daemon down, overloaded, runtime missing on this host. */
  protected isRetryable(msg: string): boolean {
    return /Cannot connect to the Docker daemon|connection refused|timeout|i\/o timeout/i.test(msg) ||
      /unknown or invalid runtime|runtime .*not (found|installed)|could not find .*runtime|executable file not found/i.test(msg);
  }

  // --- internals -----------------------------------------------------------

  private throwIfEngineError(res: RunResult): void {
    if (this.isEngineError(res)) throw this.toError(`${this.engine} error`, res.stderr);
  }

  protected toError(context: string, stderr: string): ProviderError {
    const msg = stderr.trim();
    return new ProviderError(`${context}: ${msg}`, this.name, this.isRetryable(msg));
  }

  protected run(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    return runCli(this.cli, args, this.name, opts);
  }
}

export interface GVisorProviderOptions extends Omit<DockerProviderOptions, "runtime" | "isolation"> {
  /** Name the runtime is registered under in /etc/docker/daemon.json. Default: "runsc". */
  runtime?: string;
}

/**
 * Docker with the gVisor runtime (runsc): a user-space kernel intercepts every
 * syscall, so code in the sandbox barely touches the host kernel. Much safer
 * than plain containers for untrusted code, at some cost in syscall-heavy speed.
 *
 * Setup (once): install runsc and run `sudo runsc install && sudo systemctl restart docker`.
 */
export class GVisorProvider extends DockerProvider {
  constructor(opts: GVisorProviderOptions = {}) {
    super({ name: "gvisor", ...opts, runtime: opts.runtime ?? "runsc", isolation: "gvisor" });
  }
}

export interface PodmanProviderOptions extends Omit<DockerProviderOptions, "dockerPath"> {
  /** Path to the podman CLI. Default: "podman". */
  podmanPath?: string;
  /** Registry prepended to short image names ("alpine:3" → "docker.io/library/alpine:3"). Default: "docker.io". */
  defaultRegistry?: string;
}

/**
 * Podman: daemonless and rootless by default, so a container escape lands in an
 * unprivileged user account rather than root. Same CLI shape as Docker.
 * Pass `runtime: "runsc"` to combine with gVisor.
 */
export class PodmanProvider extends DockerProvider {
  protected override readonly engine = "podman";
  private readonly registry: string;

  constructor(opts: PodmanProviderOptions = {}) {
    const { podmanPath, defaultRegistry, ...rest } = opts;
    super({ name: isolationOf(rest.runtime) === "gvisor" ? "podman-gvisor" : "podman", ...rest, dockerPath: podmanPath ?? "podman" });
    this.registry = defaultRegistry ?? "docker.io";
  }

  /**
   * Podman mounts the root filesystem as `/` mode 0555 (Docker: 0755). With every capability dropped,
   * root then cannot create top-level directories such as /work. Root owns `/`, and an owner may chmod
   * without any capability, so restore Docker's 0755 instead of giving back CAP_DAC_OVERRIDE.
   */
  override async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    const info = await super.create(opts);
    const res = await this.run(["exec", info.id, "chmod", "755", "/"]);
    if (res.code !== 0) {
      await this.destroy(info.id).catch(() => {});
      throw this.toError("create failed: could not make / writable", res.stderr);
    }
    return info;
  }

  /**
   * Podman refuses ambiguous short names without a TTY unless registries.conf is set up.
   * Qualify them the way Docker would, so `image: "python:3.12-alpine"` works on both.
   */
  protected override resolveImage(image: string): string {
    const first = image.split("/")[0];
    const hasRegistry = image.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
    if (hasRegistry) return image;
    return `${this.registry}/${image.includes("/") ? image : `library/${image}`}`;
  }

  /** Podman selects the runtime with a global flag on every command, not a `run` flag. */
  protected override runtimeRunArgs(): string[] {
    return [];
  }

  protected override run(args: string[], opts?: Parameters<DockerProvider["run"]>[1]): Promise<RunResult> {
    return super.run(this.runtime ? ["--runtime", this.runtime, ...args] : args, opts);
  }

  protected override runtimeOf(c: InspectItem): string | undefined {
    return c.OCIRuntime;
  }

  protected override ownsRuntime(runtime: string | undefined): boolean {
    // Podman reports the runtime by name or path (e.g. "crun" or "/usr/bin/crun"), and "" when default.
    const base = runtime?.split("/").pop();
    return this.runtime ? base === this.runtime.split("/").pop() : !base || base === "runc" || base === "crun";
  }

  /** Podman exits 125 with "Error: ..." for its own failures; the command's exit code otherwise. */
  protected override isEngineError(res: RunResult): boolean {
    return res.code === 125 && /^Error: /m.test(res.stderr);
  }

  protected override isRetryable(msg: string): boolean {
    return super.isRetryable(msg) || /Cannot connect to Podman|unable to connect to Podman|podman socket/i.test(msg);
  }

  override async healthCheck(): Promise<boolean> {
    try {
      const res = await this.run(["info", "--format", "{{.Version.Version}}"], { timeoutMs: 10_000 });
      if (res.code !== 0) return false;
      if (!this.runtime) return true;
      // With --runtime set globally (see run()), `info` fails if the runtime cannot be found.
      return res.stdout.toString().trim() !== "";
    } catch {
      return false;
    }
  }
}
