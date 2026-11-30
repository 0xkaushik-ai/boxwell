import { randomBytes } from "node:crypto";
import type { AuditRecord, Guard, PolicyAction } from "./policy.js";
import { shq, wrapCommand } from "./providers/util.js";
import {
  ProviderError,
  type EgressLogEntry,
  type ExecOptions,
  type ExecResult,
  type FileEntry,
  type PortUrl,
  type ProcessInfo,
  type SandboxInfo,
  type SandboxProvider,
} from "./types.js";

/** Hooks the router passes in so the handle can report usage without a circular import. */
export interface SandboxHooks {
  emit(e:
    | { type: "exec"; provider: string; sandboxId: string; command: string; exitCode: number; durationMs: number }
    | { type: "destroy"; provider: string; sandboxId: string; lifetimeMs: number; estimatedCostUsd?: number }): void;
  onDestroyed(box: Sandbox): void;
  /** Policy + audit log, when the router has one. */
  guard?: Guard;
}

/** Where background-process state lives inside every sandbox. */
const PROC_ROOT = "/tmp/.boxwell/procs";

/**
 * A live sandbox bound to the provider that created it.
 *
 * Process management, file listing and port waiting are implemented here on
 * top of `exec`, using only POSIX sh + coreutils/busybox, so they behave the
 * same on every provider without per-vendor code.
 */
export class Sandbox {
  readonly id: string;
  readonly provider: string;
  readonly createdAt: Date;
  private destroyed = false;

  constructor(
    readonly info: SandboxInfo,
    private readonly impl: SandboxProvider,
    private readonly hooks: SandboxHooks,
  ) {
    this.id = info.id;
    this.provider = info.provider;
    this.createdAt = info.createdAt;
  }

