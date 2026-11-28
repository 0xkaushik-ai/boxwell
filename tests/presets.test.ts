import { execSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, describe, expect, it } from "vitest";
import { ensureImage } from "./images.js";
import { createBoxwellMcpServer } from "../src/mcp/server.js";
import { DaytonaProvider } from "../src/providers/daytona.js";
import { DOCKER_PRESETS, DockerProvider, PodmanProvider } from "../src/providers/docker.js";
import { E2BProvider } from "../src/providers/e2b.js";
import { MockProvider } from "../src/providers/mock.js";
import { Boxwell, RoutingError } from "../src/router.js";
import { PRESETS } from "../src/types.js";
import { PRESET_CONTRACT } from "./preset-contract.js";

describe("preset routing", () => {
  it("resolves the preset to each provider's own image", async () => {
    const a = new MockProvider({ name: "a", presets: { python: "a-py:1" } });
    const bw = new Boxwell({ providers: [a] });
    await bw.create({ preset: "python", timeoutSec: 5 });
    expect(a.createCalls[0]).toEqual({ image: "a-py:1", timeoutSec: 5 }); // preset never reaches the provider
  });

  it("null mapping = provider default (no image passed)", async () => {
    const a = new MockProvider({ name: "a", presets: { node: null } });
    await new Boxwell({ providers: [a] }).create({ preset: "node" });
    expect(a.createCalls[0]).toEqual({});
  });

  it("skips providers that don't support the preset", async () => {
    const noNode = new MockProvider({ name: "no-node", presets: { python: "py" } });
    const withNode = new MockProvider({ name: "with-node", presets: { node: "nd" } });
    const bw = new Boxwell({ providers: [noNode, withNode] });
    expect((await bw.create({ preset: "node" })).provider).toBe("with-node");
    expect(noNode.createCalls).toEqual([]);
    expect((await bw.create()).provider).toBe("no-node"); // no preset: no filtering
  });

  it("fallback gives every provider its own image", async () => {
    const down = new MockProvider({ name: "down", failCreate: "retryable", presets: { python: "down-py" } });
    const up = new MockProvider({ name: "up", presets: { python: "up-py" } });
    const box = await new Boxwell({ providers: [down, up] }).create({ preset: "python" });
    expect(box.provider).toBe("up");
    expect([down.createCalls[0].image, up.createCalls[0].image]).toEqual(["down-py", "up-py"]);
  });

  it("rejects image + preset, and unsupported presets", async () => {
    const bw = new Boxwell({ providers: [new MockProvider({ presets: {} })] });
    await expect(bw.create({ preset: "python", image: "x" })).rejects.toThrow(/either image .* or preset/);
    await expect(bw.create({ preset: "python" })).rejects.toBeInstanceOf(RoutingError);
  });

  it("every built-in provider supports every preset, and overrides merge", () => {
    for (const p of [new DockerProvider(), new PodmanProvider(), new E2BProvider(), new DaytonaProvider()]) {
      expect(Object.keys(p.presets).sort()).toEqual([...PRESETS].sort());
    }
    const custom = new DockerProvider({ presets: { python: "python:3.13-slim" } });
    expect(custom.presets).toEqual({ ...DOCKER_PRESETS, python: "python:3.13-slim" });
  });

  it("MCP sandbox_create accepts a preset", async () => {
    const m = new MockProvider({ presets: { node: "node-img" } });
    const server = createBoxwellMcpServer(new Boxwell({ providers: [m] }));
    const [x, y] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(x), client.connect(y)]);
    const r = (await client.callTool({ name: "sandbox_create", arguments: { preset: "node" } })) as { isError?: boolean };
    expect(r.isError).toBeFalsy();
    expect(m.createCalls[0].image).toBe("node-img");
  });
});

const dockerAvailable = (() => {
  try { execSync("docker info", { stdio: "ignore" }); return true; } catch { return false; }
})();

describe.skipIf(!dockerAvailable)("preset contract on real Docker", () => {
  const bw = new Boxwell({ providers: [new DockerProvider()] });
  afterAll(() => bw.destroyAll());

  it.each(PRESETS)("%s", async (preset) => {
    ensureImage(DOCKER_PRESETS[preset]!);
    const box = await bw.create({ preset, timeoutSec: 120 });
    for (const check of PRESET_CONTRACT[preset]) {
      const r = await box.exec(check.command);
      expect(r.exitCode, `${check.command}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toMatch(check.expect);
    }
    await box.destroy();
  }, 300_000);
});
