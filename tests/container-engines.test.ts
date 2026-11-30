/**
 * gVisor + Podman providers, without needing either installed: a fake CLI
 * records the arguments it gets and replies like the real engine would.
 * The real-engine conformance suite lives in docker.test.ts and runs for
 * every engine found on the machine.
 */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createBoxwellMcpServer } from "../src/mcp/server.js";
import { DockerProvider, GVisorProvider, PodmanProvider } from "../src/providers/docker.js";
import { MockProvider } from "../src/providers/mock.js";
import { PROVIDER_NAMES, providerFromName, providerNames } from "../src/providers/registry.js";
import { Boxwell, RoutingError } from "../src/router.js";
import { isolationAtLeast, ProviderError } from "../src/types.js";

interface Rule { match: string; stdout?: string; stderr?: string; code?: number }

/** A fake docker/podman: first rule whose regex matches the joined argv wins. */
function fakeCli(rules: Rule[]) {
  const dir = mkdtempSync(join(tmpdir(), "boxwell-fakecli-"));
  const bin = join(dir, "cli");
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rules));
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "log.jsonl"), JSON.stringify(args) + "\\n");
const rules = JSON.parse(fs.readFileSync(path.join(__dirname, "rules.json"), "utf8"));
const r = rules.find((r) => new RegExp(r.match).test(args.join(" "))) || {};
process.stdout.write(r.stdout || "");
process.stderr.write(r.stderr || "");
process.exit(r.code || 0);
`);
  chmodSync(bin, 0o755);
  const calls = (): string[][] => {
    try { return readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); }
    catch { return []; }
  };
  return { bin, calls };
}

const runtimesJson = (names: string[]) => JSON.stringify(Object.fromEntries(names.map((n) => [n, { path: n }])));

describe("isolation levels", () => {
  it("orders container < gvisor < microvm; unknown never matches", () => {
    expect(isolationAtLeast("microvm", "gvisor")).toBe(true);
    expect(isolationAtLeast("gvisor", "gvisor")).toBe(true);
    expect(isolationAtLeast("container", "gvisor")).toBe(false);
    expect(isolationAtLeast(undefined, "container")).toBe(false);
  });

  it("router only routes to providers at least as isolated as required", async () => {
    const bw = new Boxwell({
      providers: [
        new MockProvider({ name: "unknown" }),
        new MockProvider({ name: "plain", capabilities: { isolation: "container" } }),
        new MockProvider({ name: "sentry", capabilities: { isolation: "gvisor" } }),
        new MockProvider({ name: "vm", capabilities: { isolation: "microvm" } }),
      ],
    });
    expect((await bw.create()).provider).toBe("unknown");
    expect((await bw.create({ requires: { isolation: "container" } })).provider).toBe("plain");
    expect((await bw.create({ requires: { isolation: "gvisor" } })).provider).toBe("sentry");
    expect((await bw.create({ requires: { isolation: "microvm" } })).provider).toBe("vm");
  });

  it("falls back only among sufficiently isolated providers", async () => {
    const bw = new Boxwell({
      providers: [
        new MockProvider({ name: "sentry", failCreate: "retryable", capabilities: { isolation: "gvisor" } }),
        new MockProvider({ name: "plain", capabilities: { isolation: "container" } }),
      ],
    });
    // The healthy plain container must NOT be used for code that asked for gVisor.
    await expect(bw.create({ requires: { isolation: "gvisor" } })).rejects.toBeInstanceOf(RoutingError);
  });

  it("reports isolation per built-in provider", () => {
    expect(new DockerProvider().capabilities.isolation).toBe("container");
    expect(new GVisorProvider().capabilities.isolation).toBe("gvisor");
    expect(new PodmanProvider().capabilities.isolation).toBe("container");
    expect(new PodmanProvider({ runtime: "runsc" }).capabilities.isolation).toBe("gvisor");
    expect(new DockerProvider({ runtime: "kata-runtime" }).capabilities.isolation).toBe("microvm");
    expect(providerFromName("e2b").capabilities.isolation).toBe("microvm");
  });
});

describe("GVisorProvider (fake docker CLI)", () => {
  it("runs containers with --runtime runsc and the usual hardening", async () => {
    const cli = fakeCli([{ match: "^run ", stdout: "abc123\n" }]);
    const p = new GVisorProvider({ dockerPath: cli.bin });
    expect(p.name).toBe("gvisor");
    const s = await p.create({ timeoutSec: 60 });
    expect(s).toMatchObject({ id: "abc123", provider: "gvisor" });
    const run = cli.calls()[0];
    expect(run.join(" ")).toContain("--runtime runsc");
    expect(run).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--network", "none", "--init"]));
    expect(run.slice(-3)).toEqual(["alpine:3", "sleep", "60"]);
  });

  it("is healthy only when the daemon has runsc registered", async () => {
    const withRunsc = fakeCli([{ match: "ServerVersion", stdout: "28.5.2\n" }, { match: "Runtimes", stdout: runtimesJson(["runc", "runsc"]) }]);
    const without = fakeCli([{ match: "ServerVersion", stdout: "28.5.2\n" }, { match: "Runtimes", stdout: runtimesJson(["runc"]) }]);
    expect(await new GVisorProvider({ dockerPath: withRunsc.bin }).healthCheck()).toBe(true);
    expect(await new GVisorProvider({ dockerPath: without.bin }).healthCheck()).toBe(false);
    expect(await new DockerProvider({ dockerPath: without.bin }).healthCheck()).toBe(true);
  });

  it("a missing runtime is retryable, so the router falls back", async () => {
    const cli = fakeCli([{ match: "^run ", code: 125, stderr: "docker: Error response from daemon: unknown or invalid runtime name: runsc.\n" }]);
    const err = await new GVisorProvider({ dockerPath: cli.bin }).create().catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(true);

    const bw = new Boxwell({ providers: [new GVisorProvider({ dockerPath: cli.bin }), new MockProvider({ name: "vm", capabilities: { isolation: "microvm" } })] });
    expect((await bw.create({ requires: { isolation: "gvisor" } })).provider).toBe("vm");
  });

  it("docker and gvisor providers on one daemon list only their own sandboxes", async () => {
    const inspect = JSON.stringify([
      { Id: "plain1", Created: "2026-01-01T00:00:00Z", Config: { Labels: { "boxwell.sandbox": "1" } }, HostConfig: { Runtime: "runc" } },
      { Id: "gv1", Created: "2026-01-01T00:00:00Z", Config: { Labels: { "boxwell.sandbox": "1", "boxwell.meta.k": "v" } }, HostConfig: { Runtime: "runsc" } },
    ]);
    const cli = fakeCli([{ match: "^ps ", stdout: "plain1\ngv1\n" }, { match: "^inspect ", stdout: inspect }]);
    expect((await new DockerProvider({ dockerPath: cli.bin }).list()).map((s) => s.id)).toEqual(["plain1"]);
    expect(await new GVisorProvider({ dockerPath: cli.bin }).list()).toEqual([
      { id: "gv1", provider: "gvisor", createdAt: new Date("2026-01-01T00:00:00Z"), metadata: { k: "v" } },
    ]);
  });
});

describe("PodmanProvider (fake podman CLI)", () => {
  it("qualifies short image names like Docker does", async () => {
    const cli = fakeCli([{ match: "^run ", stdout: "id\n" }]);
    const p = new PodmanProvider({ podmanPath: cli.bin });
    const images = ["alpine:3", "python:3.12-alpine", "user/img:1", "ghcr.io/org/img:2", "localhost/mine", "registry:5000/x"];
    for (const image of images) await p.create({ image, timeoutSec: 60 });
    const used = cli.calls().filter((a) => a[0] === "run").map((a) => a[a.length - 3]);
    expect(used).toEqual([
      "docker.io/library/alpine:3", "docker.io/library/python:3.12-alpine", "docker.io/user/img:1",
      "ghcr.io/org/img:2", "localhost/mine", "registry:5000/x",
    ]);
  });

  it("passes the gVisor runtime as a global flag on every command", async () => {
    const cli = fakeCli([{ match: "run ", stdout: "id\n" }]);
    const p = new PodmanProvider({ podmanPath: cli.bin, runtime: "runsc" });
    expect(p.name).toBe("podman-gvisor");
    await p.create();
    await p.exec("id", "true");
    for (const call of cli.calls()) expect(call.slice(0, 2)).toEqual(["--runtime", "runsc"]);
    expect(cli.calls()[0].slice(2)).not.toContain("--runtime"); // not repeated as a `run` flag
    expect(cli.calls()[0][2]).toBe("run");
  });

  it("makes / writable after create (podman mounts it 0555), and cleans up if that fails", async () => {
    const ok = fakeCli([{ match: "^run ", stdout: "box1\n" }]);
    await new PodmanProvider({ podmanPath: ok.bin }).create();
    expect(ok.calls()[1]).toEqual(["exec", "box1", "chmod", "755", "/"]);

    const bad = fakeCli([{ match: "^run ", stdout: "box2\n" }, { match: "^exec ", code: 1, stderr: "chmod: /: Operation not permitted\n" }]);
    await expect(new PodmanProvider({ podmanPath: bad.bin }).create()).rejects.toThrow(/could not make \/ writable/);
    expect(bad.calls()).toContainEqual(["rm", "-f", "box2"]);
  });

  it("tells podman's own errors apart from the command's exit code", async () => {
    const cli = fakeCli([
      { match: "ghost", code: 125, stderr: 'Error: no container with name or ID "ghost" found: no such container\n' },
      { match: "exit 125", code: 125, stderr: "my script failed\n" },
    ]);
    const p = new PodmanProvider({ podmanPath: cli.bin });
    await expect(p.exec("ghost", "true")).rejects.toBeInstanceOf(ProviderError);
    await expect(p.destroy("ghost")).resolves.toBeUndefined(); // idempotent
    expect(await p.exec("box", "exit 125")).toMatchObject({ exitCode: 125, stderr: "my script failed\n" });
  });

  it("health check uses podman's info format and fails without podman", async () => {
    const ok = fakeCli([{ match: "Version.Version", stdout: "5.8.6\n" }]);
    expect(await new PodmanProvider({ podmanPath: ok.bin }).healthCheck()).toBe(true);
    expect(await new PodmanProvider({ podmanPath: "/nonexistent/podman" }).healthCheck()).toBe(false);
    await expect(new PodmanProvider({ podmanPath: "/nonexistent/podman" }).create())
      .rejects.toMatchObject({ retryable: true, provider: "podman" });
  });

  it("lists by OCIRuntime", async () => {
    const inspect = JSON.stringify([
      { Id: "c1", Created: "2026-01-01T00:00:00Z", Config: { Labels: {} }, OCIRuntime: "crun" },
      { Id: "g1", Created: "2026-01-01T00:00:00Z", Config: { Labels: {} }, OCIRuntime: "runsc" },
    ]);
    const cli = fakeCli([{ match: "ps ", stdout: "c1\ng1\n" }, { match: "inspect ", stdout: inspect }]);
    expect((await new PodmanProvider({ podmanPath: cli.bin }).list()).map((s) => s.id)).toEqual(["c1"]);
    expect((await new PodmanProvider({ podmanPath: cli.bin, runtime: "runsc" }).list()).map((s) => s.id)).toEqual(["g1"]);
  });
});

describe("provider registry", () => {
  it("builds every known provider by name", () => {
    for (const n of PROVIDER_NAMES) expect(providerFromName(n).name).toBe(n);
    expect(() => providerFromName("nope")).toThrow(/unknown provider "nope"/);
  });

  it("parses lists and defaults to docker + keyed cloud providers", () => {
    expect(providerNames(" Gvisor, podman ")).toEqual(["gvisor", "podman"]);
    expect(providerNames(undefined, {})).toEqual(["docker"]);
    expect(providerNames(undefined, { E2B_API_KEY: "k" })).toEqual(["docker", "e2b"]);
  });
});

describe("MCP isolation parameter", () => {
  it("sandbox_create routes by isolation and reports it", async () => {
    const bw = new Boxwell({
      providers: [new MockProvider({ name: "plain", capabilities: { isolation: "container" } }), new MockProvider({ name: "sentry", capabilities: { isolation: "gvisor" } })],
    });
    const server = createBoxwellMcpServer(bw);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const text = async (name: string, args = {}) =>
      ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text;

    expect(JSON.parse(await text("sandbox_create"))).toMatchObject({ provider: "plain", isolation: "container" });
    expect(JSON.parse(await text("sandbox_create", { isolation: "gvisor" }))).toMatchObject({ provider: "sentry", isolation: "gvisor" });
    expect(await text("sandbox_create", { isolation: "microvm" })).toMatch(/no provider matches/);
    expect(JSON.parse(await text("providers_status")).isolation).toEqual({ plain: "container", sentry: "gvisor" });
  });
});
