import type { CreateOptions, SandboxProvider } from "../types.js";

/** Latency distribution in milliseconds. */
export interface Stats {
  n: number;
  min: number;
  p50: number;
  p90: number;
  max: number;
  mean: number;
}

export interface ProviderBenchResult {
  provider: string;
  iterations: number;
  successes: number;
  failures: number;
  /** successes / iterations, 0..1 */
  successRate: number;
  /** create() until the sandbox ID is returned (cold start). */
  createMs?: Stats;
  /** First command after create — includes any lazy boot the provider does. */
  firstExecMs?: Stats;
  /** Subsequent commands on an already-running sandbox. */
  warmExecMs?: Stats;
  /** write + read back of a small file. */
  fileRoundTripMs?: Stats;
  destroyMs?: Stats;
  /** create → first command output: what a user actually waits for. */
  timeToFirstOutputMs?: Stats;
  /** Mean estimated cost per iteration (pricing × sandbox lifetime), if pricing is known. */
  estimatedCostUsdPerRun?: number;
  /** Up to 5 distinct error messages. */
  errors: string[];
}

export interface BenchReport {
  startedAt: string;
  finishedAt: string;
  config: Required<Pick<BenchOptions, "iterations" | "warmup" | "warmExecs" | "fileBytes">> & { createOptions: CreateOptions };
  environment: { node: string; platform: string };
  results: ProviderBenchResult[];
}

export interface BenchOptions {
  /** Measured iterations per provider. Default 5. */
  iterations?: number;
  /** Unmeasured iterations first (image pulls, connection setup). Default 1. */
  warmup?: number;
  /** Warm commands per iteration. Default 3. */
  warmExecs?: number;
  /** Size of the file round-trip payload. Default 1024. */
  fileBytes?: number;
  /** Passed to every create(). A short timeout is applied by default as a leak guard. */
  createOptions?: CreateOptions;
  /** Progress callback (e.g. to print a dot per iteration). */
  onProgress?: (e: { provider: string; iteration: number; warmup: boolean; ok: boolean; error?: string }) => void;
}

/** Nearest-rank percentile on a sorted array. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function summarize(samples: number[]): Stats | undefined {
  if (!samples.length) return undefined;
  const s = [...samples].sort((a, b) => a - b);
  const round = (x: number) => Math.round(x * 10) / 10;
  return {
    n: s.length,
    min: round(s[0]),
    p50: round(percentile(s, 50)),
    p90: round(percentile(s, 90)),
    max: round(s[s.length - 1]),
    mean: round(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

const now = () => performance.now();

/**
 * Benchmark providers directly (not through the router, so fallback can't mask
 * a slow or failing provider). Providers are run one after another so they
 * don't compete for the same local CPU / network.
 */
