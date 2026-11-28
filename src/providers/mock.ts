import {
  ProviderError,
  type Capabilities,
  type CreateOptions,
  type ExecOptions,
  type ExecResult,
  type PresetMap,
  type Pricing,
  type PortUrl,
  type SandboxInfo,
  type SandboxProvider,
} from "../types.js";

export interface MockProviderOptions {
  name?: string;
  capabilities?: Partial<Capabilities>;
  pricing?: Pricing;
  /** Artificial latency for create(), in ms. */
  createLatencyMs?: number;
  /** Make create() fail. "retryable" simulates an outage; "fatal" a bad request. */
  failCreate?: false | "retryable" | "fatal";
  healthy?: boolean;
  /** Supported presets. Default: every preset, mapped to "mock-<preset>". */
  presets?: PresetMap;
  /** Custom command handler. Default: stdout = the command itself. */
  onExec?: (command: string, opts: ExecOptions) => Partial<ExecResult>;
}

/**
 * In-memory provider for tests and demos. Behaves like a remote provider
 * (async, ID-based) and lets tests simulate latency, outages and errors.
 */
export class MockProvider implements SandboxProvider {
  readonly name: string;
  readonly capabilities: Capabilities;
  readonly pricing?: Pricing;
  readonly presets: PresetMap;
  /** Options of every create() call, newest last (for assertions). */
  readonly createCalls: CreateOptions[] = [];
  /** Mutable at runtime so tests can flip behaviour mid-run. */
  config: MockProviderOptions;

  private readonly boxes = new Map<string, { info: SandboxInfo; env: Record<string, string>; files: Map<string, Uint8Array> }>();
  private seq = 0;

  constructor(opts: MockProviderOptions = {}) {
    this.name = opts.name ?? "mock";
    this.capabilities = { persist: false, gpu: false, internet: false, ports: false, ...opts.capabilities } as Capabilities;
    this.pricing = opts.pricing;
    this.presets = opts.presets ?? { base: "mock-base", python: "mock-python", node: "mock-node" };
    this.config = opts;
  }

  get activeCount(): number {
    return this.boxes.size;
  }

  async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    this.createCalls.push(opts);
    if (this.config.createLatencyMs) await sleep(this.config.createLatencyMs);
    if (this.config.failCreate) {
      throw new ProviderError(`${this.name}: simulated ${this.config.failCreate} failure`, this.name, this.config.failCreate === "retryable");
    }
    const id = `${this.name}-${++this.seq}`;
    const info: SandboxInfo = { id, provider: this.name, createdAt: new Date(), metadata: opts.metadata };
    this.boxes.set(id, { info, env: { ...opts.env }, files: new Map() });
    return info;
  }

  async exec(id: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    this.get(id);
    const r = this.config.onExec?.(command, opts) ?? { stdout: command };
    const result = { stdout: "", stderr: "", exitCode: 0, durationMs: 0, ...r };
    if (result.stdout) opts.onStdout?.(result.stdout);
    if (result.stderr) opts.onStderr?.(result.stderr);
    return result;
  }

  async writeFile(id: string, path: string, content: string | Uint8Array): Promise<void> {
    this.get(id).files.set(path, typeof content === "string" ? new TextEncoder().encode(content) : content);
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const f = this.get(id).files.get(path);
    if (!f) throw new ProviderError(`readFile ${path}: no such file`, this.name, false);
    return f;
  }

  async destroy(id: string): Promise<void> {
    this.boxes.delete(id);
  }

  async list(): Promise<SandboxInfo[]> {
    return [...this.boxes.values()].map((b) => b.info);
  }

  async getPortUrl(id: string, port: number): Promise<PortUrl> {
    this.get(id);
    if (!this.capabilities.ports) throw new ProviderError(`${this.name}: ports not supported`, this.name, false);
    return { port, url: `http://${id}.mock.local:${port}` };
  }

  async healthCheck(): Promise<boolean> {
    return this.config.healthy ?? true;
  }

  private get(id: string) {
    const b = this.boxes.get(id);
    if (!b) throw new ProviderError(`no such sandbox: ${id}`, this.name, false);
    return b;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
