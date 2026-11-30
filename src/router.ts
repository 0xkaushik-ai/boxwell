import { normalizeEgressAllow } from "./egress.js";
import { Guard, type Approver, type AuditSink, type PolicyConfig } from "./policy.js";
import { Sandbox } from "./sandbox.js";
import {
  ProviderError,
  isolationAtLeast,
  type Capabilities,
  type CreateOptions,
  type Isolation,
  type PresetMap,
  type Requirements,
  type SandboxInfo,
  type SandboxProvider,
} from "./types.js";

export { Sandbox } from "./sandbox.js";

/**
 * - "priority":    try providers in the order given (default)
 * - "fastest":     lowest observed average create latency first
 * - "cheapest":    lowest pricing.usdPerSecond first (unpriced go last)
 * - "round-robin": rotate the starting provider on every create
 */
export type Strategy = "priority" | "fastest" | "cheapest" | "round-robin";

export type BoxwellEvent =
  | { type: "create"; provider: string; sandboxId: string; durationMs: number; attempt: number }
  | { type: "create_failed"; provider: string; durationMs: number; attempt: number; error: string; retryable: boolean }
  | { type: "exec"; provider: string; sandboxId: string; command: string; exitCode: number; durationMs: number }
  | { type: "destroy"; provider: string; sandboxId: string; lifetimeMs: number; estimatedCostUsd?: number };

export interface BoxwellOptions {
  providers: SandboxProvider[];
  strategy?: Strategy;
  /** Try the next provider when create() fails with a retryable error. Default true. */
  fallback?: boolean;
  /** How long a provider is skipped after a retryable failure. Default 30s. 0 disables. */
  cooldownMs?: number;
  /** Receives every routing/usage event. */
  onEvent?: (e: BoxwellEvent) => void;
  /**
   * Prior create latency (ms) per provider, e.g. from a benchmark (`latencyHints(report)`).
   * Counts as one observed sample for the "fastest" strategy, so routing is good from the first call.
   */
  latencyHints?: Record<string, number>;
  /** Security policy: isolation floor, network and lifetime limits, rules for commands/files/ports. */
  policy?: PolicyConfig;
  /** Called for requests the policy marks "ask". Without one, those requests are denied. */
  approve?: Approver;
  /** Receives one record per operation (allowed or denied), e.g. `jsonlAuditLog("audit.jsonl")`. */
  audit?: AuditSink | AuditSink[];
}

export interface RouteOptions extends CreateOptions {
  /** Force a specific provider (still subject to requirements). */
  provider?: string;
  /** Only route to providers with these capabilities. */
  requires?: Requirements;
}

export interface ProviderStats {
  creates: number;
  failures: number;
  avgCreateMs?: number;
  coolingDownUntil?: number;
}

/** Thrown when no provider could create the sandbox. */
export class RoutingError extends Error {
  constructor(message: string, readonly attempts: { provider: string; error: string }[]) {
    super(message);
    this.name = "RoutingError";
  }
}

/** The router: one API in front of many sandbox providers. */
export class Boxwell {
  private readonly providers: SandboxProvider[];
  private readonly strategy: Strategy;
  private readonly fallback: boolean;
  private readonly cooldownMs: number;
  private readonly onEvent?: (e: BoxwellEvent) => void;
  private readonly latencyHints: Record<string, number>;
  private readonly stats = new Map<string, { creates: number; failures: number; totalCreateMs: number; coolingDownUntil?: number }>();
  private readonly live = new Set<Sandbox>();
  private readonly guard?: Guard;
  private rr = 0;

  constructor(opts: BoxwellOptions) {
    if (!opts.providers.length) throw new Error("Boxwell needs at least one provider");
    const names = new Set<string>();
    for (const p of opts.providers) {
      if (names.has(p.name)) throw new Error(`duplicate provider name: ${p.name}`);
      names.add(p.name);
      this.stats.set(p.name, { creates: 0, failures: 0, totalCreateMs: 0 });
    }
    this.providers = opts.providers;
    this.strategy = opts.strategy ?? "priority";
    this.fallback = opts.fallback ?? true;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.onEvent = opts.onEvent;
    this.latencyHints = opts.latencyHints ?? {};
    if (opts.policy || opts.approve || opts.audit) {
      this.guard = new Guard(opts.policy, opts.approve, opts.audit === undefined ? [] : [opts.audit].flat());
    }
  }

