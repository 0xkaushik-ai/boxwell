import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import {
  ProviderError,
  type Capabilities,
  type CreateOptions,
  type ExecOptions,
  type ExecResult,
  type Isolation,
  type PortUrl,
  type PresetMap,
  type SandboxInfo,
  type SandboxProvider,
} from "../types.js";
import { DOCKER_PRESETS, isolationOf } from "./docker.js";
import { runCli, wrapCommand, type RunOptions, type RunResult } from "./util.js";

export interface KubernetesProviderOptions {
  /** Provider name used for routing. Default: "kubernetes" ("kubernetes-<runtimeClassName>" when set). */
  name?: string;
  /** Path to kubectl. Default: "kubectl". */
  kubectlPath?: string;
  /** kubeconfig context. Default: the current context. */
  context?: string;
  /** Namespace for sandboxes; created if missing. Default: "boxwell". */
  namespace?: string;
  /**
   * RuntimeClass for sandbox pods, e.g. "gvisor" or "kata-qemu", for stronger isolation.
   * Default: none (the node's default runtime, usually runc).
   */
  runtimeClassName?: string;
  /** Isolation level reported to the router. Default: derived from runtimeClassName. */
  isolation?: Isolation;
  /** Image used when CreateOptions.image is omitted. Default: "alpine:3". */
  defaultImage?: string;
  /**
   * Manage NetworkPolicies in the namespace: sandboxes get no network unless internet: true,
   * and even then cannot reach private ranges, cloud metadata (169.254.169.254) or other pods.
   * Requires a network plugin that enforces NetworkPolicy (Calico, Cilium, ...). Default: true.
   */
  networkPolicies?: boolean;
  /** How long create() waits for the pod to be running (image pulls included). Default: 180s. */
  createTimeoutSec?: number;
  /** Override or add preset → image mappings (merged over DOCKER_PRESETS). */
  presets?: PresetMap;
}

const LABEL_SANDBOX = "boxwell.io/sandbox";
const LABEL_INTERNET = "boxwell.io/internet";
const ANNOTATION_META = "boxwell.io/metadata";
const CONTAINER = "box";
/** kubectl's note when the remote command exits non-zero (the exit code itself is propagated). */
const TERMINATED = /command terminated with exit code \d+\s*$/;

/** Every port-forward we started, so none outlives this process. */
const forwards = new Set<ChildProcess>();
let exitHook = false;

/**
 * Kubernetes adapter: one hardened pod per sandbox, driven through kubectl (no extra dependencies).
 * Fits self-hosted setups: your cluster, your nodes, optionally gVisor/Kata via RuntimeClass.
 *
 * Pods run with every capability dropped, no privilege escalation, RuntimeDefault seccomp, no
 * service-account token and no service links. See `networkPolicies` for the network default.
 */
export class KubernetesProvider implements SandboxProvider {
  readonly name: string;
  readonly capabilities: Capabilities;
  readonly presets: PresetMap;

  private readonly cli: string;
  private readonly context?: string;
  private readonly namespace: string;
  private readonly runtimeClassName?: string;
  private readonly defaultImage: string;
  private readonly networkPolicies: boolean;
  private readonly createTimeoutMs: number;
  private ready?: Promise<void>;
  private readonly portForwards = new Map<string, { child: ChildProcess; url: string }>();

  constructor(opts: KubernetesProviderOptions = {}) {
    this.cli = opts.kubectlPath ?? "kubectl";
    this.context = opts.context;
    this.namespace = opts.namespace ?? "boxwell";
    this.runtimeClassName = opts.runtimeClassName;
    this.name = opts.name ?? (opts.runtimeClassName ? `kubernetes-${opts.runtimeClassName}` : "kubernetes");
    this.defaultImage = opts.defaultImage ?? "alpine:3";
    this.networkPolicies = opts.networkPolicies ?? true;
    this.createTimeoutMs = (opts.createTimeoutSec ?? 180) * 1000;
    this.presets = { ...DOCKER_PRESETS, ...opts.presets };
    this.capabilities = {
      persist: false, gpu: false, internet: true, ports: true,
      isolation: opts.isolation ?? isolationOf(opts.runtimeClassName),
    };
  }

