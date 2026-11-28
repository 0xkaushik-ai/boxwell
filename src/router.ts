import {
  ProviderError,
  type CreateOptions,
  type ExecOptions,
  type ExecResult,
  type Requirements,
  type SandboxInfo,
  type SandboxProvider,
} from "./types.js";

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

/** A live sandbox bound to the provider that created it. */
export class Sandbox {
  readonly id: string;
  readonly provider: string;
  readonly createdAt: Date;
  private destroyed = false;

  constructor(
    readonly info: SandboxInfo,
    private readonly impl: SandboxProvider,
    private readonly router: Boxwell,
  ) {
    this.id = info.id;
    this.provider = info.provider;
    this.createdAt = info.createdAt;
  }

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    const start = Date.now();
    const r = await this.impl.exec(this.id, command, opts);
    this.router.emit({ type: "exec", provider: this.provider, sandboxId: this.id, command, exitCode: r.exitCode, durationMs: Date.now() - start });
    return r;
  }

  writeFile(path: string, content: string | Uint8Array): Promise<void> {
    return this.impl.writeFile(this.id, path, content);
  }

  async readFile(path: string): Promise<Uint8Array> {
    return this.impl.readFile(this.id, path);
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    await this.impl.destroy(this.id);
    this.destroyed = true;
    this.router.onDestroyed(this);
    const lifetimeMs = Date.now() - this.createdAt.getTime();
    const price = this.impl.pricing?.usdPerSecond;
    this.router.emit({
      type: "destroy", provider: this.provider, sandboxId: this.id, lifetimeMs,
      estimatedCostUsd: price === undefined ? undefined : (lifetimeMs / 1000) * price,
    });
  }
}

/** The router: one API in front of many sandbox providers. */
export class Boxwell {
  private readonly providers: SandboxProvider[];
  private readonly strategy: Strategy;
  private readonly fallback: boolean;
  private readonly cooldownMs: number;
  private readonly onEvent?: (e: BoxwellEvent) => void;
  private readonly stats = new Map<string, { creates: number; failures: number; totalCreateMs: number; coolingDownUntil?: number }>();
  private readonly live = new Set<Sandbox>();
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
  }

  /** Create a sandbox on the best available provider, falling back on retryable errors. */
  async create(opts: RouteOptions = {}): Promise<Sandbox> {
    const { provider, requires, ...createOpts } = opts;
    const candidates = this.candidates(provider, requires);
    if (!candidates.length) {
      throw new RoutingError(`no provider matches ${JSON.stringify({ provider, requires })}`, []);
    }

    const attempts: { provider: string; error: string }[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      const s = this.stats.get(p.name)!;
      const start = Date.now();
      try {
        const info = await p.create(createOpts);
        const durationMs = Date.now() - start;
        s.creates++;
        s.totalCreateMs += durationMs;
        s.coolingDownUntil = undefined;
        this.emit({ type: "create", provider: p.name, sandboxId: info.id, durationMs, attempt: i + 1 });
        const box = new Sandbox(info, p, this);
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

  /** Run every provider's health check in parallel. */
  async health(): Promise<Record<string, boolean>> {
    const results = await Promise.all(this.providers.map((p) => p.healthCheck().catch(() => false)));
    return Object.fromEntries(this.providers.map((p, i) => [p.name, results[i]]));
  }

  // --- internals (package-private) -----------------------------------------

  /** @internal */
  emit(e: BoxwellEvent): void {
    try { this.onEvent?.(e); } catch { /* a broken logger must never break routing */ }
  }

  /** @internal */
  onDestroyed(box: Sandbox): void {
    this.live.delete(box);
  }

  private candidates(provider?: string, requires: Requirements = {}): SandboxProvider[] {
    let list = this.providers.filter((p) =>
      (!provider || p.name === provider) &&
      Object.entries(requires).every(([k, v]) => !v || p.capabilities[k as keyof Requirements]),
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
        // Unmeasured providers score 0 so each gets tried (and measured) once.
        return stableSort(list, (p) => {
          const s = this.stats.get(p.name)!;
          return s.creates ? s.totalCreateMs / s.creates : 0;
        });
    }
  }
}

function stableSort<T>(list: T[], key: (x: T) => number): T[] {
  return list.map((x, i) => ({ x, i, k: key(x) })).sort((a, b) => a.k - b.k || a.i - b.i).map((e) => e.x);
}
