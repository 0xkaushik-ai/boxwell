/**
 * Egress allowlists: a sandbox may reach only the listed domains.
 *
 * Enforcement does not rely on the sandbox cooperating. The sandbox gets no route to the
 * outside world at all (Docker: an `--internal` network; Kubernetes: NetworkPolicy), and the
 * only thing it can reach is a small HTTP(S) proxy that runs next to it. The proxy:
 * - allows CONNECT (HTTPS) and plain HTTP only to allowlisted hosts and ports (80/443 by default),
 * - resolves names itself and refuses private, loopback, link-local and metadata addresses,
 *   so an allowlisted name that resolves to an internal IP (DNS rebinding) is still blocked,
 * - logs every decision as one JSON line on stdout (read it with Sandbox.egressLog()).
 * Tools that ignore HTTP(S)_PROXY simply get no network, which fails closed.
 */
import { ProviderError, type EgressLogEntry } from "./types.js";

export type { EgressLogEntry } from "./types.js";

/** Port the egress proxy listens on, inside the sandbox's private network. */
export const EGRESS_PROXY_PORT = 47128;
/** Image the proxy runs in (plain Node, no dependencies). */
export const DEFAULT_EGRESS_PROXY_IMAGE = "node:24-alpine";

const RULE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:\d{1,5})?$/;

/**
 * Validate and normalise an allowlist: "example.com", "*.example.com" (subdomains only),
 * optionally with ":port" (default ports 80 and 443). Throws a non-retryable error on bad input.
 */
export function normalizeEgressAllow(allow: readonly string[]): string[] {
  if (!Array.isArray(allow)) throw new ProviderError("egress.allow must be an array of domains", "boxwell", false);
  const out = new Set<string>();
  for (const raw of allow) {
    const e = String(raw).trim().toLowerCase().replace(/\.(?=$|:)/, "");
    const port = /:(\d+)$/.exec(e)?.[1];
    if (!RULE.test(e) || e === "*" || (port && (Number(port) < 1 || Number(port) > 65535))) {
      throw new ProviderError(`invalid egress rule "${raw}": use a domain like "pypi.org" or "*.pythonhosted.org", optionally with ":port"`, "boxwell", false);
    }
    out.add(e);
  }
  return [...out];
}

/** Whether `rule` (from a request) is within `ceiling` (from a policy): same rule, or a subdomain of a wildcard. */
export function egressRuleCovered(rule: string, ceiling: readonly string[]): boolean {
  const [host, port] = splitRule(rule);
  return ceiling.some((c) => {
    const [ch, cp] = splitRule(c);
    if ((cp ?? "") !== (port ?? "")) return false;
    if (ch === host) return true;
    if (!ch.startsWith("*.")) return false;
    const suffix = ch.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  });
}

function splitRule(rule: string): [string, string | undefined] {
  const m = /^(.*?)(?::(\d+))?$/.exec(rule)!;
  return [m[1], m[2]];
}

/** Environment that points common tools (curl, wget, pip, npm, Python, Node fetch) at the proxy. */
export function proxyEnv(proxyUrl: string): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1",
    NODE_USE_ENV_PROXY: "1",
  };
}

/** Parse the proxy's stdout into log entries (ignores anything else). */
export function parseEgressLog(stdout: string): EgressLogEntry[] {
  const out: EgressLogEntry[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line) as EgressLogEntry & { event?: string };
      if (e.kind === "connect" || e.kind === "http") out.push(e);
    } catch { /* not ours */ }
  }
  return out;
}

/**
 * Configuration passed to the proxy through its environment.
 * - BOXWELL_EGRESS_ALLOW: JSON array of normalised rules
 * - BOXWELL_EGRESS_FORWARD: JSON array of { listen, host, port } TCP forwards (Docker port publishing)
 * - BOXWELL_EGRESS_LIFETIME_SEC: exit after this long (matches the sandbox lifetime)
 * - BOXWELL_EGRESS_ALLOW_PRIVATE=1: tests only — allow private addresses
 */
export function proxyConfigEnv(opts: { allow: string[]; forward?: { listen: number; host: string; port: number }[]; lifetimeSec?: number }): Record<string, string> {
  return {
    BOXWELL_EGRESS_ALLOW: JSON.stringify(opts.allow),
    BOXWELL_EGRESS_PORT: String(EGRESS_PROXY_PORT),
    ...(opts.forward?.length ? { BOXWELL_EGRESS_FORWARD: JSON.stringify(opts.forward) } : {}),
    ...(opts.lifetimeSec ? { BOXWELL_EGRESS_LIFETIME_SEC: String(opts.lifetimeSec) } : {}),
  };
}

/**
 * The proxy itself: dependency-free CommonJS, run with `node -e`.
 * Kept small on purpose so it can be read and audited in one sitting.
 */