  async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    await this.ensureNamespace();
    const name = `bw-${randomBytes(5).toString("hex")}`;
    const res = await this.kubectl(["create", "-f", "-"], { stdin: JSON.stringify(this.podManifest(name, opts)) });
    if (res.code !== 0) throw this.toError("create failed", res.stderr);
    try {
      await this.waitRunning(name);
    } catch (e) {
      await this.kubectl(["delete", "pod", name, "--ignore-not-found", "--wait=false"]).catch(() => {});
      throw e;
    }
    return { id: name, provider: this.name, createdAt: new Date(), metadata: opts.metadata };
  }

  async exec(id: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const start = Date.now();
    const res = await this.kubectl(["exec", id, "-c", CONTAINER, "--", "sh", "-c", wrapCommand(command, opts.cwd, opts.env)], {
      timeoutMs: opts.timeoutSec ? opts.timeoutSec * 1000 : undefined,
      onStdout: opts.onStdout,
      onStderr: opts.onStderr && ((c) => { const s = c.replace(TERMINATED, ""); if (s) opts.onStderr!(s); }),
    });
    if (!res.timedOut) this.throwIfEngineError("exec", res);
    return {
      stdout: res.stdout.toString(),
      stderr: res.stderr.replace(TERMINATED, ""),
      exitCode: res.timedOut ? 124 : res.code,
      durationMs: Date.now() - start,
    };
  }

  async writeFile(id: string, path: string, content: string | Uint8Array): Promise<void> {
    // Path is passed as a positional arg ($1), never interpolated into the script.
    const res = await this.kubectl(
      ["exec", "-i", id, "-c", CONTAINER, "--", "sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path],
      { stdin: content },
    );
    this.throwIfEngineError(`writeFile ${path}`, res);
    if (res.code !== 0) throw new ProviderError(`writeFile ${path}: ${res.stderr.replace(TERMINATED, "").trim()}`, this.name, false);
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const res = await this.kubectl(["exec", id, "-c", CONTAINER, "--", "cat", "--", path]);
    this.throwIfEngineError(`readFile ${path}`, res);
    if (res.code !== 0) throw new ProviderError(`readFile ${path}: ${res.stderr.replace(TERMINATED, "").trim()}`, this.name, false);
    return new Uint8Array(res.stdout);
  }

  async destroy(id: string): Promise<void> {
    for (const [key, f] of this.portForwards) {
      if (key.startsWith(`${id}:`)) { stopForward(f.child); this.portForwards.delete(key); }
    }
    // --ignore-not-found: destroy is idempotent. Waits until the pod is gone, so later calls fail cleanly.
    const res = await this.kubectl(["delete", "pod", id, "--ignore-not-found", "--grace-period=1"]);
    if (res.code !== 0) throw this.toError("destroy failed", res.stderr);
  }

  async list(): Promise<SandboxInfo[]> {
    const res = await this.kubectl(["get", "pods", "-l", `${LABEL_SANDBOX}=1`, "-o", "json"]);
    if (res.code !== 0) throw this.toError("list failed", res.stderr);
    const items = (JSON.parse(res.stdout.toString()) as { items: PodJson[] }).items;
    return items
      .filter((p) => p.status?.phase === "Running" && !p.metadata.deletionTimestamp)
      // docker-style: providers sharing a namespace only claim pods with their own RuntimeClass.
      .filter((p) => (p.spec?.runtimeClassName ?? undefined) === this.runtimeClassName)
      .map((p) => ({
        id: p.metadata.name,
        provider: this.name,
        createdAt: new Date(p.metadata.creationTimestamp),
        metadata: parseMeta(p.metadata.annotations?.[ANNOTATION_META]),
      }));
  }

  /**
   * Reach a port with `kubectl port-forward` to a random 127.0.0.1 port. Works without giving the
   * sandbox any network access. The forward lives until destroy() or the end of this process.
   */
  async getPortUrl(id: string, port: number): Promise<PortUrl> {
    const key = `${id}:${port}`;
    const known = this.portForwards.get(key);
    if (known && known.child.exitCode === null) return { port, url: known.url };

    const child = spawn(this.cli, [...this.globalArgs(), "port-forward", `pod/${id}`, `:${port}`, "--address", "127.0.0.1"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackForward(child);
    const url = await new Promise<string>((resolve, reject) => {
      let err = "";
      const timer = setTimeout(() => { stopForward(child); reject(new ProviderError(`port-forward ${port}: timed out`, this.name, false)); }, 15_000);
      child.stdout!.on("data", (b: Buffer) => {
        const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(b.toString());
        if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); }
      });
      child.stderr!.on("data", (b: Buffer) => { err += b.toString(); });
      child.on("error", (e) => { clearTimeout(timer); reject(new ProviderError(`port-forward ${port}: ${e.message}`, this.name, true, e)); });
      child.on("exit", () => { clearTimeout(timer); reject(this.toError(`port-forward ${port}`, err || "kubectl port-forward exited")); });
    });
    // Don't keep the Node process alive just for the forward.
    child.unref();
    (child.stdout as unknown as Socket).unref();
    (child.stderr as unknown as Socket).unref();
    this.portForwards.set(key, { child, url });
    return { port, url };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await this.kubectl(["get", "--raw", "/readyz"], { timeoutMs: 10_000 });
      if (res.code !== 0 || res.stdout.toString().trim() !== "ok") return false;
      if (!this.runtimeClassName) return true;
      // A configured RuntimeClass must exist in the cluster.
      return (await this.kubectl(["get", "runtimeclass", this.runtimeClassName], { timeoutMs: 10_000 })).code === 0;
    } catch {
      return false;
    }
  }

  // --- internals -----------------------------------------------------------

  /** The pod spec: secure by default, lifetime enforced by the cluster even if we crash. */
  podManifest(name: string, opts: CreateOptions): Record<string, unknown> {
    const limits: Record<string, string> = {};
    if (opts.resources?.cpu) limits.cpu = String(opts.resources.cpu);
    if (opts.resources?.memoryMb) limits.memory = `${opts.resources.memoryMb}Mi`;
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name,
        labels: { [LABEL_SANDBOX]: "1", [LABEL_INTERNET]: opts.internet ? "true" : "false" },
        annotations: { [ANNOTATION_META]: JSON.stringify(opts.metadata ?? {}) },
      },
      spec: {
        restartPolicy: "Never",
        automountServiceAccountToken: false, // no Kubernetes API credentials inside the sandbox
        enableServiceLinks: false,           // no env vars leaking other services in the namespace
        shareProcessNamespace: true,         // the pause container is PID 1 and reaps orphaned background processes
        terminationGracePeriodSeconds: 1,
        ...(opts.timeoutSec ? { activeDeadlineSeconds: opts.timeoutSec } : {}),
        ...(this.runtimeClassName ? { runtimeClassName: this.runtimeClassName } : {}),
        securityContext: { seccompProfile: { type: "RuntimeDefault" } },
        containers: [{
          name: CONTAINER,
          image: opts.image ?? this.defaultImage,
          imagePullPolicy: "IfNotPresent",
          // Main process = lifetime: the pod completes when it exits, even if Boxwell is gone.
          command: ["sleep", String(opts.timeoutSec ?? 2_147_483_647)],
          env: Object.entries(opts.env ?? {}).map(([n, value]) => ({ name: n, value })),
          securityContext: { allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ["ALL"] } },
          ...(Object.keys(limits).length ? { resources: { limits, requests: limits } } : {}),
        }],
      },
    };
  }

  /** NetworkPolicies: deny everything for sandboxes; internet ones may reach the public internet + DNS only. */
  networkPolicyManifest(): Record<string, unknown> {
    const sandbox = { [LABEL_SANDBOX]: "1" };
    return {
      apiVersion: "v1",
      kind: "List",
      items: [
        {
          apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy",
          metadata: { name: "boxwell-deny-all" },
          spec: { podSelector: { matchLabels: sandbox }, policyTypes: ["Ingress", "Egress"] },
        },
        {
          apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy",
          metadata: { name: "boxwell-allow-internet" },
          spec: {
            podSelector: { matchLabels: { ...sandbox, [LABEL_INTERNET]: "true" } },
            policyTypes: ["Egress"],
            egress: [
              // Public internet only: no cluster/private ranges, no cloud metadata endpoint.
              { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "127.0.0.0/8"] } }] },
              {
                to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
                ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }],
              },
            ],
          },
        },
      ],
    };
  }

  private ensureNamespace(): Promise<void> {
    this.ready ??= (async () => {
      const ns = await this.kubectl(["get", "namespace", this.namespace]);
      if (ns.code !== 0) {
        const made = await this.kubectl(["create", "namespace", this.namespace]);
        if (made.code !== 0 && !/AlreadyExists/.test(made.stderr)) throw this.toError("create namespace failed", made.stderr);
      }
      if (this.networkPolicies) {
        const np = await this.kubectl(["apply", "-f", "-"], { stdin: JSON.stringify(this.networkPolicyManifest()) });
        if (np.code !== 0) throw this.toError("apply network policies failed", np.stderr);
      }
    })().catch((e) => { this.ready = undefined; throw e; });
    return this.ready;
  }

  private async waitRunning(name: string): Promise<void> {
    const deadline = Date.now() + this.createTimeoutMs;
    let unschedulableSince: number | undefined;
    for (;;) {
      const res = await this.kubectl(["get", "pod", name, "-o", "json"]);
      if (res.code !== 0) throw this.toError("create failed", res.stderr);
      const pod = JSON.parse(res.stdout.toString()) as PodJson;
      const st = pod.status?.containerStatuses?.[0];
      if (pod.status?.phase === "Running" && st?.state?.running) return;
      if (pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded") {
        throw new ProviderError(`create failed: pod ${pod.status.phase.toLowerCase()} before starting (${pod.status.reason ?? st?.state?.terminated?.reason ?? "unknown"})`, this.name, false);
      }
      const waiting = st?.state?.waiting;
      if (waiting && isFatalWait(waiting.reason, waiting.message)) {
        throw new ProviderError(`create failed: ${waiting.reason}: ${waiting.message ?? ""}`.trim(), this.name, false);
      }
      const unschedulable = pod.status?.conditions?.some((c) => c.type === "PodScheduled" && c.status === "False" && c.reason === "Unschedulable");
      if (unschedulable) {
        unschedulableSince ??= Date.now();
        // Cluster is full or no node fits: another provider may well have room.
        if (Date.now() - unschedulableSince > 15_000) throw new ProviderError("create failed: pod unschedulable (cluster full or no matching node)", this.name, true);
      }
      if (Date.now() > deadline) throw new ProviderError(`create failed: pod not running after ${this.createTimeoutMs / 1000}s`, this.name, true);
      await sleep(300);
    }
  }

  private globalArgs(): string[] {
    return [...(this.context ? ["--context", this.context] : []), "-n", this.namespace];
  }

  private kubectl(args: string[], opts?: RunOptions): Promise<RunResult> {
    return runCli(this.cli, [...this.globalArgs(), ...args], this.name, opts);
  }

  /** kubectl failed itself (pod gone, API down, RBAC), as opposed to the remote command exiting non-zero. */
  private throwIfEngineError(context: string, res: RunResult): void {
    if (res.code !== 0 && !TERMINATED.test(res.stderr)) throw this.toError(context, res.stderr);
  }

  private toError(context: string, stderr: string): ProviderError {
    const msg = stderr.trim();
    return new ProviderError(`${context}: ${msg}`, this.name, isRetryableKubectlError(msg));
  }
}

