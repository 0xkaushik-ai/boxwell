import { randomUUID } from "node:crypto";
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
import { dirname, errorMessage, errorName, isNetworkError, loadSdk, shq, toBytes, wrapCommand } from "./util.js";

/** The subset of `@daytonaio/sdk` this adapter uses (lets tests inject a fake). */
export interface DaytonaSandboxLike {
  id: string;
  labels: Record<string, string>;
  createdAt?: string;
  getPreviewLink(port: number): Promise<{ url: string; token: string }>;
  process: {
    executeCommand(command: string, cwd?: string, env?: Record<string, string>, timeout?: number): Promise<{ exitCode: number; result: string }>;
    createSession(sessionId: string): Promise<void>;
    executeSessionCommand(sessionId: string, req: { command: string; runAsync?: boolean }, timeout?: number):
      Promise<{ cmdId: string; exitCode?: number; stdout?: string; stderr?: string; output?: string }>;
    getSessionCommandLogs(sessionId: string, cmdId: string, onStdout: (c: string) => void, onStderr: (c: string) => void): Promise<void>;
    getSessionCommand(sessionId: string, cmdId: string): Promise<{ exitCode?: number }>;
    deleteSession(sessionId: string): Promise<void>;
  };
  fs: {
    uploadFile(file: Buffer, remotePath: string): Promise<void>;
    downloadFile(remotePath: string): Promise<Buffer>;
  };
  delete(): Promise<void>;
}

export interface DaytonaClientLike {
  create(params: Record<string, unknown>): Promise<DaytonaSandboxLike>;
  get(id: string): Promise<DaytonaSandboxLike>;
  list(query?: { labels?: Record<string, string>; limit?: number }): AsyncIterableIterator<DaytonaSandboxLike>;
}

export interface DaytonaProviderOptions {
  /** Defaults to the DAYTONA_API_KEY env var. */
  apiKey?: string;
  apiUrl?: string;
  /** Region, e.g. "us" / "eu". Defaults to DAYTONA_TARGET or the org default. */
  target?: string;
  /** Snapshot used when CreateOptions.image is omitted (Daytona's default snapshot if unset). */
  defaultSnapshot?: string;
  pricing?: Pricing;
  /** Override or add preset → template/image mappings (merged over DAYTONA_PRESETS). */
  presets?: PresetMap;
  /** Inject a client (tests). Default: `new Daytona(...)` from "@daytonaio/sdk". */
  client?: DaytonaClientLike;
}

/** Daytona's default snapshot ships python3/pip and node/npm. ⚠️ Unverified live — checked by tests/cloud-live.test.ts once a key is set. */
export const DAYTONA_PRESETS: Readonly<PresetMap> = { base: null, python: null, node: null };

/** Tag stored on every sandbox Boxwell creates, so list() returns only ours. */
const TAG_KEY = "boxwell";
const stripTag = (m?: Record<string, string>) => {
  const { [TAG_KEY]: _tag, ...rest } = m ?? {};
  return rest;
};

const RETRYABLE = new Set([
  "DaytonaRateLimitError", "DaytonaTimeoutError", "DaytonaInternalServerError", "DaytonaBadGatewayError",
  "DaytonaServiceUnavailableError", "DaytonaConnectionError", "DaytonaConnectionTimeoutError",
  "DaytonaQueueTimeoutError", "DaytonaSpotEvictedError", "DaytonaAuthenticationError", "DaytonaForbiddenError",
]);

/** Daytona adapter. Requires `npm install @daytonaio/sdk`. */
export class DaytonaProvider implements SandboxProvider {
  readonly name = "daytona";
  readonly capabilities: Capabilities = { persist: true, gpu: false, internet: true, ports: true, isolation: "container" };
  readonly pricing?: Pricing;
  readonly presets: PresetMap;

  private readonly opts: DaytonaProviderOptions;
  private client?: DaytonaClientLike;
  private readonly boxes = new Map<string, DaytonaSandboxLike>();

  constructor(opts: DaytonaProviderOptions = {}) {
    this.opts = { ...opts, apiKey: opts.apiKey ?? process.env.DAYTONA_API_KEY };
    this.pricing = opts.pricing;
    this.presets = { ...DAYTONA_PRESETS, ...opts.presets };
    this.client = opts.client;
  }

  async create(opts: CreateOptions = {}): Promise<SandboxInfo> {
    // Fail closed: never turn an allowlist into unrestricted internet.
    if (opts.egress) throw new ProviderError(`${this.name}: egress allowlists are not supported`, this.name, false);
    const client = await this.load();
    const base: Record<string, unknown> = {
      envVars: opts.env,
      labels: { ...opts.metadata, [TAG_KEY]: "1" },
      networkBlockAll: !(opts.internet ?? false),
      ephemeral: true, // deleted as soon as it stops
      ttlMinutes: opts.timeoutSec ? Math.max(1, Math.ceil(opts.timeoutSec / 60)) : undefined,
    };
    const params = opts.image
      ? {
          ...base,
          image: opts.image,
          resources: opts.resources && {
            cpu: opts.resources.cpu,
            memory: opts.resources.memoryMb ? Math.ceil(opts.resources.memoryMb / 1024) : undefined, // GiB
          },
        }
      : { ...base, snapshot: this.opts.defaultSnapshot };
    try {
      const sbx = await client.create(params);
      this.boxes.set(sbx.id, sbx);
      return { id: sbx.id, provider: this.name, createdAt: new Date(), metadata: opts.metadata };
    } catch (e) {
      throw this.toError("create", e);
    }
  }

