/**
 * The egress proxy script, run locally with this Node binary against a local HTTP server.
 * (The end-to-end tests through real Docker/Kubernetes networks are in the conformance suite.)
 */
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EGRESS_PROXY_SCRIPT, parseEgressLog, proxyConfigEnv } from "../src/egress.js";

const procs: ChildProcess[] = [];
let target: http.Server;
let targetPort: number;

beforeAll(async () => {
  target = http.createServer((req, res) => res.end(`hello ${req.url}`));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  targetPort = (target.address() as AddressInfo).port;
});
afterAll(() => { for (const p of procs) p.kill(); target.close(); });

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** Start the proxy; returns its port and a function returning its stdout so far. */
async function startProxy(allow: string[], extra: Record<string, string> = {}, forward?: { listen: number; host: string; port: number }[]) {
  const port = await freePort();
  const child = spawn(process.execPath, ["-e", EGRESS_PROXY_SCRIPT], {
    env: { ...proxyConfigEnv({ allow, forward }), BOXWELL_EGRESS_PORT: String(port), ...extra },
    stdio: ["ignore", "pipe", "inherit"],
  });
  procs.push(child);
  let out = "";
  child.stdout!.on("data", (b: Buffer) => { out += b.toString(); });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("proxy did not start")), 5000);
    child.stdout!.on("data", () => { if (out.includes('"event":"ready"')) { clearTimeout(t); resolve(); } });
  });
  return { port, log: () => out };
}

/** Send a CONNECT and return the proxy's status line. */
function connect(proxyPort: number, dest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, "127.0.0.1", () => s.write(`CONNECT ${dest} HTTP/1.1\r\nHost: ${dest}\r\n\r\n`));
    let buf = "";
    s.on("data", (b) => { buf += b.toString(); if (buf.includes("\r\n")) { s.destroy(); resolve(buf.split("\r\n")[0]); } });
    s.on("error", reject);
  });
}

/** Plain-HTTP request through the proxy (absolute-form URL). */
function viaProxy(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, path: url, headers: { host: URL.canParse(url) ? new URL(url).host : "x" } }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("egress proxy", () => {
  it("allows only allowlisted host:port (CONNECT and plain HTTP)", async () => {
    const p = await startProxy([`localhost:${targetPort}`], { BOXWELL_EGRESS_ALLOW_PRIVATE: "1" });
    expect(await connect(p.port, `localhost:${targetPort}`)).toBe("HTTP/1.1 200 Connection Established");
    expect(await viaProxy(p.port, `http://localhost:${targetPort}/x`)).toEqual({ status: 200, body: "hello /x" });

    expect(await connect(p.port, "example.com:443")).toBe("HTTP/1.1 403 Forbidden");
    expect((await viaProxy(p.port, "http://example.com/")).status).toBe(403);
    expect(await connect(p.port, `localhost:${targetPort + 1}`)).toBe("HTTP/1.1 403 Forbidden"); // wrong port

    const log = parseEgressLog(p.log());
    expect(log.filter((e) => e.allowed)).toHaveLength(2);
    expect(log.find((e) => e.host === "example.com" && e.kind === "connect")).toMatchObject({ allowed: false, reason: "not in allowlist", port: 443 });
  });

  it("without a port, only 80 and 443 are allowed", async () => {
    const p = await startProxy(["localhost"], { BOXWELL_EGRESS_ALLOW_PRIVATE: "1" });
    expect(await connect(p.port, `localhost:${targetPort}`)).toBe("HTTP/1.1 403 Forbidden");
  });

  it("wildcards match subdomains only", async () => {
    const p = await startProxy(["*.localhost"], { BOXWELL_EGRESS_ALLOW_PRIVATE: "1" });
    expect(await connect(p.port, "localhost:443")).toBe("HTTP/1.1 403 Forbidden");
    expect(await connect(p.port, "evil-localhost:443")).toBe("HTTP/1.1 403 Forbidden");
  });

  it("blocks allowlisted names that resolve to private addresses, and private IP literals", async () => {
    const p = await startProxy([`localhost:${targetPort}`, `127.0.0.1:${targetPort}`, "169.254.169.254", "[::1]"]);
    expect(await connect(p.port, `localhost:${targetPort}`)).toBe("HTTP/1.1 403 Forbidden");
    expect(await connect(p.port, `127.0.0.1:${targetPort}`)).toBe("HTTP/1.1 403 Forbidden");
    expect((await viaProxy(p.port, "http://169.254.169.254/latest/meta-data/")).status).toBe(403);
    expect((await viaProxy(p.port, `http://localhost:${targetPort}/`)).status).toBe(403);
    const log = parseEgressLog(p.log());
    expect(log.length).toBeGreaterThanOrEqual(4);
    expect(log.every((e) => !e.allowed && e.reason === "private address")).toBe(true);
  });

  it("does not treat public addresses as private", async () => {
    const p = await startProxy(["1.1.1.1:9"]);
    // Allowed and public: the proxy tries to connect (200, or 502 when there is no route) — never 403.
    // A refusal is immediate; a public address is dialled (and may hang offline), so "pending" also passes.
    const first = await Promise.race([connect(p.port, "1.1.1.1:9"), new Promise<string>((r) => setTimeout(() => r("pending"), 1500))]);
    expect(first).not.toBe("HTTP/1.1 403 Forbidden");
    expect(parseEgressLog(p.log()).some((e) => e.reason === "private address")).toBe(false);
  });

  it("rejects malformed requests", async () => {
    const p = await startProxy(["example.com"]);
    expect((await viaProxy(p.port, "/relative")).status).toBe(400);
    expect(await connect(p.port, "example.com")).toBe("HTTP/1.1 403 Forbidden"); // no port
  });

  it("forwards published ports to the sandbox", async () => {
    const listen = await freePort();
    await startProxy([], {}, [{ listen, host: "127.0.0.1", port: targetPort }]);
    const body = await new Promise<string>((resolve, reject) => {
      http.get(`http://127.0.0.1:${listen}/fwd`, (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve(b)); }).on("error", reject);
    });
    expect(body).toBe("hello /fwd");
  });

  it("exits on its own after the sandbox lifetime", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ["-e", EGRESS_PROXY_SCRIPT.replace("+ 5) * 1000", "+ 0) * 1000")], {
      env: { ...proxyConfigEnv({ allow: [], lifetimeSec: 1 }), BOXWELL_EGRESS_PORT: String(port) }, stdio: "ignore",
    });
    procs.push(child);
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    expect(code).toBe(0);
  });
});