/** API unreachable / overloaded / auth: another provider may work. NotFound, invalid specs: fatal. */
export function isRetryableKubectlError(msg: string): boolean {
  return /Unable to connect to the server|The connection to the server .* was refused|connection refused|dial tcp|no such host|i\/o timeout|TLS handshake timeout|context deadline exceeded|no configuration has been provided|current-context is not set|context .* does not exist|ServiceUnavailable|InternalError|the server is currently unable|Too ?Many ?Requests|etcdserver|Unauthorized|You must be logged in|Forbidden|exceeded quota/i.test(msg);
}

/** Waiting reasons that will not fix themselves (bad image name, image does not exist, bad config). */
function isFatalWait(reason?: string, message = ""): boolean {
  if (reason === "InvalidImageName" || reason === "CreateContainerConfigError" || reason === "CreateContainerError") return true;
  if (reason === "ErrImagePull" || reason === "ImagePullBackOff") {
    return /not found|manifest unknown|repository does not exist|pull access denied|unauthorized|denied/i.test(message);
  }
  return false;
}

function parseMeta(raw?: string): Record<string, string> {
  try { return raw ? (JSON.parse(raw) as Record<string, string>) : {}; } catch { return {}; }
}

function trackForward(child: ChildProcess): void {
  forwards.add(child);
  child.on("exit", () => forwards.delete(child));
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => { for (const c of forwards) c.kill(); });
  }
}

function stopForward(child: ChildProcess): void {
  child.kill();
  forwards.delete(child);
}

interface PodJson {
  metadata: { name: string; creationTimestamp: string; deletionTimestamp?: string; annotations?: Record<string, string> };
  spec?: { runtimeClassName?: string };
  status?: {
    phase?: string;
    reason?: string;
    conditions?: { type: string; status: string; reason?: string }[];
    containerStatuses?: {
      state?: { running?: unknown; waiting?: { reason?: string; message?: string }; terminated?: { reason?: string } };
    }[];
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
