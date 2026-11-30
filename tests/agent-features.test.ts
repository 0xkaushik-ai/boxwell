/**
 * Step 7 agent features, end-to-end on real Docker:
 * file listing, background processes, port waiting, preview URLs, list + reconnect.
 */
import { execSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureImage } from "./images.js";
import { Boxwell, RoutingError } from "../src/router.js";
import { DockerProvider } from "../src/providers/docker.js";
import { MockProvider } from "../src/providers/mock.js";
import { ProviderError } from "../src/types.js";

const dockerAvailable = (() => {
  try { execSync("docker info", { stdio: "ignore" }); return true; } catch { return false; }
})();

describe.skipIf(!dockerAvailable)("agent features on Docker", () => {
  const bw = new Boxwell({ providers: [new DockerProvider()] });

  beforeAll(() => {
    ensureImage("alpine:3");
    ensureImage("python:3.12-alpine");
    ensureImage("node:24-alpine");
  }, 300_000);
  afterAll(() => bw.destroyAll());

  it("lists files: types, sizes, hidden files, odd names, missing dir", async () => {
    const box = await bw.create();
    await box.writeFile("/w/a.txt", "hello");
    await box.writeFile("/w/.hidden", "x");
    await box.writeFile("/w/my file 'q'.txt", "");
    await box.writeFile("/w/sub/inner.txt", "1");
    await box.exec("ln -s /w/a.txt /w/link");

    const entries = await box.listFiles("/w");
    const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
    expect(Object.keys(byName).sort()).toEqual([".hidden", "a.txt", "link", "my file 'q'.txt", "sub"]);
    expect(byName["a.txt"]).toEqual({ name: "a.txt", path: "/w/a.txt", type: "file", size: 5 });
    expect(byName.sub.type).toBe("dir");
    expect(byName.link.type).toBe("symlink");
    expect(byName["my file 'q'.txt"].size).toBe(0);

    expect(await box.listFiles("/w/sub/")).toEqual([{ name: "inner.txt", path: "/w/sub/inner.txt", type: "file", size: 1 }]);
    await expect(box.listFiles("/nope")).rejects.toBeInstanceOf(ProviderError);
  });

  it("runs a background process: status, logs, exit code, cwd + env", async () => {
    const box = await bw.create();
    const p = await box.startProcess('echo "start $NAME in $(pwd)"; echo warn >&2; sleep 1; exit 7', { cwd: "/tmp", env: { NAME: "job" } });
    expect(p).toMatchObject({ running: true, command: expect.stringContaining("sleep 1") });
    expect(p.pid).toBeGreaterThan(0);

    const listed = await box.listProcesses();
    expect(listed).toEqual([expect.objectContaining({ id: p.id, running: true })]);

    const done = await box.waitForProcess(p.id, { timeoutSec: 10 });
    expect(done).toMatchObject({ running: false, exitCode: 7 });
    expect(await box.processLogs(p.id)).toEqual({ stdout: "start job in /tmp\n", stderr: "warn\n" });
  });

  it("kills a process and its whole child tree", async () => {
    const box = await bw.create();
    // Parent shell spawns two child sleeps; all must die.
    const p = await box.startProcess("sleep 300 & sleep 300 & wait");
    await new Promise((r) => setTimeout(r, 300));
    expect((await box.exec("pgrep sleep | wc -l")).stdout.trim()).toBe("2");

    await box.killProcess(p.id);
    expect((await box.getProcess(p.id)).running).toBe(false);
    expect((await box.exec("pgrep sleep || echo none")).stdout.trim()).toBe("none");
  });

  it("rejects unknown / malicious process ids", async () => {
    const box = await bw.create();
    await expect(box.getProcess("pnope")).rejects.toBeInstanceOf(ProviderError);
    await expect(box.processLogs("../../etc")).rejects.toThrow(/invalid process id/);
    await expect(box.killProcess("p1; rm -rf /")).rejects.toThrow(/invalid process id/);
  });

  it("serves a dev server: waitForPort + getPortUrl reachable from the host", async () => {
    const box = await bw.create({ image: "python:3.12-alpine", ports: [8000], internet: true });
    await box.writeFile("/site/index.html", "<h1>hello from boxwell</h1>");
    await box.startProcess("python3 -m http.server 8000", { cwd: "/site" });
    await box.waitForPort(8000, { timeoutSec: 20 });

    const { url } = await box.getPortUrl(8000);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("hello from boxwell");

    await expect(box.getPortUrl(9999)).rejects.toThrow(/not exposed/);
  }, 60_000);

  it("waitForPort times out when nothing listens", async () => {
    const box = await bw.create();
    await expect(box.waitForPort(4321, { timeoutSec: 1 })).rejects.toThrow(/nothing listening/);
  });

  it("serves ports without giving the sandbox network (forwarded by its proxy)", async () => {
    const box = await bw.create({ preset: "python", ports: [8000] });
    const out = await box.exec(`python3 -c "import socket; socket.create_connection(('1.1.1.1', 80), timeout=3)"`);
    expect(out.exitCode, "the sandbox itself must still have no network").not.toBe(0);
    await box.writeFile("/srv/index.html", "served-offline");
    await box.startProcess("python3 -m http.server 8000", { cwd: "/srv" });
    await box.waitForPort(8000);
    const { url } = await box.getPortUrl(8000);
    expect(await (await fetch(url)).text()).toContain("served-offline");
  }, 60_000);

  it("lists sandboxes and reconnects from a different router instance", async () => {
    const box = await bw.create({ metadata: { owner: "agent-42" } });
    await box.writeFile("/state.txt", "persisted");

    const { sandboxes, errors } = await bw.list();
    expect(errors).toEqual([]);
    expect(sandboxes).toContainEqual(expect.objectContaining({ id: box.id, provider: "docker", metadata: { owner: "agent-42" } }));

    // A new process / router (e.g. after a restart) re-attaches by ID.
    const other = new Boxwell({ providers: [new DockerProvider()] });
    const again = await other.connect("docker", box.id);
    expect(await again.readText("/state.txt")).toBe("persisted");
    expect(again.createdAt.getTime()).toBeLessThanOrEqual(Date.now());

    await expect(other.connect("docker", "deadbeef")).rejects.toBeInstanceOf(ProviderError);
    await expect(other.connect("nope", box.id)).rejects.toBeInstanceOf(RoutingError);
  });
});

describe("routing for ports (mock)", () => {
  it("ports: [...] routes only to providers that can expose ports", async () => {
    const bw = new Boxwell({
      providers: [new MockProvider({ name: "noports" }), new MockProvider({ name: "withports", capabilities: { ports: true } })],
    });
    const box = await bw.create({ ports: [3000] });
    expect(box.provider).toBe("withports");
    expect((await box.getPortUrl(3000)).url).toBe(`http://${box.id}.mock.local:3000`);

    const plain = await bw.create();
    expect(plain.provider).toBe("noports");
    await expect(plain.getPortUrl(3000)).rejects.toThrow(/does not support exposing ports/);
    await expect(plain.getPortUrl(70000)).rejects.toThrow(/invalid port/);
  });

  it("list() reports a failing provider without failing the whole call", async () => {
    const broken = new MockProvider({ name: "broken" });
    broken.list = async () => { throw new Error("api down"); };
    const ok = new MockProvider({ name: "ok" });
    const bw = new Boxwell({ providers: [broken, ok] });
    await bw.create({ provider: "ok" });
    const { sandboxes, errors } = await bw.list();
    expect(sandboxes.map((s) => s.provider)).toEqual(["ok"]);
    expect(errors).toEqual([{ provider: "broken", error: "api down" }]);
  });
});