  /** Create a sandbox on the best available provider, falling back on retryable errors. */
  async create(opts: RouteOptions = {}): Promise<Sandbox> {
    const { provider, ...createOpts } = opts;
    // Asking for ports implies the provider must be able to expose them.
    const requires: Requirements = { ...opts.requires, ...(opts.ports?.length ? { ports: true } : {}) };
    delete (createOpts as RouteOptions).requires;
    const { preset } = createOpts;
    if (preset && createOpts.image) {
      throw new RoutingError(`pass either image (provider-specific) or preset (portable), not both`, []);
    }
    if (createOpts.egress) {
      if (createOpts.internet) throw new RoutingError("pass either internet: true (unrestricted) or egress (allowlist), not both", []);
      createOpts.egress = { allow: normalizeEgressAllow(createOpts.egress.allow) };
      requires.egressAllowlist = true;
    }
    const target = createOpts.image ?? (preset ? `preset:${preset}` : "default");
    let decided: Awaited<ReturnType<Guard["checkCreate"]>>["decided"] | undefined;
    if (this.guard) {
      const r = await this.guard.checkCreate({
        target, internet: createOpts.internet, egress: createOpts.egress?.allow, timeoutSec: createOpts.timeoutSec, isolation: requires.isolation,
      });
      if (r.isolation) requires.isolation = r.isolation;
      if (r.timeoutSec) createOpts.timeoutSec = r.timeoutSec;
      decided = r.decided;
    }
    const auditCreate = (extra: { provider?: string; sandboxId?: string; error?: string; durationMs: number }) => this.guard?.audit({
      op: "create", target, decision: "allow", ...decided!, ...extra,
      details: {
        isolation: extra.provider ? this.capabilitiesOf(extra.provider)?.isolation : requires.isolation,
        internet: !!createOpts.internet, egress: createOpts.egress?.allow, timeoutSec: createOpts.timeoutSec, ports: createOpts.ports,
      },
    });
    const started = Date.now();
    try {
      const box = await this.route(provider, requires, createOpts);
      auditCreate({ provider: box.provider, sandboxId: box.id, durationMs: Date.now() - started });
      return box;
    } catch (e) {
      auditCreate({ error: e instanceof Error ? e.message : String(e), durationMs: Date.now() - started });
      throw e;
    }
  }

  private async route(provider: string | undefined, requires: Requirements, createOpts: CreateOptions): Promise<Sandbox> {
    const { preset } = createOpts;
    const candidates = this.candidates(provider, requires).filter((p) => !preset || supportsPreset(p.presets, preset));
    if (!candidates.length) {
      throw new RoutingError(`no provider matches ${JSON.stringify({ provider, requires, preset })}`, []);
    }

    const attempts: { provider: string; error: string }[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      const s = this.stats.get(p.name)!;
      const start = Date.now();
      try {
        const info = await p.create(preset ? resolvePreset(p, createOpts) : createOpts);
        const durationMs = Date.now() - start;
        s.creates++;
        s.totalCreateMs += durationMs;
        s.coolingDownUntil = undefined;
        this.emit({ type: "create", provider: p.name, sandboxId: info.id, durationMs, attempt: i + 1 });
        const box = new Sandbox(info, p, this.hooks);
        this.live.add(box);
        return box;
      } catch (e) {
        const durationMs = Date.now() - start;
        const retryable = e instanceof ProviderError ? e.retryable : false;
        const msg = e instanceof Error ? e.message : String(e);
        s.failures++;
        if (retryable && this.cooldownMs > 0) s.coolingDownUntil = Date.now() + this.cooldownMs;
        attempts.push({ provider: p.name, error: msg });
        this.emit({ type: "create_failed", provider: p.name, durationMs, attempt: i + 1, error: msg, retryable });
        // A non-retryable error (bad image, invalid options) would fail everywhere: stop.
        if (!retryable || !this.fallback) throw e;
      }
    }
    throw new RoutingError(`all providers failed: ${attempts.map((a) => `${a.provider} (${a.error})`).join("; ")}`, attempts);
  }

  /**
   * Re-attach to an existing sandbox (e.g. created by another process or before a restart).
   * Not tracked by destroyAll(): you own its lifetime.
   */
  async connect(providerName: string, sandboxId: string): Promise<Sandbox> {
    const p = this.providers.find((x) => x.name === providerName);
    if (!p) throw new RoutingError(`unknown provider: ${providerName}`, []);
    const info = (await p.list()).find((x) => x.id === sandboxId);
    if (!info) throw new ProviderError(`no live Boxwell sandbox ${sandboxId} on ${providerName}`, providerName, false);
    return new Sandbox(info, p, this.hooks);
  }

