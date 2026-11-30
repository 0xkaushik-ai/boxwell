/**
 * One conformance suite that every SandboxProvider must pass — local engines, Kubernetes and cloud alike.
 *
 *   runConformance({ label: "docker", available: true, make: () => new DockerProvider() });
 *
 * Covers the provider contract (exec, env/cwd, files, streaming, timeouts, destroy, secure network default)
 * and the agent features Boxwell builds on top of exec (background processes, file listing, ports),
 * so a new adapter is "done" when this suite is green against the real backend.
 */
import { lookup } from "node:dns/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Boxwell } from "../src/router.js";
import { ProviderError, type CreateOptions, type SandboxProvider } from "../src/types.js";

export interface ConformanceOptions {
  label: string;
  /** Skip the whole suite when false (engine not installed, no API key, ...). */
  available: boolean;
  make: () => SandboxProvider;
  /** One-time setup, e.g. pulling images. */
  setup?: () => void | Promise<void>;
  /** Extra options for every create (e.g. a default image/template). */
  createOptions?: CreateOptions;
  /** Per-test timeout in ms. Cloud and Kubernetes need more than local Docker. Default 30s. */
  timeoutMs?: number;
  /**
   * Check that a sandbox created with this lifetime (seconds) is gone after it elapses.
   * false = skip (e.g. Daytona only supports whole minutes). Default 1.
   */
  lifetimeSec?: number | false;
  /** How long to wait past the lifetime before checking. Default 1500 ms. */
  lifetimeGraceMs?: number;
  /**
   * Ports check: a python dev server must be reachable from this machine via getPortUrl.
   * Options merged into create. false = skip.
   */
  ports?: false | { createOptions?: CreateOptions };
}

