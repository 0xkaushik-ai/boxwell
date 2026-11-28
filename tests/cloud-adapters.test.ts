/**
 * Unit tests for the cloud adapters using fake SDKs: no API keys, no network.
 * They verify option mapping, result normalisation and error classification.
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { E2BProvider, type E2BSandboxLike, type E2BSdkLike } from "../src/providers/e2b.js";
import { DaytonaProvider, type DaytonaClientLike, type DaytonaSandboxLike } from "../src/providers/daytona.js";
import { MockProvider } from "../src/providers/mock.js";
import { wrapCommand } from "../src/providers/util.js";
import { Boxwell } from "../src/router.js";
import { ProviderError } from "../src/types.js";

const named = (name: string, msg = name, extra: object = {}) => Object.assign(new Error(msg), { name }, extra);

// ---------------------------------------------------------------- util -----

describe("wrapCommand (executed by a real sh)", () => {
  const sh = (cmd: string) => execFileSync("sh", ["-c", cmd]).toString();

  it("applies cwd and env with hostile values safely", () => {
    const evil = `it's "quoted" $(echo pwned) \`x\` ; rm -rf /`;
    const out = sh(wrapCommand('printf "%s|%s" "$V" "$(pwd)"', "/tmp", { V: evil }));
    expect(out).toBe(`${evil}|/tmp`);
  });

  it("keeps the user command intact", () => {
    expect(sh(wrapCommand(`echo 'a b'; echo "c"`))).toBe("a b\nc\n");
  });

  it("rejects invalid env var names", () => {
    expect(() => wrapCommand("true", undefined, { "A;rm": "x" })).toThrow(ProviderError);
  });
});

// ----------------------------------------------------------------- E2B -----

function fakeE2B() {
  const calls: { create: [string, Record<string, unknown>][]; killed: string[] } = { create: [], killed: [] };
  const live = new Map<string, E2BSandboxLike>();
  const meta = new Map<string, Record<string, string>>();
  let createError: Error | undefined;
  let n = 0;

  const makeBox = (id: string): E2BSandboxLike => {
    const files = new Map<string, Uint8Array>();
    return {
      sandboxId: id,
      getHost: (port: number) => `${port}-${id}.e2b.app`,
      commands: {
        async run(cmd, opts) {
          if (cmd === "fail") throw named("CommandExitError", "exit 2", { exitCode: 2, stdout: "o", stderr: "e" });
          if (cmd === "hang") throw named("TimeoutError", "command timed out");
          if (cmd === "boom") throw named("SandboxNotRunningError", "gone");
          opts.onStdout?.(`ran:${cmd}`);
          return { exitCode: 0, stdout: `ran:${cmd} cwd=${opts.cwd} A=${opts.envs?.A} t=${opts.timeoutMs}`, stderr: "" };
        },
      },
      files: {
        async write(p, d) { files.set(p, typeof d === "string" ? new TextEncoder().encode(d) : d); },
        async read(p) {
          const f = files.get(p);
          if (!f) throw named("FileNotFoundError", `no ${p}`);
          return f;
        },
      },
    };
  };

  const sdk: E2BSdkLike = {
    Sandbox: {
      async create(template, opts) {
        calls.create.push([template, opts]);
        if (createError) throw createError;
        const box = makeBox(`e2b-${++n}`);
        live.set(box.sandboxId, box);
        meta.set(box.sandboxId, opts.metadata as Record<string, string>);
        return box;
      },
      async connect(id) {
        const b = live.get(id);
        if (!b) throw named("SandboxNotFoundError", `no sandbox ${id}`);
        return b;
      },
      async kill(id) { calls.killed.push(id); return live.delete(id); },
      list: (opts) => {
        let done = false;
        const want = (opts.query as { metadata?: Record<string, string> } | undefined)?.metadata ?? {};
        return {
          get hasNext() { return !done; },
          async nextItems() {
            done = true;
            return [...live.keys()]
              .filter((id) => Object.entries(want).every(([k, v]) => meta.get(id)?.[k] === v))
              .map((id) => ({ sandboxId: id, startedAt: new Date(), metadata: meta.get(id)! }));
          },
        };
      },
    },
  };
  return { sdk, calls, live, failCreateWith: (e?: Error) => { createError = e; } };
}

describe("E2BProvider (fake SDK)", () => {
  it("maps create options", async () => {
    const f = fakeE2B();
    const p = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    await p.create({ env: { A: "1" }, timeoutSec: 30, resources: { cpu: 2, memoryMb: 1024 }, metadata: { t: "x" } });
    await p.create({ image: "my-template", internet: true });
    expect(f.calls.create[0]).toEqual(["base", expect.objectContaining({
      apiKey: "k", envs: { A: "1" }, timeoutMs: 30_000, cpuCount: 2, memoryMB: 1024, metadata: { t: "x", boxwell: "1" }, allowInternetAccess: false,
    })]);
    expect(f.calls.create[1]).toEqual(["my-template", expect.objectContaining({ allowInternetAccess: true })]);
  });

  it("normalises exec results: success, non-zero exit, timeout", async () => {
    const f = fakeE2B();
    const p = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    const { id } = await p.create();
    const chunks: string[] = [];
    const ok = await p.exec(id, "ls", { cwd: "/w", env: { A: "z" }, onStdout: (c) => chunks.push(c) });
    expect(ok).toMatchObject({ exitCode: 0, stdout: "ran:ls cwd=/w A=z t=3600000" });
    expect(chunks).toEqual(["ran:ls"]);
    expect(await p.exec(id, "fail")).toMatchObject({ exitCode: 2, stdout: "o", stderr: "e" });
    expect((await p.exec(id, "hang", { timeoutSec: 1 })).exitCode).toBe(124);
    await expect(p.exec(id, "boom")).rejects.toMatchObject({ retryable: false });
  });

  it("round-trips files and reports missing files", async () => {
    const f = fakeE2B();
    const p = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    const { id } = await p.create();
    await p.writeFile(id, "/a.txt", "hello");
    expect(new TextDecoder().decode(await p.readFile(id, "/a.txt"))).toBe("hello");
    await expect(p.readFile(id, "/missing")).rejects.toMatchObject({ retryable: false });
  });

  it("reconnects to a sandbox created by another instance", async () => {
    const f = fakeE2B();
    const { id } = await new E2BProvider({ sdk: f.sdk, apiKey: "k" }).create();
    const other = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    expect((await other.exec(id, "x")).exitCode).toBe(0);
  });

  it("classifies create errors for fallback", async () => {
    const f = fakeE2B();
    const p = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    for (const [name, retryable] of [["RateLimitError", true], ["AuthenticationError", true], ["TemplateError", false], ["InvalidArgumentError", false]] as const) {
      f.failCreateWith(named(name));
      await expect(p.create()).rejects.toMatchObject({ provider: "e2b", retryable });
    }
    f.failCreateWith(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }));
    await expect(p.create()).rejects.toMatchObject({ retryable: true });
  });

  it("destroy is idempotent; health needs a key", async () => {
    const f = fakeE2B();
    const p = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    const { id } = await p.create();
    await p.destroy(id);
    await p.destroy(id);
    expect(f.calls.killed).toEqual([id, id]);
    expect(await p.healthCheck()).toBe(true);
    const saved = process.env.E2B_API_KEY;
    delete process.env.E2B_API_KEY;
    expect(await new E2BProvider({ sdk: f.sdk }).healthCheck()).toBe(false);
    if (saved !== undefined) process.env.E2B_API_KEY = saved;
  });

  it("lists only Boxwell sandboxes (tag stripped) and builds port URLs", async () => {
    const f = fakeE2B();
    const p = new E2BProvider({ sdk: f.sdk, apiKey: "k" });
    const { id } = await p.create({ metadata: { team: "a" } });
    expect(await p.list()).toEqual([expect.objectContaining({ id, provider: "e2b", metadata: { team: "a" } })]);
    expect(await p.getPortUrl(id, 3000)).toEqual({ port: 3000, url: `https://3000-${id}.e2b.app` });
  });

  it("router falls back from a rate-limited E2B to another provider", async () => {
    const f = fakeE2B();
    f.failCreateWith(named("RateLimitError", "429"));
    const bw = new Boxwell({ providers: [new E2BProvider({ sdk: f.sdk, apiKey: "k" }), new MockProvider({ name: "backup" })] });
    expect((await bw.create()).provider).toBe("backup");
  });
});

// ------------------------------------------------------------- Daytona -----

function fakeDaytona() {
  const calls = { create: [] as Record<string, unknown>[], commands: [] as string[], sessions: new Set<string>(), deleted: [] as string[] };
  const live = new Map<string, DaytonaSandboxLike>();
  let createError: Error | undefined;
  let n = 0;

  // Run session commands with a real local sh so quoting/cwd/env are exercised for real.
  const run = (cmd: string) => {
    try {
      return { exitCode: 0, stdout: execFileSync("sh", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] }).toString(), stderr: "" };
    } catch (e) {
      const err = e as { status: number; stdout: Buffer; stderr: Buffer };
      return { exitCode: err.status, stdout: err.stdout.toString(), stderr: err.stderr.toString() };
    }
  };

  const makeBox = (id: string, labels: Record<string, string>): DaytonaSandboxLike => {
    const files = new Map<string, Buffer>();
    const pending = new Map<string, string>();
    return {
      id,
      labels,
      createdAt: "2026-11-28T10:00:00Z",
      async getPreviewLink(port: number) { return { url: `https://${port}-${id}.proxy.daytona.works`, token: "tok" }; },
      process: {
        async executeCommand(c) { calls.commands.push(c); return { exitCode: 0, result: "" }; },
        async createSession(s) { calls.sessions.add(s); },
        async executeSessionCommand(s, req, timeout) {
          calls.commands.push(req.command);
          if (req.command.includes("sleep 99")) {
            if (!req.runAsync && timeout) throw named("DaytonaTimeoutError", "timed out");
          }
          if (req.runAsync) { pending.set("c1", req.command); return { cmdId: "c1" }; }
          return { cmdId: "c0", ...run(req.command) };
        },
        async getSessionCommandLogs(_s, cmdId, onOut, onErr) {
          const cmd = pending.get(cmdId)!;
          if (cmd.includes("sleep 99")) return new Promise<void>(() => {}); // never finishes
          const r = run(cmd);
          r.stdout.split(/(?<=\n)/).forEach(onOut);
          if (r.stderr) onErr(r.stderr);
        },
        async getSessionCommand(_s, cmdId) { return { exitCode: run(pending.get(cmdId)!).exitCode }; },
        async deleteSession(s) { calls.sessions.delete(s); },
      },
      fs: {
        async uploadFile(b, p) { files.set(p, b); },
        async downloadFile(p) {
          const f = files.get(p);
          if (!f) throw named("DaytonaFileNotFoundError", `no ${p}`);
          return f;
        },
      },
      async delete() {
        if (!live.has(id)) throw named("DaytonaNotFoundError");
        live.delete(id);
        calls.deleted.push(id);
      },
    };
  };

  const client: DaytonaClientLike = {
    async create(params) {
      calls.create.push(params);
      if (createError) throw createError;
      const b = makeBox(`dt-${++n}`, params.labels as Record<string, string>);
      live.set(b.id, b);
      return b;
    },
    async get(id) {
      const b = live.get(id);
      if (!b) throw named("DaytonaNotFoundError", `no sandbox ${id}`);
      return b;
    },
    list: async function* (q) {
      for (const b of live.values()) {
        if (Object.entries(q?.labels ?? {}).every(([k, v]) => b.labels[k] === v)) yield b;
      }
    },
  };
  return { client, calls, live, failCreateWith: (e?: Error) => { createError = e; } };
}

describe("DaytonaProvider (fake SDK)", () => {
  it("maps create options (snapshot vs image, network, ttl, resources)", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client, defaultSnapshot: "snap" });
    await p.create({ env: { A: "1" }, metadata: { t: "x" }, timeoutSec: 90 });
    await p.create({ image: "python:3.12", internet: true, resources: { cpu: 2, memoryMb: 1536 } });
    expect(f.calls.create[0]).toMatchObject({ snapshot: "snap", envVars: { A: "1" }, labels: { t: "x" }, networkBlockAll: true, ephemeral: true, ttlMinutes: 2 });
    expect(f.calls.create[1]).toMatchObject({ image: "python:3.12", networkBlockAll: false, resources: { cpu: 2, memory: 2 } });
  });

  it("runs commands with separate stdout/stderr, exit code, cwd and env", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client });
    const { id } = await p.create();
    const r = await p.exec(id, 'echo "$A $(pwd)"; echo err >&2; exit 3', { cwd: "/tmp", env: { A: "it's" } });
    expect(r).toMatchObject({ stdout: "it's /tmp\n", stderr: "err\n", exitCode: 3 });
    expect(f.calls.sessions.size).toBe(0); // session cleaned up
  });

  it("streams output via async session + logs", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client });
    const { id } = await p.create();
    const chunks: string[] = [];
    const r = await p.exec(id, "echo a; echo b", { onStdout: (c) => chunks.push(c) });
    expect(chunks).toEqual(["a\n", "b\n"]);
    expect(r).toMatchObject({ stdout: "a\nb\n", exitCode: 0 });
  });

  it("returns 124 on timeout (sync and streaming) and cleans up the session", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client });
    const { id } = await p.create();
    expect((await p.exec(id, "sleep 99", { timeoutSec: 1 })).exitCode).toBe(124);
    expect((await p.exec(id, "sleep 99", { timeoutSec: 0.05, onStdout: () => {} })).exitCode).toBe(124);
    await new Promise((r) => setTimeout(r, 10));
    expect(f.calls.sessions.size).toBe(0);
  });

  it("writes files into auto-created parent dirs and reads them back", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client });
    const { id } = await p.create();
    await p.writeFile(id, "/work/my dir/a.bin", new Uint8Array([0, 255, 10]));
    expect(f.calls.commands).toContain("mkdir -p '/work/my dir'");
    expect(Array.from(await p.readFile(id, "/work/my dir/a.bin"))).toEqual([0, 255, 10]);
    await expect(p.readFile(id, "/nope")).rejects.toMatchObject({ retryable: false });
  });

  it("tags, lists and builds preview URLs with the auth header", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client });
    const { id } = await p.create({ metadata: { team: "a" } });
    expect(f.calls.create[0]).toMatchObject({ labels: { team: "a", boxwell: "1" } });
    expect(await p.list()).toEqual([{ id, provider: "daytona", createdAt: new Date("2026-11-28T10:00:00Z"), metadata: { team: "a" } }]);
    expect(await p.getPortUrl(id, 8080)).toEqual({
      port: 8080, url: `https://8080-${id}.proxy.daytona.works`, headers: { "X-Daytona-Preview-Token": "tok" },
    });
  });

  it("classifies errors and treats destroy of a missing sandbox as success", async () => {
    const f = fakeDaytona();
    const p = new DaytonaProvider({ client: f.client });
    for (const [name, retryable] of [["DaytonaRateLimitError", true], ["DaytonaServiceUnavailableError", true], ["DaytonaBadRequestError", false]] as const) {
      f.failCreateWith(named(name));
      await expect(p.create()).rejects.toMatchObject({ provider: "daytona", retryable });
    }
    f.failCreateWith(undefined);
    const { id } = await p.create();
    await p.destroy(id);
    await expect(p.destroy(id)).resolves.toBeUndefined();
    expect(f.calls.deleted).toEqual([id]);
    expect(await p.healthCheck()).toBe(true);
  });
});