  /** Live Boxwell sandboxes across all providers. A failing provider is reported, not fatal. */
  async list(): Promise<{ sandboxes: SandboxInfo[]; errors: { provider: string; error: string }[] }> {
    const results = await Promise.allSettled(this.providers.map((p) => p.list()));
    const sandboxes: SandboxInfo[] = [];
    const errors: { provider: string; error: string }[] = [];
    results.forEach((r, i) => {
      if (r.status === "fulfilled") sandboxes.push(...r.value);
      else errors.push({ provider: this.providers[i].name, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    });
    return { sandboxes, errors };
  }

  /** Destroy every sandbox this router created and has not destroyed yet. */
  async destroyAll(): Promise<void> {
    await Promise.allSettled([...this.live].map((b) => b.destroy()));
  }

  /** Per-provider counters, useful for dashboards and debugging. */
  getStats(): Record<string, ProviderStats> {
    const out: Record<string, ProviderStats> = {};
    for (const [name, s] of this.stats) {
      out[name] = {
        creates: s.creates,
        failures: s.failures,
        avgCreateMs: s.creates ? s.totalCreateMs / s.creates : undefined,
        coolingDownUntil: s.coolingDownUntil && s.coolingDownUntil > Date.now() ? s.coolingDownUntil : undefined,
      };
    }
    return out;
  }

  /** Capabilities of a configured provider (e.g. to report its isolation level), or undefined. */
  capabilitiesOf(provider: string): Capabilities | undefined {
    return this.providers.find((p) => p.name === provider)?.capabilities;
  }

  /** Run every provider's health check in parallel. */
  async health(): Promise<Record<string, boolean>> {
    const results = await Promise.all(this.providers.map((p) => p.healthCheck().catch(() => false)));
    return Object.fromEntries(this.providers.map((p, i) => [p.name, results[i]]));
  }

  // --- internals -----------------------------------------------------------

  private emit(e: BoxwellEvent): void {
    try { this.onEvent?.(e); } catch { /* a broken logger must never break routing */ }
  }

  private get hooks() {
    return {
      emit: (e: BoxwellEvent) => this.emit(e),
      onDestroyed: (box: Sandbox) => { this.live.delete(box); },
      guard: this.guard,
    };
  }

  private candidates(provider?: string, requires: Requirements = {}): SandboxProvider[] {
    let list = this.providers.filter((p) =>
      (!provider || p.name === provider) &&
      Object.entries(requires).every(([k, v]) =>
        !v || (k === "isolation" ? isolationAtLeast(p.capabilities.isolation, v as Isolation) : p.capabilities[k as keyof Capabilities])),
    );
    if (!list.length) return [];

    // Providers cooling down go to the back, but are still tried as a last resort.
    const now = Date.now();
    const cooling = (p: SandboxProvider) => (this.stats.get(p.name)!.coolingDownUntil ?? 0) > now;

    list = this.order(list);
    return [...list.filter((p) => !cooling(p)), ...list.filter(cooling)];
  }

  private order(list: SandboxProvider[]): SandboxProvider[] {
    switch (this.strategy) {
      case "priority":
        return list;
      case "round-robin": {
        const k = this.rr++ % list.length;
        return [...list.slice(k), ...list.slice(0, k)];
      }
      case "cheapest":
        return stableSort(list, (p) => p.pricing?.usdPerSecond ?? Infinity);
      case "fastest":
        // Hint = one prior sample. Providers with no data at all score 0 so each gets tried (and measured) once.
        return stableSort(list, (p) => {
          const s = this.stats.get(p.name)!;
          const hint = this.latencyHints[p.name];
          const n = s.creates + (hint === undefined ? 0 : 1);
          return n ? (s.totalCreateMs + (hint ?? 0)) / n : 0;
        });
    }
  }
}

function stableSort<T>(list: T[], key: (x: T) => number): T[] {
  return list.map((x, i) => ({ x, i, k: key(x) })).sort((a, b) => a.k - b.k || a.i - b.i).map((e) => e.x);
}

function supportsPreset(map: PresetMap | undefined, preset: string): boolean {
  return !!map && Object.prototype.hasOwnProperty.call(map, preset);
}

/** Replace `preset` with this provider's image for it (null = provider default, so no image). */
function resolvePreset(p: SandboxProvider, opts: CreateOptions): CreateOptions {
  const { preset, ...rest } = opts;
  const image = p.presets![preset!];
  return image === null || image === undefined ? rest : { ...rest, image };
}
