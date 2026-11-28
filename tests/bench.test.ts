import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ensureImage } from "./images.js";
import { latencyHints, percentile, runBenchmark, summarize, toMarkdown } from "../src/bench/bench.js";
import { DockerProvider } from "../src/providers/docker.js";
import { MockProvider, type MockProviderOptions } from "../src/providers/mock.js";
import { Boxwell } from "../src/router.js";

/** A mock whose `echo X` prints X, like a real shell. */
const echoing = (opts: MockProviderOptions = {}) =>
  new MockProvider({ onExec: (cmd) => ({ stdout: `${cmd.replace(/^echo /, "")}\n` }), ...opts });

describe("stats", () => {
  it("nearest-rank percentiles", () => {
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(s, 50)).toBe(5);
    expect(percentile(s, 90)).toBe(9);
    expect(percentile(s, 100)).toBe(10);
    expect(percentile([42], 90)).toBe(42);
    expect(percentile([], 50)).toBeNaN();
  });

  it("summarize sorts input and handles empty", () => {
    expect(summarize([30, 10, 20])).toEqual({ n: 3, min: 10, p50: 20, p90: 30, max: 30, mean: 20 });
    expect(summarize([])).toBeUndefined();
  });
});

describe("runBenchmark (mock providers)", () => {
  it("measures every phase and excludes warm-up runs", async () => {
    const progress: boolean[] = [];
    const report = await runBenchmark([echoing({ name: "m", createLatencyMs: 5 })], {
      iterations: 3, warmup: 2, warmExecs: 2, onProgress: (e) => progress.push(e.warmup),
    });
    expect(progress).toEqual([true, true, false, false, false]);
    const r = report.results[0];
    expect(r).toMatchObject({ provider: "m", iterations: 3, successes: 3, failures: 0, successRate: 1, errors: [] });
    expect(r.createMs!.n).toBe(3);
    expect(r.createMs!.min).toBeGreaterThanOrEqual(4);
    expect(r.warmExecMs!.n).toBe(6); // 3 iterations × 2 warm execs
    expect(r.timeToFirstOutputMs!.p50).toBeGreaterThanOrEqual(r.createMs!.p50);
    for (const k of ["firstExecMs", "fileRoundTripMs", "destroyMs"] as const) expect(r[k]!.n).toBe(3);
    expect(report.config).toMatchObject({ iterations: 3, warmup: 2, warmExecs: 2, fileBytes: 1024, createOptions: { timeoutSec: 300 } });
  });

  it("records failures with messages and never leaks sandboxes", async () => {
    const down = echoing({ name: "down", failCreate: "retryable" });
    let n = 0;
    // Fails the first command of every other run, after the sandbox already exists.
    const flaky = new MockProvider({
      name: "flaky",
      onExec: (cmd) => (cmd === "echo ok" && n++ % 2 === 0 ? { stdout: "garbage", exitCode: 1 } : { stdout: `${cmd.replace(/^echo /, "")}\n` }),
    });
    const report = await runBenchmark([down, flaky], { iterations: 4, warmup: 0 });
    const [d, f] = report.results;
    expect(d).toMatchObject({ successes: 0, failures: 4, successRate: 0 });
    expect(d.createMs).toBeUndefined();
    expect(d.errors[0]).toMatch(/simulated retryable failure/);
    expect(f).toMatchObject({ successes: 2, failures: 2, successRate: 0.5 });
    expect(f.errors[0]).toMatch(/unexpected exec result/);
    expect(flaky.activeCount).toBe(0); // failed iterations were cleaned up
  });

  it("estimates cost when pricing is known", async () => {
    const report = await runBenchmark([echoing({ name: "priced", pricing: { usdPerSecond: 1 } }), echoing({ name: "free" })], { iterations: 2, warmup: 0 });
    expect(report.results[0].estimatedCostUsdPerRun).toBeGreaterThan(0);
    expect(report.results[1].estimatedCostUsdPerRun).toBeUndefined();
  });

  it("renders a markdown table sorted by time to first output", async () => {
    const report = await runBenchmark(
      [echoing({ name: "slow", createLatencyMs: 40 }), echoing({ name: "fast", createLatencyMs: 1 }), echoing({ name: "dead", failCreate: "fatal" })],
      { iterations: 2, warmup: 0 },
    );
    const md = toMarkdown(report);
    const order = md.split("\n").filter((l) => /^\| (slow|fast|dead) /.test(l)).map((l) => l.split("|")[1].trim());
    expect(order).toEqual(["fast", "slow", "dead"]);
    expect(md).toContain("| dead | 0% (0/2) | — |");
    expect(md).toMatch(/\*\*dead errors:\*\* `dead: simulated fatal failure`/);
  });
});

describe("latency hints → router", () => {
  it("benchmark results make the fastest strategy pick correctly from the first call", async () => {
    const report = await runBenchmark(
      [echoing({ name: "slow", createLatencyMs: 30 }), echoing({ name: "fast", createLatencyMs: 1 })],
      { iterations: 2, warmup: 0 },
    );
    const hints = latencyHints(report);
    expect(hints.fast).toBeLessThan(hints.slow);

    const mk = () => [new MockProvider({ name: "slow" }), new MockProvider({ name: "fast" })];
    expect((await new Boxwell({ providers: mk(), strategy: "fastest" }).create()).provider).toBe("slow"); // no data: list order
    expect((await new Boxwell({ providers: mk(), strategy: "fastest", latencyHints: hints }).create()).provider).toBe("fast");
  });
});

const dockerAvailable = (() => {
  try { execSync("docker info", { stdio: "ignore" }); return true; } catch { return false; }
})();

describe.skipIf(!dockerAvailable)("runBenchmark on real Docker", () => {
  it("completes cleanly with 100% success", async () => {
    ensureImage("alpine:3");
    const report = await runBenchmark([new DockerProvider()], { iterations: 2, warmup: 1, warmExecs: 2 });
    const r = report.results[0];
    expect(r).toMatchObject({ provider: "docker", successes: 2, successRate: 1, errors: [] });
    expect(r.createMs!.p50).toBeGreaterThan(0);
  }, 120_000);
});
