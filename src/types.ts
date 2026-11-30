/**
 * Core contract every sandbox provider must implement.
 *
 * Design rule: this interface is cloud-first. Everything is async and
 * addressed by an opaque sandbox ID, so a remote provider (E2B, Daytona, ...)
 * and the local Docker adapter look identical to the router.
 */

/**
 * How strongly a sandbox is separated from the host, weakest to strongest:
 * - "container": Linux namespaces, shared host kernel (Docker/Podman with runc)
 * - "gvisor":    user-space kernel (runsc) intercepts syscalls; host kernel mostly unreachable
 * - "microvm":   hardware virtualization, own kernel (Firecracker, Kata, ...)
 */
export type Isolation = "container" | "gvisor" | "microvm";
export const ISOLATION_LEVELS: readonly Isolation[] = ["container", "gvisor", "microvm"];

/** True if `have` is at least as strong as `need`. Unknown isolation never satisfies a requirement. */
export function isolationAtLeast(have: Isolation | undefined, need: Isolation): boolean {
  return have !== undefined && ISOLATION_LEVELS.indexOf(have) >= ISOLATION_LEVELS.indexOf(need);
}

/** What a provider can do. Used by the router to filter providers. */
export interface Capabilities {
  /** Sandbox state survives between sessions (pause/resume, snapshots). */
  persist: boolean;
  /** GPU workloads supported. */
  gpu: boolean;
  /** Outbound internet access can be enabled. */
  internet: boolean;
  /** Ports inside the sandbox can be reached from outside (preview URLs). */
  ports: boolean;
  /** Maximum lifetime of one sandbox in seconds (undefined = no limit). */
  maxLifetimeSec?: number;
  /** Isolation from the host. Undefined = unknown (never matches an isolation requirement). */
  isolation?: Isolation;
  /** Outbound network can be limited to a domain allowlist (CreateOptions.egress), enforced outside the sandbox. */
  egressAllowlist?: boolean;
}

/**
 * Portable environment names. Each provider maps them to its own image/template,
 * so `preset: "python"` works the same everywhere:
 * - "base":   POSIX sh + coreutils
 * - "python": python3 + pip
 * - "node":   node + npm
 */
export type Preset = "base" | "python" | "node";
export const PRESETS: readonly Preset[] = ["base", "python", "node"];

/**
 * Provider-specific image/template for each preset it supports. `null` = the provider's
 * own default environment already satisfies the preset. A missing key = not supported.
 */
export type PresetMap = Partial<Record<Preset, string | null>>;

/** Price of one running sandbox (default size), in USD per second. */
export interface Pricing {
  usdPerSecond: number;
}

/** Requirements a caller can put on a sandbox; matched against Capabilities. */
export type Requirements = Partial<Pick<Capabilities, "persist" | "gpu" | "internet" | "ports" | "egressAllowlist">> & {
  /** Minimum isolation, e.g. "gvisor" for untrusted code. Stronger levels also match. */
  isolation?: Isolation;
};

export interface CreateOptions {
  /** Template/image name, e.g. "python:3.12". Provider-specific — prefer `preset` for portable code. */
  image?: string;
  /**
   * Portable environment (see Preset). Resolved by the router to each provider's own image,
   * so fallback between providers keeps working. Cannot be combined with `image`.
   */
  preset?: Preset;
  /** Environment variables available to every command. */
  env?: Record<string, string>;
  /** Auto-destroy after this many seconds. */
  timeoutSec?: number;
  /** Resource hints; providers may round or ignore. */
  resources?: { cpu?: number; memoryMb?: number };
  /** Whether the sandbox gets unrestricted outbound network access. Defaults to false. */
  internet?: boolean;
  /**
   * Outbound network limited to these destinations, e.g. `{ allow: ["pypi.org", "*.pythonhosted.org"] }`.
   * Entries are domains, `*.domain` for subdomains, optionally with `:port` (default ports 80 and 443).
   * Enforced outside the sandbox by an egress proxy; HTTP(S)_PROXY is set for you. Cannot be combined
   * with `internet: true`. Setting it implies `requires: { egressAllowlist: true }` when routing.
   */
  egress?: { allow: string[] };
  /** Free-form labels for tracking/billing. */
  metadata?: Record<string, string>;
  /**
   * Ports you will want to reach from outside (see Sandbox.getPortUrl).
   * Some providers (Docker) must know them at create time; others ignore this.
   * Setting it implies `requires: { ports: true }` when routing.
   */
  ports?: number[];
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutSec?: number;
  /** Streaming callbacks; called as output arrives if the provider supports it. */
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

/** Opaque handle returned by a provider. `id` is provider-scoped. */
export interface SandboxInfo {
  id: string;
  provider: string;
  createdAt: Date;
  metadata?: Record<string, string>;
}

/** A URL that reaches a port inside the sandbox. */
export interface PortUrl {
  port: number;
  url: string;
  /** Headers required to access the URL (e.g. a provider auth token), if any. */
  headers?: Record<string, string>;
}

/** Entry returned by Sandbox.listFiles. */
export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  /** Size in bytes (0 for non-regular files). */
  size: number;
}

/** A background process started with Sandbox.startProcess. */
export interface ProcessInfo {
  /** Boxwell process ID (stable across providers). */
  id: string;
  /** OS pid inside the sandbox. */
  pid: number;
  command: string;
  running: boolean;
  /** Set once the process has exited on its own; undefined while running or if killed. */
  exitCode?: number;
}

/** One decision of a sandbox's egress proxy (see CreateOptions.egress). */
export interface EgressLogEntry {
  ts: string;
  /** "connect" = HTTPS tunnel, "http" = plain HTTP request. */
  kind: "connect" | "http";
  host: string;
  port: number;
  allowed: boolean;
  reason?: string;
}

/** Low-level provider adapter. One implementation per vendor. */
export interface SandboxProvider {
  readonly name: string;
  readonly capabilities: Capabilities;
  /** Optional list price, used by the "cheapest" strategy and cost estimates. */
  readonly pricing?: Pricing;
  /** Presets this provider supports and the image/template each maps to. */
  readonly presets?: PresetMap;

  create(opts: CreateOptions): Promise<SandboxInfo>;
  exec(id: string, command: string, opts?: ExecOptions): Promise<ExecResult>;
  writeFile(id: string, path: string, content: string | Uint8Array): Promise<void>;
  readFile(id: string, path: string): Promise<Uint8Array>;
  destroy(id: string): Promise<void>;
  /** Live sandboxes created by Boxwell on this provider (used for reconnecting). */
  list(): Promise<SandboxInfo[]>;
  /** URL for a port inside the sandbox. Required when capabilities.ports is true. */
  getPortUrl?(id: string, port: number): Promise<PortUrl>;
  /** Cheap reachability check used for routing/fallback decisions. */
  healthCheck(): Promise<boolean>;
  /** Egress proxy decisions for a sandbox created with `egress` (empty otherwise). */
  egressLog?(id: string): Promise<EgressLogEntry[]>;
}

/** Normalized error so the router can decide whether to fall back. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    /** true = safe to retry on another provider (outage, quota, timeout). */
    readonly retryable: boolean,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