export function runConformance(o: ConformanceOptions): void {
  const t = o.timeoutMs ?? 30_000;

  describe.skipIf(!o.available)(`conformance: ${o.label}`, () => {
    const p = o.make();
    const created: string[] = [];
    const box = async (opts: CreateOptions = {}) => {
      const s = await p.create({ ...o.createOptions, ...opts });
      created.push(s.id);
      return s;
    };
    const bw = new Boxwell({ providers: [p] });

    beforeAll(async () => { await o.setup?.(); }, 600_000);
    // Clean up after every test, so heavy sandboxes (microVMs) don't pile up.
    afterEach(async () => {
      await bw.destroyAll();
      await Promise.allSettled(created.splice(0).map((id) => p.destroy(id)));
    }, 120_000);
    afterAll(async () => {
      await bw.destroyAll();
      await Promise.allSettled(created.map((id) => p.destroy(id)));
    }, 120_000);

    // --- provider contract ----------------------------------------------------

    it("passes health check", async () => {
      expect(await p.healthCheck()).toBe(true);
    }, t);

    it("creates, execs and destroys", async () => {
      const s = await box();
      expect(s.provider).toBe(p.name);
      expect(await p.exec(s.id, "echo hello")).toMatchObject({ stdout: "hello\n", exitCode: 0 });
      await p.destroy(s.id);
      await expect(p.exec(s.id, "true")).rejects.toBeInstanceOf(ProviderError);
    }, t);

    it("returns non-zero exit codes and separate stderr without throwing", async () => {
      const s = await box();
      const r = await p.exec(s.id, "echo out; echo oops >&2; exit 3");
      expect(r).toMatchObject({ stdout: "out\n", stderr: "oops\n", exitCode: 3 });
    }, t);

    it("applies create env, exec env and cwd", async () => {
      const s = await box({ env: { A: "1" } });
      const r = await p.exec(s.id, 'echo "$A $B $(pwd)"', { env: { B: "2" }, cwd: "/tmp" });
      expect(r.stdout).toBe("1 2 /tmp\n");
    }, t);

    it("round-trips text and binary files, creating parent dirs", async () => {
      const s = await box();
      await p.writeFile(s.id, "/tmp/bw/dir with space/a.txt", "hi there");
      expect(Buffer.from(await p.readFile(s.id, "/tmp/bw/dir with space/a.txt")).toString()).toBe("hi there");

      const bin = new Uint8Array([0, 1, 2, 255, 254, 10, 13]);
      await p.writeFile(s.id, "/tmp/bw/b.bin", bin);
      expect(Array.from(await p.readFile(s.id, "/tmp/bw/b.bin"))).toEqual(Array.from(bin));
    }, t);

    it("throws ProviderError on a missing file", async () => {
      const s = await box();
      await expect(p.readFile(s.id, "/nope/missing")).rejects.toBeInstanceOf(ProviderError);
    }, t);

    it("streams output", async () => {
      const s = await box();
      const chunks: string[] = [];
      await p.exec(s.id, "echo a; sleep 0.3; echo b", { onStdout: (c) => chunks.push(c) });
      expect(chunks.join("")).toBe("a\nb\n");
    }, t);

    it("has no network by default", async () => {
      const s = await box();
      const r = await p.exec(s.id,
        "if command -v wget >/dev/null; then wget -q -T 3 -O- http://1.1.1.1 >/dev/null 2>&1; echo $?; " +
        "elif command -v curl >/dev/null; then curl -s -m 3 http://1.1.1.1 >/dev/null 2>&1; echo $?; " +
        "else echo no-http-client; fi");
      expect(r.stdout.trim(), "sandbox image has neither wget nor curl").not.toBe("no-http-client");
      expect(r.stdout.trim(), "network should be blocked by default").not.toBe("0");
    }, t);

    it("enforces exec timeout with exit code 124", async () => {
      const s = await box();
      const r = await p.exec(s.id, "sleep 30", { timeoutSec: 1 });
      expect(r.exitCode).toBe(124);
      expect(r.durationMs).toBeLessThan(10_000);
    }, t);

    it.skipIf(o.lifetimeSec === false)("removes itself when its lifetime elapses", async () => {
      const sec = (o.lifetimeSec || 1) as number;
      const s = await box({ timeoutSec: sec });
      await new Promise((r) => setTimeout(r, sec * 1000 + (o.lifetimeGraceMs ?? 1500)));
      await expect(p.exec(s.id, "true")).rejects.toBeInstanceOf(ProviderError);
    }, t + 30_000);

    it("destroy is idempotent", async () => {
      const s = await box();
      await p.destroy(s.id);
      await expect(p.destroy(s.id)).resolves.toBeUndefined();
    }, t);

    it("lists its own sandboxes", async () => {
      const s = await box({ metadata: { suite: "conformance" } });
      const mine = (await p.list()).find((x) => x.id === s.id);
      expect(mine?.provider).toBe(p.name);
      expect(mine?.metadata).toMatchObject({ suite: "conformance" });
    }, t);

    // --- agent features built on exec -----------------------------------------

    it("lists files", async () => {
      const b = await bw.create(o.createOptions);
      await b.writeFile("/tmp/ls/f.txt", "12345");
      await b.exec("mkdir -p /tmp/ls/sub && touch /tmp/ls/.hidden && ln -s f.txt /tmp/ls/link");
      const entries = Object.fromEntries((await b.listFiles("/tmp/ls")).map((e) => [e.name, e]));
      expect(entries["f.txt"]).toMatchObject({ type: "file", size: 5, path: "/tmp/ls/f.txt" });
      expect(entries.sub.type).toBe("dir");
      expect(entries.link.type).toBe("symlink");
      expect(entries[".hidden"]).toBeDefined();
    }, t);

    it("runs, observes and kills a background process tree", async () => {
      const b = await bw.create(o.createOptions);
      const done = await b.startProcess("echo started; echo err >&2; exit 7");
      const fin = await b.waitForProcess(done.id, { timeoutSec: 20 });
      expect(fin).toMatchObject({ running: false, exitCode: 7 });
      expect(await b.processLogs(done.id)).toEqual({ stdout: "started\n", stderr: "err\n" });

      const long = await b.startProcess("sleep 300 & sleep 300; wait");
      expect((await b.getProcess(long.id)).running).toBe(true);
      await b.killProcess(long.id);
      expect((await b.getProcess(long.id)).running).toBe(false);
      const left = await b.exec("ps -o args 2>/dev/null | grep -c '[s]leep 300' || true");
      expect(left.stdout.trim()).toBe("0");
    }, t + 30_000);

    it.skipIf(o.ports === false)("serves a port reachable from this machine", async () => {
      const ports = o.ports === false ? {} : o.ports ?? {};
      const b = await bw.create({ ...o.createOptions, preset: o.createOptions?.image ? undefined : "python", ports: [8000], ...ports.createOptions });
      await b.writeFile("/tmp/site/index.html", "<h1>boxwell</h1>");
      await b.startProcess("python3 -m http.server 8000", { cwd: "/tmp/site" });
      await b.waitForPort(8000, { timeoutSec: 30 });
      const { url, headers } = await b.getPortUrl(8000);
      const res = await fetch(url, { headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<h1>boxwell</h1>");
    }, t + 60_000);

    // --- egress allowlist (providers that declare egressAllowlist) --------------

    it.skipIf(!p.capabilities.egressAllowlist)("egress allowlist: only listed domains, no bypass, no DNS; ports still work", async (ctx) => {
      // Needs real internet on this machine; skip (don't fail) when offline.
      const online = await Promise.race([lookup("example.com").then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
      if (!online) ctx.skip();

      const b = await bw.create({ ...o.createOptions, preset: o.createOptions?.image ? undefined : "python", egress: { allow: ["example.com"] }, ports: [8000] });
      await b.writeFile("/tmp/egress.py", EGRESS_PROBE);
      const r = await b.exec("python3 /tmp/egress.py", { timeoutSec: 90 });
      expect(r.exitCode, r.stderr).toBe(0);
      const got = JSON.parse(r.stdout) as Record<string, string | number>;
      expect(got.allowed, "allowlisted domain through the proxy").toBe(200);
      expect(got.denied, "domain not on the allowlist").not.toBe(200);
      expect(got.bypass, "ignoring the proxy must not work").not.toBe(200);
      expect(got.dns, "no external DNS inside the sandbox").toBe("blocked");
      expect(got.raw, "no direct TCP to the internet").toBe("blocked");

      const log = await b.egressLog();
      expect(log.some((e) => e.host === "example.com" && e.allowed)).toBe(true);
      expect(log.some((e) => e.host === "www.iana.org" && !e.allowed)).toBe(true);

      // A dev server is still reachable from this machine without giving the sandbox internet.
      await b.writeFile("/tmp/site/index.html", "<h1>behind proxy</h1>");
      await b.startProcess("python3 -m http.server 8000", { cwd: "/tmp/site" });
      await b.waitForPort(8000, { timeoutSec: 30 });
      const { url, headers } = await b.getPortUrl(8000);
      expect(await (await fetch(url, { headers })).text()).toContain("behind proxy");
    }, t + 120_000);
  });
}

/** Runs inside the sandbox: what can and cannot leave it. Prints one JSON object. */
const EGRESS_PROBE = `
import json, socket, urllib.request
def get(url, proxy=True):
    try:
        opener = urllib.request.build_opener() if proxy else urllib.request.build_opener(urllib.request.ProxyHandler({}))
        return opener.open(url, timeout=20).status
    except Exception as e:
        return type(e).__name__
def dns(host):
    try:
        socket.getaddrinfo(host, 443)
        return "resolved"
    except Exception:
        return "blocked"
def raw(ip):
    try:
        socket.create_connection((ip, 443), timeout=5).close()
        return "connected"
    except Exception:
        return "blocked"
print(json.dumps({"allowed": get("https://example.com"), "denied": get("https://www.iana.org"),
                  "bypass": get("https://example.com", proxy=False), "dns": dns("example.com"), "raw": raw("1.1.1.1")}))
`;
