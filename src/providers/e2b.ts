import {
  ProviderError,
  type Capabilities,
  type CreateOptions,
  type ExecOptions,
  type ExecResult,
  type PortUrl,
  type PresetMap,
  type Pricing,
  type SandboxInfo,
  type SandboxProvider,
} from "../types.js";
import { errorMessage, errorName, isNetworkError, loadSdk, toBytes } from "./util.js";

/** The subset of the `e2b` SDK this adapter uses (lets tests inject a fake). */
export interface E2BSandboxLike {
  sandboxId: string;
  getHost(port: number): string;
  commands: {
    run(cmd: string, opts: {
      cwd?: string; envs?: Record<string, string>; timeoutMs?: number;
      onStdout?: (d: string) => void; onStderr?: (d: string) => void;
    }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  };
  files: {
    write(path: string, data: string | Uint8Array): Promise<unknown>;
    read(path: string, opts: { format: "bytes" }): Promise<Uint8Array>;
  };
}

export interface E2BSdkLike {
  Sandbox: {
    create(template: string, opts: Record<string, unknown>): Promise<E2BSandboxLike>;
    connect(id: string, opts: Record<string, unknown>): Promise<E2BSandboxLike>;
    kill(id: string, opts: Record<string, unknown>): Promise<boolean>;
    list(opts: Record<string, unknown>): {
      hasNext: boolean;
      nextItems(): Promise<{ sandboxId: string; startedAt: Date; metadata: Record<string, string> }[]>;
    };
  };
}

export interface E2BProviderOptions {
  /** Defaults to the E2B_API_KEY env var. */
  apiKey?: string;
  /** Template used when CreateOptions.image is omitted. Default: "base". */
  defaultTemplate?: string;
  /** Your negotiated / plan price, for the "cheapest" strategy. Not set by default. */
  pricing?: Pricing;
  /** Command timeout when ExecOptions.timeoutSec is omitted. Default 3600s (E2B's own default is 60s). */
  defaultExecTimeoutSec?: number;
  /** Override or add preset → template/image mappings (merged over E2B_PRESETS). */
  presets?: PresetMap;
  /** Inject an SDK implementation (tests). Default: dynamic import of "e2b". */
  sdk?: E2BSdkLike;
}

/** E2B's "base" template ships python3/pip and node/npm. ⚠️ Unverified live — checked by tests/cloud-live.test.ts once a key is set. */
export const E2B_PRESETS: Readonly<PresetMap> = { base: "base", python: "base", node: "base" };

/** Tag stored on every sandbox Boxwell creates, so list() returns only ours. */
const TAG_KEY = "boxwell";
const stripTag = (m?: Record<string, string>) => {
  const { [TAG_KEY]: _tag, ...rest } = m ?? {};
  return rest;
};

// Errors that mean "this provider can't serve you right now" — another provider may succeed.
const RETRYABLE = new Set([
  "RateLimitError", "ServiceBusyError", "TimeoutError", "SandboxUnreachableError",
  "GuestUnresponsiveError", "AuthenticationError",
]);

/** E2B (Firecracker microVM) adapter. Requires `npm install e2b`. */
export class E2BProvider implements SandboxProvider {
  readonly name = "e2b";
  readonly capabilities: Capabilities = { persist: true, gpu: false, internet: true, ports: true, maxLifetimeSec: 86_400, isolation: "microvm" };
  readonly pricing?: Pricing;
  readonly presets: PresetMap;

  private readonly apiKey?: string;
  private readonly defaultTemplate: string;
  private readonly defaultExecTimeoutMs: number;
  private sdk?: E2BSdkLike;
  private readonly boxes = new Map<string, E2BSandboxLike>();

  constructor(opts: E2BProviderOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.E2B_API_KEY;
    this.defaultTemplate = opts.defaultTemplate ?? "base";
    this.defaultExecTimeoutMs = (opts.defaultExecTimeoutSec ?? 3600) * 1000;
    this.pricing = opts.pricing;
    this.presets = { ...E2B_PRESETS, ...opts.presets };
    this.sdk = opts.sdk;
  }