export const EGRESS_PROXY_SCRIPT = String.raw`
"use strict";
const http = require("http"), net = require("net"), dns = require("dns");
const env = process.env;
const rules = JSON.parse(env.BOXWELL_EGRESS_ALLOW || "[]").map((r) => {
  const m = /^(\*\.)?(.*?)(?::(\d+))?$/.exec(r);
  return { wild: !!m[1], host: m[2], port: m[3] ? Number(m[3]) : 0 };
});
const allowPrivate = env.BOXWELL_EGRESS_ALLOW_PRIVATE === "1";
const PORT = Number(env.BOXWELL_EGRESS_PORT || 47128);

const blocked = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32]]) blocked.addSubnet(a, p, "ipv6");

// Note: BlockList also matches IPv4 addresses against IPv4-mapped IPv6 rules, so never add ::ffff:0:0/96
// here (it would block every IPv4 address). Dotted mapped addresses are unwrapped below instead.
function isPrivate(ip) {
  const v = net.isIP(ip);
  if (!v) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return blocked.check(mapped[1], "ipv4");
  return blocked.check(ip, v === 4 ? "ipv4" : "ipv6");
}

function allowed(host, port) {
  return rules.some((r) => (r.port ? port === r.port : port === 443 || port === 80) &&
    (r.wild ? host.endsWith("." + r.host) : host === r.host));
}

function log(o) { process.stdout.write(JSON.stringify(Object.assign({ ts: new Date().toISOString() }, o)) + "\n"); }

/**
 * IPv4 first (many container networks have no IPv6 route), retrying transient failures of a slow
 * upstream resolver; IPv6 only for hosts without an IPv4 address.
 */
function resolve(host, tries, cb) {
  dns.lookup(host, { all: true, family: 4 }, (err, a4) => {
    if (!err && a4.length) return cb(null, a4);
    if (err && err.code === "EAI_AGAIN" && tries < 4) return setTimeout(() => resolve(host, tries + 1, cb), 250);
    dns.lookup(host, { all: true, family: 6 }, (err6, a6) => (err6 ? cb(err || err6) : cb(null, a6)));
  });
}

/** dns.lookup replacement that never returns a private address (unless allowed for tests). */
function safeLookup(host, opts, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  resolve(host, 0, (err, addrs) => {
    if (err) return cb(err);
    const ok = addrs.filter((a) => allowPrivate || !isPrivate(a.address));
    if (!ok.length) { const e = new Error(host + " resolves to a private address"); e.code = "EBLOCKED"; return cb(e); }
    if (opts && opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}

/** Returns a reason string if the destination is refused, else undefined. */
function check(host, port) {
  if (!host || !(port > 0 && port < 65536)) return "bad destination";
  if (!allowed(host, port)) return "not in allowlist";
  if (net.isIP(host) && !allowPrivate && isPrivate(host)) return "private address";
}

function normHost(h) { return String(h || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, ""); }

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url); } catch { res.writeHead(400); return res.end("boxwell egress proxy: absolute URL required\n"); }
  if (u.protocol !== "http:") { res.writeHead(400); return res.end("boxwell egress proxy: only http:// here; use CONNECT for https\n"); }
  const host = normHost(u.hostname), port = Number(u.port || 80);
  const why = check(host, port);
  if (why) {
    log({ kind: "http", host, port, allowed: false, reason: why });
    res.writeHead(403, { "content-type": "text/plain" });
    return res.end("boxwell: " + host + ":" + port + " blocked (" + why + ")\n");
  }
  const headers = Object.assign({}, req.headers);
  delete headers["proxy-authorization"]; delete headers["proxy-connection"];
  const up = http.request({ host, port, method: req.method, path: u.pathname + u.search, headers, lookup: safeLookup, autoSelectFamily: false }, (r) => {
    log({ kind: "http", host, port, allowed: true });
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => {
    const priv = e.code === "EBLOCKED";
    log({ kind: "http", host, port, allowed: false, reason: priv ? "private address" : e.message });
    if (!res.headersSent) res.writeHead(priv ? 403 : 502, { "content-type": "text/plain" });
    res.end("boxwell: " + host + ":" + port + " " + (priv ? "blocked (private address)" : "unreachable: " + e.message) + "\n");
  });
  req.pipe(up);
});

server.on("connect", (req, sock, head) => {
  const m = /^\[?([^\]]*?)\]?:(\d+)$/.exec(req.url || "");
  const host = normHost(m && m[1]), port = Number(m && m[2]);
  sock.on("error", () => {});
  const why = check(host, port);
  if (why) {
    log({ kind: "connect", host, port, allowed: false, reason: why });
    return sock.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nboxwell: " + host + ":" + port + " blocked (" + why + ")\n");
  }
  const up = net.connect({ host, port, lookup: safeLookup, autoSelectFamily: false }, () => {
    log({ kind: "connect", host, port, allowed: true });
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) up.write(head);
    up.pipe(sock); sock.pipe(up);
  });
  up.on("error", (e) => {
    const priv = e.code === "EBLOCKED";
    log({ kind: "connect", host, port, allowed: false, reason: priv ? "private address" : e.message });
    sock.end("HTTP/1.1 " + (priv ? "403 Forbidden" : "502 Bad Gateway") + "\r\n\r\n");
  });
  sock.on("close", () => up.destroy());
});

for (const f of JSON.parse(env.BOXWELL_EGRESS_FORWARD || "[]")) {
  net.createServer((c) => {
    const u = net.connect(f.port, f.host);
    c.pipe(u); u.pipe(c);
    c.on("error", () => u.destroy()); u.on("error", () => c.destroy());
  }).listen(f.listen, "0.0.0.0");
}

if (env.BOXWELL_EGRESS_LIFETIME_SEC) setTimeout(() => process.exit(0), (Number(env.BOXWELL_EGRESS_LIFETIME_SEC) + 5) * 1000);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
server.listen(PORT, "0.0.0.0", () => log({ event: "ready", port: PORT }));
`;
