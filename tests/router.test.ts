import { describe, expect, it } from "vitest";
import { Boxwell, RoutingError, type BoxwellEvent } from "../src/router.js";
import { MockProvider } from "../src/providers/mock.js";
import { ProviderError } from "../src/types.js";

const setup = (providers: MockProvider[], opts: Partial<ConstructorParameters<typeof Boxwell>[0]> = {}) => {
  const events: BoxwellEvent[] = [];
  const bw = new Boxwell({ providers, onEvent: (e) => events.push(e), ...opts });
  return { bw, events };
};

describe("Boxwell router", () => {
  it("rejects empty and duplicate provider lists", () => {
    expect(() => new Boxwell({ providers: [] })).toThrow();
    expect(() => new Boxwell({ providers: [new MockProvider({ name: "a" }), new MockProvider({ name: "a" })] })).toThrow(/duplicate/);
  });

  it("routes to first provider with priority strategy and exposes a sandbox handle", async () => {
    const { bw } = setup([new MockProvider({ name: "a" }), new MockProvider({ name: "b" })]);
    const box = await bw.create();
    expect(box.provider).toBe("a");
    expect((await box.exec("hi")).stdout).toBe("hi");
    await box.writeFile("/x.txt", "data");
    expect(await box.readText("/x.txt")).toBe("data");
  });

  it("falls back on retryable failure and emits events", async () => {
    const a = new MockProvider({ name: "a", failCreate: "retryable" });
    const { bw, events } = setup([a, new MockProvider({ name: "b" })]);
    const box = await bw.create();
    expect(box.provider).toBe("b");
    expect(events.map((e) => e.type)).toEqual(["create_failed", "create"]);
    expect(events[1]).toMatchObject({ provider: "b", attempt: 2 });
  });

  it("does not fall back on fatal errors", async () => {
    const b = new MockProvider({ name: "b" });
    const { bw } = setup([new MockProvider({ name: "a", failCreate: "fatal" }), b]);
    await expect(bw.create()).rejects.toBeInstanceOf(ProviderError);
    expect(b.activeCount).toBe(0);
  });

  it("does not fall back when fallback is disabled", async () => {
    const { bw } = setup([new MockProvider({ name: "a", failCreate: "retryable" }), new MockProvider({ name: "b" })], { fallback: false });
    await expect(bw.create()).rejects.toBeInstanceOf(ProviderError);
  });

  it("throws RoutingError with all attempts when every provider fails", async () => {
    const { bw } = setup([
      new MockProvider({ name: "a", failCreate: "retryable" }),
      new MockProvider({ name: "b", failCreate: "retryable" }),
    ]);
    const err = await bw.create().catch((e) => e);
    expect(err).toBeInstanceOf(RoutingError);
    expect(err.attempts.map((x: { provider: string }) => x.provider)).toEqual(["a", "b"]);
  });

  it("filters providers by required capabilities", async () => {
    const { bw } = setup([new MockProvider({ name: "cpu" }), new MockProvider({ name: "gpu", capabilities: { gpu: true } })]);
    expect((await bw.create({ requires: { gpu: true } })).provider).toBe("gpu");
    await expect(bw.create({ requires: { persist: true } })).rejects.toBeInstanceOf(RoutingError);
  });

  it("honours an explicit provider", async () => {
    const { bw } = setup([new MockProvider({ name: "a" }), new MockProvider({ name: "b" })]);
    expect((await bw.create({ provider: "b" })).provider).toBe("b");
    await expect(bw.create({ provider: "zzz" })).rejects.toBeInstanceOf(RoutingError);
  });

  it("cheapest strategy orders by price, unpriced last", async () => {
    const { bw } = setup(
      [
        new MockProvider({ name: "free?" }),
        new MockProvider({ name: "pricey", pricing: { usdPerSecond: 0.001 } }),
        new MockProvider({ name: "cheap", pricing: { usdPerSecond: 0.0001 } }),
      ],
      { strategy: "cheapest" },
    );
    expect((await bw.create()).provider).toBe("cheap");
  });

  it("fastest strategy learns from observed latency", async () => {
    const { bw } = setup(
      [new MockProvider({ name: "slow", createLatencyMs: 40 }), new MockProvider({ name: "fast", createLatencyMs: 1 })],
      { strategy: "fastest" },
    );
    // Both unmeasured -> priority order; then "fast" gets measured on the second call.
    expect((await bw.create()).provider).toBe("slow");
    expect((await bw.create({ provider: "fast" })).provider).toBe("fast");
    expect((await bw.create()).provider).toBe("fast");
  });

  it("round-robin rotates providers", async () => {
    const { bw } = setup([new MockProvider({ name: "a" }), new MockProvider({ name: "b" }), new MockProvider({ name: "c" })], { strategy: "round-robin" });
    const order = [];
    for (let i = 0; i < 4; i++) order.push((await bw.create()).provider);
    expect(order).toEqual(["a", "b", "c", "a"]);
  });

  it("puts a failing provider in cooldown and recovers when it succeeds again", async () => {
    const a = new MockProvider({ name: "a", failCreate: "retryable" });
    const { bw, events } = setup([a, new MockProvider({ name: "b" })]);
    await bw.create(); // a fails -> b
    expect(bw.getStats().a.coolingDownUntil).toBeDefined();

    a.config.failCreate = false;
    events.length = 0;
    expect((await bw.create()).provider).toBe("b"); // a skipped while cooling down
    expect(events.map((e) => e.type)).toEqual(["create"]);

    // Still tried as last resort when everything else is down.
    const { bw: bw2 } = setup([new MockProvider({ name: "x", failCreate: "retryable" })], { cooldownMs: 60_000 });
    await bw2.create().catch(() => {});
    await expect(bw2.create()).rejects.toBeInstanceOf(RoutingError); // retried, not "no provider"
  });

  it("estimates cost on destroy, destroy is idempotent, destroyAll cleans up", async () => {
    const a = new MockProvider({ name: "a", pricing: { usdPerSecond: 1 } });
    const { bw, events } = setup([a]);
    const box = await bw.create();
    await bw.create();
    await box.destroy();
    await box.destroy();
    const destroys = events.filter((e) => e.type === "destroy");
    expect(destroys).toHaveLength(1);
    expect(destroys[0]).toMatchObject({ provider: "a" });
    expect((destroys[0] as { estimatedCostUsd: number }).estimatedCostUsd).toBeGreaterThanOrEqual(0);

    expect(a.activeCount).toBe(1);
    await bw.destroyAll();
    expect(a.activeCount).toBe(0);
  });

  it("a throwing event handler does not break routing", async () => {
    const bw = new Boxwell({ providers: [new MockProvider()], onEvent: () => { throw new Error("boom"); } });
    await expect(bw.create()).resolves.toBeDefined();
  });

  it("reports health of all providers", async () => {
    const { bw } = setup([new MockProvider({ name: "up" }), new MockProvider({ name: "down", healthy: false })]);
    expect(await bw.health()).toEqual({ up: true, down: false });
  });
});
