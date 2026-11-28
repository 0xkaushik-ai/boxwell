import { execSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerProvider } from "../src/providers/docker.js";
import { ProviderError } from "../src/types.js";

const dockerAvailable = (() => {
  try { execSync("docker info", { stdio: "ignore" }); return true; } catch { return false; }
})();

describe.skipIf(!dockerAvailable)("DockerProvider", () => {
  const p = new DockerProvider();
  const created: string[] = [];
  const box = async (opts = {}) => { const s = await p.create(opts); created.push(s.id); return s; };

  beforeAll(() => { execSync("docker pull -q alpine:3", { stdio: "ignore" }); }, 120_000);
  afterAll(async () => { await Promise.all(created.map((id) => p.destroy(id))); });

  it("passes health check", async () => {
    expect(await p.healthCheck()).toBe(true);
  });

  it("creates, execs and destroys", async () => {
    const s = await box();
    expect(s.provider).toBe("docker");
    const r = await p.exec(s.id, "echo hello");
    expect(r).toMatchObject({ stdout: "hello\n", exitCode: 0 });
    await p.destroy(s.id);
    await expect(p.exec(s.id, "true")).rejects.toBeInstanceOf(ProviderError);
  });

  it("returns non-zero exit codes without throwing", async () => {
    const s = await box();
    const r = await p.exec(s.id, "echo oops >&2; exit 3");
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toBe("oops\n");
  });

  it("applies create env, exec env and cwd", async () => {
    const s = await box({ env: { A: "1" } });
    const r = await p.exec(s.id, 'echo "$A $B $(pwd)"', { env: { B: "2" }, cwd: "/tmp" });
    expect(r.stdout).toBe("1 2 /tmp\n");
  });

  it("round-trips text and binary files", async () => {
    const s = await box();
    await p.writeFile(s.id, "/work/dir with space/a.txt", "hi there");
    expect(Buffer.from(await p.readFile(s.id, "/work/dir with space/a.txt")).toString()).toBe("hi there");

    const bin = new Uint8Array([0, 1, 2, 255, 254, 10, 13]);
    await p.writeFile(s.id, "/work/b.bin", bin);
    expect(Array.from(await p.readFile(s.id, "/work/b.bin"))).toEqual(Array.from(bin));
  });

  it("throws on missing file", async () => {
    const s = await box();
    await expect(p.readFile(s.id, "/nope")).rejects.toBeInstanceOf(ProviderError);
  });

  it("streams output", async () => {
    const s = await box();
    const chunks: string[] = [];
    await p.exec(s.id, "echo a; sleep 0.2; echo b", { onStdout: (c) => chunks.push(c) });
    expect(chunks.join("")).toBe("a\nb\n");
  });

  it("has no network by default", async () => {
    const s = await box();
    const r = await p.exec(s.id, "wget -q -T 2 -O- http://1.1.1.1 >/dev/null 2>&1; echo $?");
    expect(r.stdout.trim()).not.toBe("0");
  });

  it("enforces exec timeout", async () => {
    const s = await box();
    const r = await p.exec(s.id, "sleep 10", { timeoutSec: 1 });
    expect(r.exitCode).toBe(124);
    expect(r.durationMs).toBeLessThan(5000);
  });

  it("removes itself when lifetime timeout elapses", async () => {
    const s = await box({ timeoutSec: 1 });
    await new Promise((r) => setTimeout(r, 2500));
    await expect(p.exec(s.id, "true")).rejects.toBeInstanceOf(ProviderError);
  }, 10_000);

  it("destroy is idempotent", async () => {
    const s = await box();
    await p.destroy(s.id);
    await expect(p.destroy(s.id)).resolves.toBeUndefined();
  });
});