  // --- core ----------------------------------------------------------------

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    return this.guarded("exec", "command", command, async () => {
      const start = Date.now();
      const r = await this.impl.exec(this.id, command, opts);
      this.hooks.emit({ type: "exec", provider: this.provider, sandboxId: this.id, command, exitCode: r.exitCode, durationMs: Date.now() - start });
      return r;
    }, (r) => ({ exitCode: r.exitCode, details: opts?.cwd || opts?.env ? { cwd: opts.cwd, envKeys: opts.env && Object.keys(opts.env) } : undefined }));
  }

  writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const bytes = typeof content === "string" ? Buffer.byteLength(content) : content.length;
    return this.guarded("writeFile", "writeFile", path, () => this.impl.writeFile(this.id, path, content), () => ({ bytes }));
  }

  readFile(path: string): Promise<Uint8Array> {
    return this.guarded("readFile", "readFile", path, () => this.impl.readFile(this.id, path), (b) => ({ bytes: b.length }));
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    await this.guarded("destroy", "destroy", this.id, () => this.impl.destroy(this.id));
    this.destroyed = true;
    this.hooks.onDestroyed(this);
    const lifetimeMs = Date.now() - this.createdAt.getTime();
    const price = this.impl.pricing?.usdPerSecond;
    this.hooks.emit({
      type: "destroy", provider: this.provider, sandboxId: this.id, lifetimeMs,
      estimatedCostUsd: price === undefined ? undefined : (lifetimeMs / 1000) * price,
    });
  }

  // --- files ---------------------------------------------------------------

  /** List the direct children of a directory (hidden files included). */
  async listFiles(dir: string): Promise<FileEntry[]> {
    return this.guarded("listFiles", "listFiles", dir, () => this.listFilesRaw(dir), (l) => ({ details: { entries: l.length } }));
  }

  private async listFilesRaw(dir: string): Promise<FileEntry[]> {
    const script = [
      'cd "$1" || exit 2',
      "for f in * .[!.]* ..?*; do",
      '  [ -e "$f" ] || [ -L "$f" ] || continue',
      '  if [ -L "$f" ]; then t=symlink; elif [ -d "$f" ]; then t=dir; elif [ -f "$f" ]; then t=file; else t=other; fi',
      '  if [ "$t" = file ]; then s=$(wc -c < "$f"); else s=0; fi',
      `  printf '%s\\t%s\\t%s\\n' "$t" "$s" "$f"`,
      "done",
    ].join("\n");
    const r = await this.impl.exec(this.id, `sh -c ${shq(script)} sh ${shq(dir)}`);
    if (r.exitCode !== 0) throw new ProviderError(`listFiles ${dir}: no such directory`, this.provider, false);
    const base = dir.endsWith("/") ? dir : `${dir}/`;
    return r.stdout.split("\n").filter(Boolean).map((line) => {
      const [type, size, ...rest] = line.split("\t");
      const name = rest.join("\t");
      return { name, path: base + name, type: type as FileEntry["type"], size: Number.parseInt(size.trim(), 10) || 0 };
    });
  }

  // --- background processes ------------------------------------------------

  /**
   * Start a long-running command (dev server, watcher, ...) and return immediately.
   * Output is captured to files inside the sandbox; read it with processLogs().
   */
  async startProcess(command: string, opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<ProcessInfo> {
    return this.guarded("startProcess", "command", command, () => this.startProcessRaw(command, opts), (p) => ({ details: { processId: p.id } }));
  }

  private async startProcessRaw(command: string, opts: { cwd?: string; env?: Record<string, string> }): Promise<ProcessInfo> {
    const id = `p${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
    const d = `${PROC_ROOT}/${id}`;
    const inner = `${wrapCommand(command, opts.cwd, opts.env)}; echo $? > ${shq(`${d}/exit`)}`;
    // setsid: own process group, so kill() can stop the whole tree; detached from the exec session.
    const launch = [
      `mkdir -p ${shq(d)}`,
      `printf '%s' ${shq(command)} > ${shq(`${d}/cmd`)}`,
      `setsid sh -c ${shq(inner)} > ${shq(`${d}/out`)} 2> ${shq(`${d}/err`)} < /dev/null &`,
      `echo $! > ${shq(`${d}/pid`)}`,
      "echo $!",
    ].join("\n");
    const r = await this.impl.exec(this.id, launch);
    const pid = Number.parseInt(r.stdout.trim(), 10);
    if (r.exitCode !== 0 || !pid) throw new ProviderError(`startProcess failed: ${r.stderr.trim()}`, this.provider, false);
    return { id, pid, command, running: true };
  }

  /** Status of every background process started in this sandbox. */
  async listProcesses(): Promise<ProcessInfo[]> {
    const script = [
      `[ -d ${PROC_ROOT} ] || exit 0`,
      `for d in ${PROC_ROOT}/*/; do`,
      '  [ -f "$d/pid" ] || continue',
      '  pid=$(cat "$d/pid"); ex=$(cat "$d/exit" 2>/dev/null)',
      '  if kill -0 "$pid" 2>/dev/null && [ -z "$ex" ]; then run=1; else run=0; fi',
      `  printf '%s\\t%s\\t%s\\t%s\\t' "$(basename "$d")" "$pid" "$run" "$ex"`,
      `  head -c 500 "$d/cmd" | tr '\\n\\t' '  '; echo`,
      "done",
    ].join("\n");
    const r = await this.impl.exec(this.id, script);
    return r.stdout.split("\n").filter(Boolean).map((line) => {
      const [id, pid, run, ex, ...cmd] = line.split("\t");
      return {
        id, pid: Number(pid), command: cmd.join("\t"), running: run === "1",
        exitCode: ex === "" || ex === undefined ? undefined : Number(ex),
      };
    });
  }

  async getProcess(processId: string): Promise<ProcessInfo> {
    const p = (await this.listProcesses()).find((x) => x.id === processId);
    if (!p) throw new ProviderError(`no such process: ${processId}`, this.provider, false);
    return p;
  }

  /** Everything the process has written so far. */
  async processLogs(processId: string): Promise<{ stdout: string; stderr: string }> {
    assertProcessId(processId);
    const d = `${PROC_ROOT}/${processId}`;
    const text = async (p: string) => new TextDecoder().decode(await this.impl.readFile(this.id, p));
    const [stdout, stderr] = await Promise.all([text(`${d}/out`), text(`${d}/err`)]).catch(() => {
      throw new ProviderError(`no such process: ${processId}`, this.provider, false);
    });
    return { stdout, stderr };
  }

  /** Stop a background process and its children (SIGTERM, then SIGKILL after `graceSec`). */
  async killProcess(processId: string, graceSec = 2): Promise<void> {
    assertProcessId(processId);
    return this.guarded("killProcess", "killProcess", processId, () => this.killProcessRaw(processId, graceSec));
  }

  private async killProcessRaw(processId: string, graceSec: number): Promise<void> {
    const d = `${PROC_ROOT}/${processId}`;
    const script = [
      `pid=$(cat ${shq(`${d}/pid`)} 2>/dev/null) || exit 3`,
      'kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null',
      `i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt ${Math.max(1, Math.round(graceSec * 10))} ]; do sleep 0.1; i=$((i+1)); done`,
      'kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null',
      "exit 0",
    ].join("\n");
    const r = await this.impl.exec(this.id, script);
    if (r.exitCode === 3) throw new ProviderError(`no such process: ${processId}`, this.provider, false);
  }

  /** Wait until a background process exits. Returns its final status. */
  async waitForProcess(processId: string, opts: { timeoutSec?: number; pollMs?: number } = {}): Promise<ProcessInfo> {
    const deadline = Date.now() + (opts.timeoutSec ?? 60) * 1000;
    for (;;) {
      const p = await this.getProcess(processId);
      if (!p.running) return p;
      if (Date.now() > deadline) throw new ProviderError(`process ${processId} still running after ${opts.timeoutSec ?? 60}s`, this.provider, false);
      await sleep(opts.pollMs ?? 300);
    }
  }

  // --- ports ---------------------------------------------------------------

  /** Wait until something inside the sandbox listens on a TCP port (reads /proc/net/tcp*). */
  async waitForPort(port: number, opts: { timeoutSec?: number } = {}): Promise<void> {
    assertPort(port);
    const hex = port.toString(16).toUpperCase().padStart(4, "0");
    const t = opts.timeoutSec ?? 30;
    // local_address ends in :PORT and state 0A = LISTEN
    const script = `i=0; while [ $i -lt ${t * 5} ]; do ` +
      `grep -qE '^ *[0-9]+: [0-9A-F]+:${hex} [0-9A-F]+:[0-9A-F]+ 0A' /proc/net/tcp /proc/net/tcp6 2>/dev/null && exit 0; ` +
      "sleep 0.2; i=$((i+1)); done; exit 1";
    const r = await this.impl.exec(this.id, script, { timeoutSec: t + 10 });
    if (r.exitCode !== 0) throw new ProviderError(`nothing listening on port ${port} after ${t}s`, this.provider, false);
  }

  /** Public/host URL for a port inside the sandbox (dev servers, previews, APIs). */
  async getPortUrl(port: number): Promise<PortUrl> {
    assertPort(port);
    if (!this.impl.capabilities.ports || !this.impl.getPortUrl) {
      throw new ProviderError(`${this.provider} does not support exposing ports`, this.provider, false);
    }
    return this.guarded("getPortUrl", "exposePort", String(port), () => this.impl.getPortUrl!(this.id, port));
  }

  // --- network -------------------------------------------------------------

  /**
   * Every destination the sandbox tried to reach through its egress proxy, allowed or blocked.
   * Only for sandboxes created with `egress`; empty otherwise.
   */
  async egressLog(): Promise<EgressLogEntry[]> {
    return this.impl.egressLog ? this.impl.egressLog(this.id) : [];
  }

  // --- policy --------------------------------------------------------------

  /** Check the policy, run the operation, and write one audit record (allowed, denied or failed). */
  private async guarded<T>(
    op: string, action: PolicyAction, target: string, fn: () => Promise<T>,
    details?: (r: T) => Partial<AuditRecord>,
  ): Promise<T> {
    const g = this.hooks.guard;
    if (!g) return fn();
    const ctx = { provider: this.provider, sandboxId: this.id };
    const decided = await g.check({ action, target, ...ctx }, op);
    const start = Date.now();
    try {
      const r = await fn();
      g.audit({ op, target, ...ctx, decision: "allow", ...decided, durationMs: Date.now() - start, ...details?.(r) });
      return r;
    } catch (e) {
      g.audit({ op, target, ...ctx, decision: "allow", ...decided, durationMs: Date.now() - start, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }
}

function assertProcessId(id: string): void {
  if (!/^p[a-z0-9]+$/.test(id)) throw new ProviderError(`invalid process id: ${id}`, "boxwell", false);
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProviderError(`invalid port: ${port}`, "boxwell", false);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
