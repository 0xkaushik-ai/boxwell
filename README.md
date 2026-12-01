# Boxwell

[![CI](https://github.com/0xkaushik-ai/boxwell/actions/workflows/ci.yml/badge.svg)](https://github.com/0xkaushik-ai/boxwell/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Secure sandboxes for AI agents — on your laptop, your own Kubernetes cluster, or the cloud.**

AI agents write code, and that code has to run somewhere that can't hurt you. Boxwell gives your agent one API (TypeScript SDK or
MCP server) for isolated sandboxes that are **locked down by default** — no network, no Linux capabilities, no credentials inside,
a lifetime enforced outside your process — plus the controls you need before letting an agent loose:

- **MicroVMs on your own cluster** (Kata Containers): every sandbox gets its own kernel.
- **Domain allowlists**: "may reach PyPI and nothing else", enforced outside the sandbox.
- **Policy, human approvals and an audit log** for every command, file and port.

Run sandboxes locally with Docker or Podman, self-hosted on Kubernetes, or on cloud providers — and switch with one line.

```ts
import { Boxwell, DockerProvider, KubernetesProvider, jsonlAuditLog } from "boxwell";

const bw = new Boxwell({
  providers: [new KubernetesProvider({ runtimeClassName: "kata-clh-runtime-rs" }), new DockerProvider()],
  policy: { internet: "deny", rules: [{ action: "command", match: "^git push", decision: "ask" }] },
  audit: jsonlAuditLog("audit.jsonl"),
});

// A microVM sandbox that can reach PyPI — and nothing else.
const box = await bw.create({ preset: "python", requires: { isolation: "microvm" }, egress: { allow: ["pypi.org", "*.pythonhosted.org"] } });
await box.exec("pip install -q requests");                 // exit 0  ✅ allowed
await box.exec("wget -q -O- https://attacker.example");    // exit 1  ❌ blocked by the egress proxy
await box.exec("git push origin main");                    // throws PolicyError: needs a human's approval
await box.destroy();                                       // every step above is in audit.jsonl
```

> **Status: 0.1.0, early but tested.** Docker, Podman, Kubernetes and Kubernetes + Kata microVMs pass the same conformance suite
> against the real engines on every push (CI) — including egress allowlists enforced on real networks. gVisor, E2B and Daytona are
> built but **not yet verified** — see [Providers](#providers).

---

## Quick start: give your agent a sandbox (60 seconds)

Needs Node.js ≥ 22 and Docker running. Add the MCP server to Claude Code:

```bash
claude mcp add boxwell -- npx -y -p github:0xkaushik-ai/boxwell boxwell-mcp
```

Then ask Claude to *"create a python sandbox that can only reach PyPI, install requests and fetch example.com"* — it gets the install
and is blocked on the fetch. Every sandbox it creates has no network unless it asks for one, and is destroyed when the session ends.
Add `BOXWELL_POLICY=policy.json` and `BOXWELL_AUDIT_LOG=audit.jsonl` for rules, approval prompts and an audit trail. Works the same in Cursor, Claude Desktop and any
other MCP client — see [MCP server](#mcp-server).

## What makes it different

| | |
|---|---|
| 🔒 **Secure by default** | No network unless you ask — and when you do, it can be **only the domains you list** (`egress: { allow: ["pypi.org"] }`), enforced outside the sandbox. All Linux capabilities dropped, no privilege escalation, PID limits (Docker/Podman), and a lifetime (`timeoutSec`) enforced by the engine or cluster even if your process crashes. On Kubernetes: no service-account token, and NetworkPolicies that keep even internet-enabled sandboxes away from private ranges, the cluster API, other sandboxes and the cloud metadata endpoint. |
| 🧱 **Isolation you can require** | Every provider declares its isolation level (`container < gvisor < microvm`). Ask for `isolation: "microvm"` before running untrusted code and Boxwell will never fall back to a plain container. **MicroVMs on your own cluster** with Kata Containers: each sandbox gets its own kernel. |
| 🛡️ **Policy, approvals, audit log** | One policy for every provider: isolation floor, internet off/ask, domain ceiling, max lifetime, and rules for commands, files and ports (`allow` / `ask` / `deny`). "Ask" goes to your approver — or, over MCP, to the human as an approval prompt. Every operation lands in an audit log. |
| 🏠 **Self-hostable** | Docker, Podman and Kubernetes adapters need no cloud account, no API key and no extra dependencies — your code never leaves your infrastructure. |
| ✅ **Verified, not just written** | Every adapter must pass one shared conformance suite (files, streaming, timeouts, background processes, ports, network-off, egress allowlist: no bypass, no DNS) against the real backend. The status table below says exactly what is verified. |
| 🔀 **One API, many providers** | Same calls everywhere; portable presets (`python`, `node`, `base`); automatic fallback when a provider is down; `fastest` / `cheapest` routing; a built-in benchmark harness. |
| 🤖 **Agent-ready** | Background processes, dev-server ports reachable from your machine, directory listing — plus an MCP server with 14 tools. |

## Install

> Boxwell is **not on npm yet** — install it straight from GitHub (it builds itself on install).
> Once it is published, `github:0xkaushik-ai/boxwell` becomes just `boxwell` everywhere below.

```bash
npm install github:0xkaushik-ai/boxwell
# cloud providers are optional peer dependencies — install the ones you use:
npm install e2b              # for E2BProvider
npm install @daytonaio/sdk   # for DaytonaProvider
```

Requires Node.js ≥ 22. Local providers need Docker or Podman; the Kubernetes provider needs `kubectl` and a cluster.

## Providers

| Provider | Name | Class | Isolation | Persist | Ports | Status |
|---|---|---|---|---|---|---|
| Docker (local) | `docker` | `DockerProvider` | `container` (shared kernel) | – | ✅ | ✅ Conformance suite in CI |
| [Podman](https://podman.io) (local, rootless) | `podman` | `PodmanProvider` | `container` | – | ✅ | ✅ Conformance suite in CI |
| [Kubernetes](https://kubernetes.io) (self-hosted) | `kubernetes` | `KubernetesProvider` | `container`; `gvisor` / `microvm` via RuntimeClass | – | ✅ | ✅ Conformance suite in CI (minikube + Calico) |
| Kubernetes + [Kata Containers](https://katacontainers.io) | `kubernetes-kata` | `KubernetesProvider({ runtimeClassName: "kata-clh-runtime-rs" })` | `microvm` (own kernel, Cloud Hypervisor) | – | ✅ | ✅ Conformance suite in CI (minikube + Kata 4.4 on a KVM runner) |
| Docker + [gVisor](https://gvisor.dev) (local) | `gvisor` | `GVisorProvider` | `gvisor` (user-space kernel) | – | ✅ | 🧪 Experimental — unit-tested; not yet run on a real runsc engine |
| Podman + gVisor (local) | `podman-gvisor` | `PodmanProvider({ runtime: "runsc" })` | `gvisor` | – | ✅ | 🧪 Experimental — as above |
| Kubernetes + gVisor | `kubernetes-gvisor` | `KubernetesProvider({ runtimeClassName: "gvisor" })` | `gvisor` | – | ✅ | 🧪 Experimental — needs a cluster with the gVisor RuntimeClass |
| [E2B](https://e2b.dev) | `e2b` | `E2BProvider` | `microvm` (Firecracker) | ✅ | ✅ | 🧪 Experimental — tested with fakes; not yet verified against the live API |
| [Daytona](https://daytona.io) | `daytona` | `DaytonaProvider` | `container` | ✅ | ✅ | 🧪 Experimental — tested with fakes; not yet verified against the live API |
| Mock (in-memory) | – | `MockProvider` | configurable | – | optional | ✅ For tests & demos |

Credentials are read from `E2B_API_KEY` and `DAYTONA_API_KEY` (or passed to the constructor).
Adding a provider = one class implementing the `SandboxProvider` interface (`src/types.ts`), plus one call to the conformance suite (`tests/conformance.ts`).

> **Security note:** plain Docker/Podman containers share the host kernel. Boxwell applies strict defaults (no network, all capabilities dropped,
> `no-new-privileges`, PID limit), but **don't run hostile code in a plain container** — require `isolation: "gvisor"` or `"microvm"` (below).

### Local strong isolation with gVisor

gVisor's `runsc` runtime puts a user-space kernel between the code and your host kernel — no cloud account or API key needed.

```bash
# install runsc: https://gvisor.dev/docs/user_guide/install/  then register it with Docker:
sudo runsc install && sudo systemctl restart docker
docker run --rm --runtime=runsc alpine dmesg | head -1   # "Starting gVisor..."
```

```ts
import { Boxwell, GVisorProvider, PodmanProvider } from "boxwell";
const bw = new Boxwell({ providers: [new GVisorProvider(), new PodmanProvider()] });
```

Podman needs no daemon and runs rootless (`sudo apt install podman`). Short image names like `python:3.12-alpine`
are qualified to `docker.io/library/…` automatically.

### Self-hosted on Kubernetes

`KubernetesProvider` runs one hardened pod per sandbox on your own cluster, through `kubectl` (no extra dependencies):

```ts
import { KubernetesProvider } from "boxwell";
new KubernetesProvider();                                   // current kubectl context, namespace "boxwell"
new KubernetesProvider({ runtimeClassName: "gvisor" });     // name "kubernetes-gvisor", isolation "gvisor" (Kata → "microvm")
```

- Pods drop every capability, disallow privilege escalation, use the RuntimeDefault seccomp profile, and get **no service-account token**.
- Boxwell installs NetworkPolicies in its namespace: **no network by default**; with `internet: true` only the public internet and DNS —
  never private ranges, the cluster API, other sandboxes or the cloud metadata endpoint (`169.254.169.254`).
  ⚠️ This needs a network plugin that **enforces** NetworkPolicy (Calico, Cilium, …); e.g. `minikube start --cni=calico`.
- Ports are reached with `kubectl port-forward` on `127.0.0.1`, so a sandbox can serve a dev server without any network access.
- Lifetime (`timeoutSec`) is enforced by the cluster (`activeDeadlineSeconds`), even if your process crashes.

### MicroVMs on your own cluster (Kata Containers)

With [Kata Containers](https://katacontainers.io) every sandbox pod is a lightweight VM with **its own kernel**, so a kernel
exploit inside the sandbox does not reach your node. Needs nodes with KVM (bare metal or nested virtualization).

```bash
helm install kata-deploy oci://ghcr.io/kata-containers/kata-deploy-charts/kata-deploy --version 4.4.0 -n kube-system --wait
kubectl get runtimeclass        # kata-clh-runtime-rs, kata-qemu-runtime-rs, ...
```

```ts
const bw = new Boxwell({ providers: [
  new KubernetesProvider({ runtimeClassName: "kata-clh-runtime-rs" }), // name "kubernetes-kata-clh-runtime-rs", isolation "microvm"
  new DockerProvider(),
]});
await bw.create({ requires: { isolation: "microvm" } });           // never falls back to a plain container
```

Ports work too: `kubectl port-forward` can't reach into a VM, so for microVM runtimes Boxwell tunnels each connection through
`kubectl exec` (needs `nc` or `python3` in the image; the presets have both). In the MCP server: `BOXWELL_PROVIDERS=kubernetes-kata`. Verified in CI on minikube (Docker driver, containerd) with Kata 4.4.0 and
Cloud Hypervisor (`kata-clh-runtime-rs`); the QEMU runtime classes did not boot under minikube's Docker driver in our tests.

## Egress allowlists

Most agents don't need the whole internet — they need `pip install` or one API. Give them exactly that:

```ts
const box = await bw.create({ preset: "python", egress: { allow: ["pypi.org", "*.pythonhosted.org"] } });
await box.exec("pip install requests");          // works
await box.exec("curl https://attacker.example"); // blocked
await box.egressLog();                           // [{ host: "pypi.org", allowed: true }, { host: "attacker.example", allowed: false, ... }]
```

How it is enforced — without trusting anything inside the sandbox:

- The sandbox has **no route out** (Docker/Podman: a private `--internal` network; Kubernetes: NetworkPolicy) and **no external DNS**.
- The only thing it can reach is a small, dependency-free egress proxy ([`src/egress.ts`](src/egress.ts), ~150 lines) running next to it,
  non-root, read-only, with no capabilities. `HTTP(S)_PROXY` is set for you, so curl, pip, npm, Python and Node just work.
- The proxy allows only listed hosts (`*.domain` = subdomains, default ports 80/443, `host:port` for others), resolves names itself
  and **refuses private, loopback, link-local and metadata addresses** — an allowlisted name pointing at an internal IP is still blocked.
- Tools that ignore the proxy simply get no network: it fails closed. Raw TCP, UDP and DNS tunnelling have nowhere to go.
- Providers that can't enforce an allowlist (E2B, Daytona today) are never chosen for such a sandbox.

Bonus: on Docker/Podman, `ports` now work **without** giving the sandbox network — the proxy publishes them.

## Security policy, approvals and audit log

```ts
import { Boxwell, jsonlAuditLog } from "boxwell";

const bw = new Boxwell({
  providers,
  policy: {
    isolation: "microvm",                         // floor for every sandbox
    internet: "deny",                             // unrestricted internet: "allow" | "ask" | "deny"
    allowedDomains: ["pypi.org", "*.pythonhosted.org", "registry.npmjs.org"], // ceiling for egress allowlists
    maxTimeoutSec: 3600,                          // also the default lifetime
    rules: [                                      // first match wins; default "allow" (set default: "deny" for allowlist mode)
      { action: "command", match: "^git push", decision: "ask", reason: "publishes code" },
      { action: "command", match: "\\brm -rf /($|\\s)", decision: "deny" },
      { action: ["writeFile", "readFile"], match: "^/etc/", decision: "deny" },
      { action: "exposePort", match: "^22$", decision: "deny" },
    ],
  },
  approve: async (req) => askOnSlack(`${req.action}: ${req.target} — ${req.reason}`), // "ask" decisions; none = deny
  audit: jsonlAuditLog("boxwell-audit.jsonl"),     // one JSON line per operation, allowed or denied
});
```

- Actions: `create` (matches the image or `preset:<name>`), `command` (exec and background processes), `writeFile`, `readFile`,
  `listFiles`, `exposePort`, `killProcess`, `destroy`.
- Approvals **fail closed**: no approver, an approver that throws, or anything but `true` denies. Denials throw `PolicyError` and are never retried on another provider.
- Audit records: time, operation, target, provider, sandbox, decision and who decided (policy / rule / approval / default), exit code,
  duration, bytes, error. Env var **values are never logged**, only their names.
- **What is a boundary and what isn't:** isolation, network and lifetime are enforced by the engine — code in the sandbox can't get
  around them. Command and path rules match the *text* of a request; a determined attacker can phrase a command so a pattern misses it.
  Use rules as guardrails and approval triggers, and rely on isolation + egress allowlists as the wall.

## Routing

```ts
const bw = new Boxwell({
  providers: [e2b, daytona, docker],
  strategy: "cheapest",          // "priority" (default) | "fastest" | "cheapest" | "round-robin"
  fallback: true,                // default
  cooldownMs: 30_000,            // skip a failing provider for a while (still used as last resort)
  onEvent: (e) => console.log(e) // create / create_failed / exec / destroy (+ lifetime & estimated cost)
});

await bw.create({ requires: { persist: true } }); // only providers with that capability
await bw.create({ requires: { isolation: "gvisor" } }); // gVisor or stronger (microVM): never a plain container
await bw.create({ ports: [3000] });               // implies requires.ports
await bw.create({ provider: "docker" });          // force one
```

- **Fallback happens only at create time and only on retryable errors** — outages, rate limits, timeouts, network and auth errors.
  Invalid requests (bad image, bad arguments) fail immediately because they would fail everywhere.
  A running sandbox is never moved silently: it has state.
- Isolation levels are ordered `container < gvisor < microvm`; fallback never downgrades below what you required.
- If nothing works you get a `RoutingError` listing every attempt.
- `bw.getStats()`, `bw.health()`, `bw.list()`, `bw.connect(provider, id)`, `bw.destroyAll()`.

## Presets: portable environments

`image` is provider-specific (a Docker image means nothing to E2B). Use a **preset** instead and every provider picks its own
image or template for it — so fallback and switching providers keep working:

| Preset | Guarantees | Docker / gVisor / Podman / Kubernetes | E2B | Daytona |
|---|---|---|---|---|
| `base` | POSIX `sh` + coreutils | `alpine:3` | `base` template | default snapshot |
| `python` | `python3` + `pip` | `python:3.12-alpine` | `base` template | default snapshot |
| `node` | `node` + `npm` | `node:24-alpine` | `base` template | default snapshot |

```ts
await bw.create({ preset: "node" });                                   // routes only to providers that support it
new DockerProvider({ presets: { python: "python:3.13-slim" } });       // override a mapping per provider
```

Each preset's guarantee is checked by a test against real Docker (and against E2B/Daytona once API keys are set —
those mappings are **not yet verified live**). Passing both `preset` and `image` is an error.

## Sandbox API

```ts
const box = await bw.create({ image: "python:3.12-alpine", ports: [8000], internet: true, env: { DEBUG: "1" } });

await box.exec("pip --version", { cwd: "/", env: {}, timeoutSec: 30, onStdout: (c) => process.stdout.write(c) });
await box.writeFile("/site/index.html", "<h1>hi</h1>");   // string or Uint8Array; parent dirs created
await box.readText("/site/index.html");
await box.listFiles("/site");                            // [{ name, path, type, size }]

const p = await box.startProcess("python3 -m http.server 8000", { cwd: "/site" });
await box.waitForPort(8000);
const { url, headers } = await box.getPortUrl(8000);     // reachable from your machine
await box.processLogs(p.id);  await box.listProcesses();  await box.killProcess(p.id);

await box.destroy();
```

Defaults are secure: **no network** unless `internet: true`, and every sandbox you give `timeoutSec` destroys itself even if your process crashes.
Background processes, file listing and port waiting are implemented once on top of `exec`, so they behave identically on every provider.

## MCP server

`boxwell-mcp` exposes the router as 14 MCP tools (`sandbox_create`, `sandbox_exec`, `sandbox_write_file`, `sandbox_read_file`,
`sandbox_list_files`, `sandbox_start_process`, `sandbox_list_processes`, `sandbox_process_logs`, `sandbox_kill_process`,
`sandbox_get_port_url`, `sandbox_egress_log`, `sandbox_list`, `sandbox_destroy`, `providers_status`), with read-only / destructive annotations.
`sandbox_create` takes `preset`, `isolation` and `allowDomains` arguments, so an agent can ask for a microVM that may only reach PyPI.

With `BOXWELL_POLICY` set, requests the policy marks `ask` are shown **to the human as an approval prompt** in the MCP client
(elicitation). Clients that can't show prompts get a clear denial, never a silent allow.

```bash
# Claude Code
claude mcp add boxwell -- npx -y -p github:0xkaushik-ai/boxwell boxwell-mcp
```

```json
{
  "mcpServers": {
    "boxwell": {
      "command": "npx",
      "args": ["-y", "-p", "github:0xkaushik-ai/boxwell", "boxwell-mcp"],
      "env": { "BOXWELL_PROVIDERS": "docker", "E2B_API_KEY": "…" }
    }
  }
}
```

| Env var | Default |
|---|---|
| `BOXWELL_PROVIDERS` | `docker` + each cloud provider whose key is set. Names: `docker`, `gvisor`, `podman`, `podman-gvisor`, `kubernetes`, `kubernetes-gvisor`, `kubernetes-kata`, `e2b`, `daytona` |
| `BOXWELL_STRATEGY` | `priority` |
| `BOXWELL_DOCKER_IMAGE` | `python:3.12-alpine` (docker, gvisor, podman and kubernetes) |
| `BOXWELL_DEFAULT_TIMEOUT_SEC` | `3600` |
| `BOXWELL_KEEP_ON_EXIT` | off — sandboxes created in a session are destroyed when the client disconnects |
| `BOXWELL_DEBUG` | off — logs routing events to stderr |
| `BOXWELL_POLICY` | none — path to a JSON policy file (same shape as `policy` above, `match` as strings) |
| `BOXWELL_AUDIT_LOG` | none — path of a JSON-lines audit log |

The `kubernetes` providers use your current `kubectl` context and the `boxwell` namespace (created automatically).
For a different context or namespace, use the SDK: `new KubernetesProvider({ context, namespace })`.

## Benchmarks

```bash
npx -p github:0xkaushik-ai/boxwell boxwell-bench --providers docker,e2b --iterations 10
```

Measures create, first/warm exec, file round-trip, destroy and **time to first output** (p50/p90), success rate and estimated cost,
and writes JSON + Markdown reports. Feed the results back into routing:

```ts
import { runBenchmark, latencyHints } from "boxwell";
const report = await runBenchmark([e2b, docker]);
const bw = new Boxwell({ providers: [e2b, docker], strategy: "fastest", latencyHints: latencyHints(report) });
```

Example (Docker, one Linux machine, 10 runs, ms p50 / p90): time to first output **239 / 275**, create 163 / 186, warm exec 60 / 82.

## Development

```bash
npm install
npm run typecheck
npm test                      # suites for missing engines/keys skip; live cloud tests run when keys are in .env
minikube start --cni=calico   # optional: run the Kubernetes conformance suite against a local cluster
cp .env.example .env          # add E2B_API_KEY / DAYTONA_API_KEY for live tests
npm run demo                  # walkthrough: simulated outage → fallback → run code
npm run mcp                   # MCP server from source
npm run bench -- --providers docker
```

## Roadmap

What changed in each release is in [CHANGELOG.md](CHANGELOG.md).

- Verify gVisor, E2B and Daytona against real engines/APIs (they run the same conformance suite once available)
- Firecracker (kata-fc) and QEMU-based Kata runtime classes; egress allowlists on E2B/Daytona where their APIs allow it
- Policy: resource quotas per agent/session, audit log shipping (OpenTelemetry / SIEM)
- Pause / resume for providers that support it
- Publish to npm

Feedback and issues are very welcome — especially if you run agents on your own infrastructure.

## License

[MIT](LICENSE)