  async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    // Fail closed: never turn an allowlist into unrestricted internet.
    if (opts.egress) throw new ProviderError(`${this.name}: egress allowlists are not supported`, this.name, false);
    const sdk = await this.load();
    try {
      const sbx = await sdk.Sandbox.create(opts.image ?? this.defaultTemplate, {
        apiKey: this.apiKey,
        envs: opts.env,
        metadata: { ...opts.metadata, [TAG_KEY]: "1" },
        timeoutMs: opts.timeoutSec ? opts.timeoutSec * 1000 : undefined,
        cpuCount: opts.resources?.cpu,
        memoryMB: opts.resources?.memoryMb,
        allowInternetAccess: opts.internet ?? false,
      });
      this.boxes.set(sbx.sandboxId, sbx);
      return { id: sbx.sandboxId, provider: this.name, createdAt: new Date(), metadata: opts.metadata };
    } catch (e) {
      throw this.toError("create", e);
    }
  }

  async exec(id: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const sbx = await this.get(id);
    const start = Date.now();
    try {
      const r = await sbx.commands.run(command, {
        cwd: opts.cwd,
        envs: opts.env,
        timeoutMs: opts.timeoutSec ? opts.timeoutSec * 1000 : this.defaultExecTimeoutMs,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, durationMs: Date.now() - start };
    } catch (e) {
      // E2B throws on non-zero exit; that's a normal result for us.
      if (errorName(e) === "CommandExitError") {
        const r = e as { exitCode: number; stdout: string; stderr: string };
        return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, durationMs: Date.now() - start };
      }
      if (errorName(e) === "TimeoutError") {
        return { stdout: "", stderr: errorMessage(e), exitCode: 124, durationMs: Date.now() - start };
      }
      throw this.toError("exec", e);
    }
  }

  async writeFile(id: string, path: string, content: string | Uint8Array): Promise<void> {
    const sbx = await this.get(id);
    try {
      await sbx.files.write(path, toBytes(content));
    } catch (e) {
      throw this.toError(`writeFile ${path}`, e);
    }
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const sbx = await this.get(id);
    try {
      return await sbx.files.read(path, { format: "bytes" });
    } catch (e) {
      throw this.toError(`readFile ${path}`, e);
    }
  }

  async destroy(id: string): Promise<void> {
    const sdk = await this.load();
    try {
      await sdk.Sandbox.kill(id, { apiKey: this.apiKey }); // returns false if already gone: fine
    } catch (e) {
      if (!/NotFound/.test(errorName(e))) throw this.toError("destroy", e);
    } finally {
      this.boxes.delete(id);
    }
  }

  async list(): Promise<SandboxInfo[]> {
    const sdk = await this.load();
    try {
      const pager = sdk.Sandbox.list({ apiKey: this.apiKey, query: { metadata: { [TAG_KEY]: "1" } } });
      const out: SandboxInfo[] = [];
      while (pager.hasNext) {
        for (const s of await pager.nextItems()) {
          out.push({ id: s.sandboxId, provider: this.name, createdAt: new Date(s.startedAt), metadata: stripTag(s.metadata) });
        }
      }
      return out;
    } catch (e) {
      throw this.toError("list", e);
    }
  }

  async getPortUrl(id: string, port: number): Promise<PortUrl> {
    const sbx = await this.get(id);
    return { port, url: `https://${sbx.getHost(port)}` };
  }

  async healthCheck(): Promise<boolean> {
    if (!this.apiKey) return false;
    try {
      const sdk = await this.load();
      await sdk.Sandbox.list({ apiKey: this.apiKey, limit: 1 }).nextItems();
      return true;
    } catch {
      return false;
    }
  }

  // --- internals -----------------------------------------------------------

  private async load(): Promise<E2BSdkLike> {
    this.sdk ??= await loadSdk<E2BSdkLike>("e2b", this.name);
    return this.sdk;
  }

  /** Reuse the live object, or reconnect (e.g. a sandbox created by another process). */
  private async get(id: string): Promise<E2BSandboxLike> {
    const cached = this.boxes.get(id);
    if (cached) return cached;
    const sdk = await this.load();
    try {
      const sbx = await sdk.Sandbox.connect(id, { apiKey: this.apiKey });
      this.boxes.set(id, sbx);
      return sbx;
    } catch (e) {
      throw this.toError(`connect ${id}`, e);
    }
  }

  private toError(context: string, e: unknown): ProviderError {
    const name = errorName(e);
    const retryable = RETRYABLE.has(name) || isNetworkError(e);
    return new ProviderError(`${context}: ${name ? `${name}: ` : ""}${errorMessage(e)}`, this.name, retryable, e);
  }
}
