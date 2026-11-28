import { execSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureImage } from "./images.js";
import { Boxwell, RoutingError, type BoxwellEvent } from "../src/router.js";
import { DockerProvider } from "../src/providers/docker.js";
import { MockProvider } from "../src/providers/mock.js";

const dockerAvailable = (() => {
  try { execSync("docker info", { stdio: "ignore" }); return true; } catch { return false; }
})();

// Count only containers tagged with this run's label, so parallel test files don't interfere.
const RUN = `e2e-${process.pid}-${Date.now()}`;
const countContainers = () =>
  execSync(`docker ps -aq --filter label=boxwell.meta.run=${RUN}`).toString().split("\n").filter(Boolean).length;

describe.skipIf(!dockerAvailable)("end-to-end: router + real Docker", () => {
  const events: BoxwellEvent[] = [];
  const outage = new MockProvider({ name: "cloud-a", failCreate: "retryable", pricing: { usdPerSecond: 0.00001 } });
  const docker = new DockerProvider();
  const bw = new Boxwell({ providers: [outage, docker], strategy: "cheapest", onEvent: (e) => events.push(e) });

  beforeAll(() => { ensureImage("alpine:3"); }, 120_000);
  afterAll(() => bw.destroyAll());

  it("falls back from a failing provider to Docker and runs real code", async () => {
    const box = await bw.create();
    expect(box.provider).toBe("docker");
    expect(events.slice(0, 2).map((e) => [e.type, e.provider])).toEqual([["create_failed", "cloud-a"], ["create", "docker"]]);

    await box.writeFile("/work/run.sh", "echo $((6 * 7))");
    const r = await box.exec("sh run.sh", { cwd: "/work" });
    expect(r).toMatchObject({ stdout: "42\n", exitCode: 0 });
    expect(events.at(-1)).toMatchObject({ type: "exec", provider: "docker", exitCode: 0 });
    await box.destroy();
  });

  it("skips the provider in cooldown on the next create", async () => {
    events.length = 0;
    const box = await bw.create();
    expect(box.provider).toBe("docker");
    expect(events.map((e) => e.type)).toEqual(["create"]);
    await box.destroy();
  });

  it("routes by capability to Docker and enables networking on request", async () => {
    const box = await bw.create({ requires: { internet: true }, internet: true });
    expect(box.provider).toBe("docker");
    // Network namespace present (non-"none"): an interface besides loopback exists.
    const r = await box.exec("ls /sys/class/net | grep -v '^lo$' | wc -l");
    expect(Number(r.stdout.trim())).toBeGreaterThan(0);
    await box.destroy();
  });

  it("raises RoutingError when no provider has the capability", async () => {
    await expect(bw.create({ requires: { gpu: true } })).rejects.toBeInstanceOf(RoutingError);
  });

  it("streams output through the router", async () => {
    const box = await bw.create();
    const chunks: string[] = [];
    await box.exec("echo one; sleep 0.2; echo two", { onStdout: (s) => chunks.push(s) });
    expect(chunks.join("")).toBe("one\ntwo\n");
    await box.destroy();
  });

  it("destroyAll removes every real container the router created", async () => {
    const tagged = { metadata: { run: RUN } };
    await Promise.all([bw.create(tagged), bw.create(tagged), bw.create(tagged)]);
    expect(countContainers()).toBe(3);
    await bw.destroyAll();
    expect(countContainers()).toBe(0);
  });
});