  async exec(id: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const sbx = await this.get(id);
    const full = wrapCommand(command, opts.cwd, opts.env);
    // A fresh session per exec keeps calls isolated (no cwd/env leaking between them)
    // and gives us separate stdout/stderr, unlike executeCommand().
    const session = `boxwell-${randomUUID()}`;
    const start = Date.now();
    try {
      await sbx.process.createSession(session);
      const streaming = Boolean(opts.onStdout || opts.onStderr);

      if (!streaming) {
        const r = await sbx.process.executeSessionCommand(session, { command: full, runAsync: false }, opts.timeoutSec);
        return { stdout: r.stdout ?? r.output ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode ?? -1, durationMs: Date.now() - start };
      }

      const { cmdId } = await sbx.process.executeSessionCommand(session, { command: full, runAsync: true });
      let stdout = "";
      let stderr = "";
      const follow = sbx.process.getSessionCommandLogs(
        session, cmdId,
        (c) => { stdout += c; opts.onStdout?.(c); },
        (c) => { stderr += c; opts.onStderr?.(c); },
      );
      const timedOut = opts.timeoutSec
        ? await Promise.race([follow.then(() => false), sleep(opts.timeoutSec * 1000).then(() => true)])
        : (await follow, false);
      if (timedOut) return { stdout, stderr, exitCode: 124, durationMs: Date.now() - start };

      const cmd = await sbx.process.getSessionCommand(session, cmdId);
      return { stdout, stderr, exitCode: cmd.exitCode ?? -1, durationMs: Date.now() - start };
    } catch (e) {
      if (/Timeout/.test(errorName(e)) && opts.timeoutSec) {
        return { stdout: "", stderr: errorMessage(e), exitCode: 124, durationMs: Date.now() - start };
      }
      throw this.toError("exec", e);
    } finally {
      // Deleting the session also kills a command that is still running after a timeout.
      sbx.process.deleteSession(session).catch(() => {});
    }
  }

  async writeFile(id: string, path: string, content: string | Uint8Array): Promise<void> {
    const sbx = await this.get(id);
    try {
      await sbx.process.executeCommand(`mkdir -p ${shq(dirname(path))}`);
      await sbx.fs.uploadFile(Buffer.from(toBytes(content)), path);
    } catch (e) {
      throw this.toError(`writeFile ${path}`, e);
    }
  }

  async readFile(id: string, path: string): Promise<Uint8Array> {
    const sbx = await this.get(id);
    try {
      return new Uint8Array(await sbx.fs.downloadFile(path));
    } catch (e) {
      throw this.toError(`readFile ${path}`, e);
    }
  }

  async destroy(id: string): Promise<void> {
    try {
      const sbx = await this.get(id);
      await sbx.delete();
    } catch (e) {
      const cause = e instanceof ProviderError ? e.cause : e;
      if (!/NotFound|Gone/.test(errorName(cause))) throw e instanceof ProviderError ? e : this.toError("destroy", e);
    } finally {
      this.boxes.delete(id);
    }
  }

  async list(): Promise<SandboxInfo[]> {
    const client = await this.load();
    try {
      const out: SandboxInfo[] = [];
      for await (const s of client.list({ labels: { [TAG_KEY]: "1" } })) {
        out.push({ id: s.id, provider: this.name, createdAt: s.createdAt ? new Date(s.createdAt) : new Date(0), metadata: stripTag(s.labels) });
      }
      return out;
    } catch (e) {
      throw this.toError("list", e);
    }
  }

  async getPortUrl(id: string, port: number): Promise<PortUrl> {
    const sbx = await this.get(id);
    try {
      const link = await sbx.getPreviewLink(port);
      return { port, url: link.url, headers: link.token ? { "X-Daytona-Preview-Token": link.token } : undefined };
    } catch (e) {
      throw this.toError(`getPortUrl ${port}`, e);
    }
  }

  async healthCheck(): Promise<boolean> {
    if (!this.opts.apiKey && !this.client) return false;
    try {
      const client = await this.load();
      await client.list({ limit: 1 }).next();
      return true;
    } catch {
      return false;
    }
  }

  // --- internals -----------------------------------------------------------

  private async load(): Promise<DaytonaClientLike> {
    if (!this.client) {
      const sdk = await loadSdk<{ Daytona: new (cfg: Record<string, unknown>) => DaytonaClientLike }>("@daytonaio/sdk", this.name);
      try {
        this.client = new sdk.Daytona({ apiKey: this.opts.apiKey, apiUrl: this.opts.apiUrl, target: this.opts.target });
      } catch (e) {
        throw this.toError("init", e);
      }
    }
    return this.client;
  }

  private async get(id: string): Promise<DaytonaSandboxLike> {
    const cached = this.boxes.get(id);
    if (cached) return cached;
    const client = await this.load();
    try {
      const sbx = await client.get(id);
      this.boxes.set(id, sbx);
      return sbx;
    } catch (e) {
      throw this.toError(`get ${id}`, e);
    }
  }

  private toError(context: string, e: unknown): ProviderError {
    const name = errorName(e);
    const retryable = RETRYABLE.has(name) || isNetworkError(e);
    return new ProviderError(`${context}: ${name ? `${name}: ` : ""}${errorMessage(e)}`, this.name, retryable, e);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