export async function runBenchmark(providers: SandboxProvider[], opts: BenchOptions = {}): Promise<BenchReport> {
  const iterations = opts.iterations ?? 5;
  const warmup = opts.warmup ?? 1;
  const warmExecs = opts.warmExecs ?? 3;
  const fileBytes = opts.fileBytes ?? 1024;
  const createOptions: CreateOptions = { timeoutSec: 300, ...opts.createOptions };
  const startedAt = new Date().toISOString();
  const payload = "x".repeat(fileBytes);

  const results: ProviderBenchResult[] = [];
  for (const p of providers) {
    const m = { create: [] as number[], first: [] as number[], warm: [] as number[], file: [] as number[], destroy: [] as number[], ttfo: [] as number[], cost: [] as number[] };
    const errors = new Set<string>();
    let successes = 0;

    for (let i = 0; i < warmup + iterations; i++) {
      const measured = i >= warmup;
      let id: string | undefined;
      const sample = { create: 0, first: 0, warm: [] as number[], file: 0, ttfo: 0 };
      let created = 0;
      try {
        let t = now();
        id = (await p.create(createOptions)).id;
        created = now();
        sample.create = created - t;

        t = now();
        const r = await p.exec(id, "echo ok");
        sample.first = now() - t;
        sample.ttfo = now() - (created - sample.create);
        if (r.exitCode !== 0 || r.stdout.trim() !== "ok") throw new Error(`unexpected exec result: exit ${r.exitCode}, stdout ${JSON.stringify(r.stdout.slice(0, 50))}`);

        for (let k = 0; k < warmExecs; k++) {
          t = now();
          const w = await p.exec(id, `echo ${k}`);
          sample.warm.push(now() - t);
          if (w.stdout.trim() !== String(k)) throw new Error("unexpected warm exec output");
        }

        t = now();
        await p.writeFile(id, "/tmp/boxwell-bench.txt", payload);
        const back = await p.readFile(id, "/tmp/boxwell-bench.txt");
        sample.file = now() - t;
        if (back.length !== fileBytes) throw new Error(`file round-trip returned ${back.length} bytes, expected ${fileBytes}`);

        t = now();
        await p.destroy(id);
        const destroyMs = now() - t;
        id = undefined;

        if (measured) {
          successes++;
          m.create.push(sample.create);
          m.first.push(sample.first);
          m.warm.push(...sample.warm);
          m.file.push(sample.file);
          m.destroy.push(destroyMs);
          m.ttfo.push(sample.ttfo);
          if (p.pricing) m.cost.push(((now() - created + sample.create) / 1000) * p.pricing.usdPerSecond);
        }
        opts.onProgress?.({ provider: p.name, iteration: i, warmup: !measured, ok: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (measured && errors.size < 5) errors.add(msg);
        opts.onProgress?.({ provider: p.name, iteration: i, warmup: !measured, ok: false, error: msg });
      } finally {
        if (id) await p.destroy(id).catch(() => {}); // never leak a sandbox from a failed iteration
      }
    }

    results.push({
      provider: p.name,
      iterations,
      successes,
      failures: iterations - successes,
      successRate: iterations ? successes / iterations : 0,
      createMs: summarize(m.create),
      firstExecMs: summarize(m.first),
      warmExecMs: summarize(m.warm),
      fileRoundTripMs: summarize(m.file),
      destroyMs: summarize(m.destroy),
      timeToFirstOutputMs: summarize(m.ttfo),
      estimatedCostUsdPerRun: m.cost.length ? m.cost.reduce((a, b) => a + b, 0) / m.cost.length : undefined,
      errors: [...errors],
    });
  }

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    config: { iterations, warmup, warmExecs, fileBytes, createOptions },
    environment: { node: process.version, platform: `${process.platform}-${process.arch}` },
    results,
  };
}

/** Markdown table for READMEs / PRs / the future leaderboard. Fastest time-to-first-output first. */
export function toMarkdown(report: BenchReport): string {
  const f = (s?: Stats) => (s ? `${s.p50} / ${s.p90}` : "—");
  const rows = [...report.results].sort((a, b) => (a.timeToFirstOutputMs?.p50 ?? Infinity) - (b.timeToFirstOutputMs?.p50 ?? Infinity));
  return [
    `Boxwell benchmark — ${report.finishedAt} — ${report.config.iterations} iterations/provider (${report.environment.platform}, node ${report.environment.node})`,
    "",
    "Times in ms, **p50 / p90**.",
    "",
    "| Provider | Success | Time to first output | Create | First exec | Warm exec | File round-trip | Destroy | Est. $/run |",
    "|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) =>
      `| ${r.provider} | ${Math.round(r.successRate * 100)}% (${r.successes}/${r.iterations}) | ${f(r.timeToFirstOutputMs)} | ${f(r.createMs)} | ${f(r.firstExecMs)} | ` +
      `${f(r.warmExecMs)} | ${f(r.fileRoundTripMs)} | ${f(r.destroyMs)} | ${r.estimatedCostUsdPerRun === undefined ? "—" : `$${r.estimatedCostUsdPerRun.toFixed(6)}`} |`),
    ...rows.filter((r) => r.errors.length).map((r) => `\n**${r.provider} errors:** ${r.errors.map((e) => `\`${e}\``).join("; ")}`),
  ].join("\n");
}

/** Turn a report into `latencyHints` for the router's "fastest" strategy. */
export function latencyHints(report: BenchReport): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of report.results) if (r.createMs) out[r.provider] = r.createMs.p50;
  return out;
}
