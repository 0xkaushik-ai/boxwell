# Boxwell — Progress Log

> **Boxwell = secure sandboxes for AI agents** — on your laptop, your own Kubernetes cluster, or the cloud.
> One API (TypeScript SDK + MCP server), locked down by default, every adapter verified against its real backend.
> (Started as "OpenRouter for sandboxes"; repositioned 2026-11-28 after the market check — see Strategy update.)
> This file is updated after every completed phase.

## Current status (2026-11-30)
| Area | State |
|---|---|
| Repo | https://github.com/0xkaushik-ai/boxwell — public, MIT, **CI green on all 4 jobs** (Node 22, Node 24, Kubernetes, Kata) — `8ab566d` |
| Verified on real engines in CI | **Docker, Podman, Kubernetes, Kubernetes + Kata microVMs** — shared 16-check conformance suite (incl. egress) |
| Experimental (built, not verified) | gVisor (Docker / Podman / Kubernetes RuntimeClass), **E2B, Daytona** (need API keys) |
| Security layer | Egress allowlists (enforced outside the sandbox), policy (isolation floor, internet, domain ceiling, lifetime, rules), approvals (incl. MCP prompts), JSON-lines audit log |
| Tests | 255 total: **181 pass** locally (incl. Kubernetes + Kata on the `kata` minikube profile), 74 skip (live cloud, gVisor, local Podman); no leftovers |
| SDK features | Router (4 strategies, fallback, cooldown, isolation routing), presets, exec/files/streaming, background processes, ports |
| MCP server | `boxwell-mcp`, 14 tools, session cleanup, `BOXWELL_POLICY` / `BOXWELL_AUDIT_LOG`, approvals via elicitation |
| Distribution | Install from GitHub; **npm not published** (npm account needs 2FA) |
| Users | **None yet** — README + announcement text ready to share (2026-11-28) |
| Hosted product | Not started on purpose: no gateway, accounts, metering, abuse protection or billing |

**Next, in order**
1. Share the README / announcement; talk to 5–10 people who run agents on their own infrastructure (validate the target user).
2. Live gate: add `E2B_API_KEY` / `DAYTONA_API_KEY` to `.env`, run `npm test` (conformance runs automatically) — needs the user.
3. Publish to npm once 2FA is enabled — needs the user.
4. Verify gVisor (needs `sudo` to install runsc, or the minikube gvisor addon); QEMU/Firecracker Kata classes.

## Guiding decisions
- **TypeScript SDK first**; hosted gateway / billing / dashboard come later.
- **Docker-first development** (free, offline, testable). Cloud adapters with API keys are added once core functionality is done.
- **Cloud-first interface from day one**: everything async and ID-based, capability flags, no Docker-specific concepts in the core. Adding E2B/Daytona must not require changing the core.
- Docker is a **dev / test / self-host** adapter, **not** a hardened sandbox for hostile code (shared kernel).
- **(2026-11-28) Security-first, self-hosted** is the wedge: don't race multi-provider SDKs (ComputeSDK etc.) on provider count.
- **Few adapters, all verified:** a provider counts as supported only when it passes `tests/conformance.ts` against the real backend;
  everything else is labelled 🧪 experimental in the README.
- **Honest claims:** README/announcement only state what tests have shown; examples in the README are executed before publishing.

## Roadmap & status

| Step | Description | Status |
|---|---|---|
| 1 | Project setup + provider interface | ✅ Done (2026-11-28) |
| 2 | Docker adapter | ✅ Done (2026-11-28) |
| 3 | Router: strategies, fallback, logging (+ mock provider) | ✅ Done (2026-11-28) |
| 4 | Demo script + end-to-end tests | ✅ Done (2026-11-28) — **POC complete** |
| 5 | E2B, Daytona adapters | ✅ Built + unit-tested (2026-11-28) — live verification pending API keys |
| 6 | **Gate:** live verification of E2B + Daytona with real keys | ⏸️ Postponed (2026-11-28) — no API keys yet; E2B/Daytona adapters remain **unverified** against real APIs |
| 7 | Core agent features | ✅ Done (2026-11-28) — Docker verified; E2B/Daytona parts unverified live |
| 8 | Pause / resume | ⏸️ Waits for the live gate (needs keys) |
| 9 | MCP server | ✅ Done (2026-11-28) — verified over stdio with real Docker |
| 10 | Benchmark harness | ✅ Done (2026-11-28) — Docker baseline measured; cloud numbers wait for keys |
| 11 | Packaging (README, CI, npm) | ✅ On GitHub (public, CI green) — npm publish ⏸️ paused: npm account needs 2FA (2026-11-28) |
| 12a | Local strong isolation: gVisor + Podman providers, `isolation` routing | ✅ Podman **verified in CI** (2026-11-28); gVisor code + unit tests only (runsc not installed) |
| 13 | Presets: portable environments (`base` / `python` / `node`) | ✅ Done (2026-11-28) — contract verified on Docker; E2B/Daytona mappings unverified live |
| 14 | Shared conformance suite for every provider | ✅ Done (2026-11-28) |
| 15 | Kubernetes provider (self-hosted, hardened, NetworkPolicy) | ✅ Done (2026-11-28) — verified locally + **CI job** (minikube + Calico) |
| 16 | README repositioning + shareable announcement | ✅ Done (2026-11-28) — pushed, CI green |
| 17 | User validation: share + talk to self-hosting agent builders | ⬜ Next |
| 18 | MicroVM on own infra (Kata via RuntimeClass) | ✅ Done (2026-11-30) — Kata 4.4 + Cloud Hypervisor verified locally **and in CI** (KVM runner, 43/43 k8s tests); gVisor still unverified |
| 19 | Security policy: egress allowlist, audit log, approval hooks | ✅ Done (2026-11-30) — egress verified on Docker, Podman (CI), Kubernetes and Kata |
| 12 | 3rd cloud provider (Modal or Vercel Sandbox) | ⬜ Deprioritised (2026-11-28) — needs keys; security/self-hosted work comes first |
| Later | **Stage 3 — Product:** hosted gateway | ⬜ Only if users ask — gateway, accounts, metering, abuse protection, billing all missing |

---

## Roadmap beyond the POC (agreed 2026-11-28)

> POC answered *"can this work?"* — the MVP must answer *"will anyone use it?"*.
> Ship an **open-source SDK + MCP server** to real developers first; hosted gateway / billing only after traction.

### Gate — Step 6: Live verification (~1 day) ⏸️ Postponed
> **2026-11-28:** postponed — no E2B/Daytona keys yet. Work continues Docker-first (Steps 7, 9, 11 need no keys).
> Adapters are checked against real SDK *types* + fakes only. Run this gate as soon as keys exist; Step 8 (pause/resume) waits for it.
- Add `E2B_API_KEY` / `DAYTONA_API_KEY` to `.env`, run `npm test` (4 live tests).
- Fix whatever the real APIs reveal; record real cold-start / exec latencies.
- **Exit criteria:** live tests green on both providers.

### Stage 2 — MVP (~2–4 weeks)
| Step | Work | Why |
|---|---|---|
| 7 | **Core agent features:** background processes, exposed ports / preview URLs, list + reconnect sandboxes, list files/dirs | Real agents run dev servers and long jobs, not just one-shot commands — biggest current gap |
| 8 | **Pause / resume** (`persist` capability) on E2B + Daytona | Long agent sessions; makes capability routing meaningful |
| 9 | **MCP server** (`boxwell-mcp`) | Strongest distribution hook: any agent (Claude, Cursor, …) uses any sandbox, zero code |
| 10 | **Benchmark harness:** cold start, exec latency, failure rate, cost per provider | Real data for the `fastest` strategy; seed of a public leaderboard (differentiator) |
| 11 | **Packaging:** README/docs, CI (GitHub Actions), versioning, npm publish | Adoption is impossible without it |
| 12 | **3rd provider** (Modal or Vercel Sandbox) | Three providers make the router's value obvious |

**Exit criteria:** published on npm, MCP server usable from at least one agent client, 3 providers live-tested, benchmark numbers published.

### Stage 3 — Product (only after real usage / demand)
- Hosted HTTP gateway: one Boxwell API key, provider keys held server-side
- Usage metering + unified billing (markup model), dashboard
- Public provider leaderboard (latency, reliability, price)

### Open decisions (needed before Stage 2)
| Decision | Recommendation | Status |
|---|---|---|
| Open source vs closed | Open source (MIT or Apache-2.0) | ✅ **MIT** (2026-11-28) |
| Name availability (`boxwell` on npm / GitHub) | Check before publishing | ✅ npm: `boxwell` not taken (404 on 2026-11-28); final say at first publish |
| First target user | Teams running AI agents on their own infrastructure, security-sensitive (hypothesis 2026-11-28) | ❓ Not validated — Step 17 |
| GitHub repo location | Needed for CI + publishing | ✅ Personal account: `github.com/0xkaushik-ai/boxwell` (public, created 2026-11-28) |
| MCP packaging | One package vs split | ✅ **One package** (`boxwell` ships both binaries) |

---

## Step 1 — Project setup + provider interface ✅
**Built**
- TypeScript (ESM, strict) + vitest; git repo initialized.
- `src/types.ts` — the core contract:
  - `SandboxProvider`: `create`, `exec`, `writeFile`, `readFile`, `destroy`, `healthCheck`.
  - `Capabilities` (`persist`, `gpu`, `internet`, `maxLifetimeSec`) and `Requirements` for routing.
  - `CreateOptions` (image, env, timeoutSec, resources, internet, metadata), `ExecOptions` (cwd, env, timeout, streaming callbacks), `ExecResult`, `SandboxInfo`.
  - `ProviderError` with a `retryable` flag → router decides when to fall back.

## Step 2 — Docker adapter ✅
**Built** — `src/providers/docker.ts` (uses the `docker` CLI, zero runtime deps)
- `create` → `docker run -d --rm` with secure defaults:
  - `--network none` unless `internet: true`
  - `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 256`
  - optional `--cpus`, `--memory`, env vars, metadata as labels, `boxwell.sandbox=1` label
  - `timeoutSec` → container main process is `sleep N`, so it self-destructs even if our process crashes
- `exec` → `docker exec sh -c`, with cwd/env, live stdout/stderr streaming, timeout (exit code `124`)
- `writeFile` / `readFile` → via stdin / `cat`; binary-safe; path passed as `$1` (no shell injection); parent dirs auto-created
- `destroy` → idempotent `docker rm -f`
- `healthCheck` → `docker info`
- Daemon errors mapped to `ProviderError` (`retryable` when the daemon is unreachable)

**Tests** — `tests/docker.test.ts`: **11/11 passing** (auto-skipped if Docker is unavailable)
- lifecycle, non-zero exit codes, env + cwd, text & binary file round-trip, missing file,
  streaming, no network by default, exec timeout, lifetime self-destruct, idempotent destroy.

**Known limitations**
- On exec timeout the CLI client is killed; the process inside the container may keep running until the sandbox is destroyed.
- Not a security boundary against hostile code (shared kernel). gVisor (`--runtime runsc`) could be added later.

## Step 3 — Router + mock provider ✅
**Built**
- `src/router.ts` — `Boxwell` class (the router) and `Sandbox` handle.
  - `bw.create({ provider?, requires?, ...createOptions })` → returns a `Sandbox` bound to the provider that created it
    (`exec`, `writeFile`, `readFile`, `readText`, `destroy`).
  - **Strategies**: `priority` (default), `fastest` (learns avg create latency), `cheapest` (by `pricing.usdPerSecond`, unpriced last), `round-robin`.
  - **Capability filtering**: `requires: { gpu, persist, internet }`; explicit `provider` override.
  - **Fallback** only on `retryable` errors (outage/quota); fatal errors (bad image/options) stop immediately — they would fail everywhere.
  - **Cooldown / circuit breaker**: a provider with a retryable failure is moved to the back for `cooldownMs` (default 30s) but still tried as a last resort.
  - **`RoutingError`** with the full list of attempts when nothing works.
  - **Events** via `onEvent`: `create`, `create_failed`, `exec`, `destroy` (with lifetime + `estimatedCostUsd`). A throwing handler never breaks routing.
  - `getStats()` (creates, failures, avg latency, cooldown), `health()`, `destroyAll()`.
- `src/types.ts` — added optional `pricing: { usdPerSecond }` to `SandboxProvider`.
- `src/providers/mock.ts` — in-memory `MockProvider`: configurable name, capabilities, pricing, latency,
  simulated `retryable`/`fatal` failures, health, custom exec handler. Behaviour can be flipped at runtime via `.config`.

**Tests** — `tests/router.test.ts`: **15/15 passing** (total suite **26/26**)
- validation, priority routing, fallback + events, no fallback on fatal / when disabled, RoutingError attempts,
  capability filter, explicit provider, cheapest, fastest (learning), round-robin, cooldown + recovery + last resort,
  cost estimate + idempotent destroy + destroyAll, broken event handler, health.

**Design notes**
- Fallback is **create-time only**: a running sandbox has state, so a failing `exec` is surfaced to the caller, not silently moved.
- Session pinning is implicit: the `Sandbox` handle always talks to the provider that created it.

## Step 4 — Demo + end-to-end tests ✅ (POC complete)
**Built**
- `examples/demo.ts` — run with `npm run demo`. Router in front of `cloud-a` (MockProvider simulating an **outage**) and real Docker (`python:3.12-alpine`):
  1. health of all providers
  2. create → `cloud-a` fails (retryable) → **automatic fallback to docker**
  3. "agent" writes `fib.py` and runs it → `[0, 1, 1, 2, 3, 5, 8, ...]`
  4. live streaming output
  5. isolation check: network call is **blocked** by default
  6. capability routing: `requires: { gpu: true }` → `RoutingError`
  7. destroy + per-provider stats
- `tests/e2e.test.ts` — router + **real Docker**: fallback then real code execution, cooldown skip on next create,
  capability routing + network enabled on request, RoutingError, streaming through router, `destroyAll` removes real containers.
- Dev dep `tsx` for running TS directly; `npm run typecheck` now also checks `tests/` and `examples/`.

**Tests** — **32/32 passing** (docker 11, router 15, e2e 6). No leftover containers after the run.

**Demo result (2026-11-28)**: cloud-a failed → docker created in ~170 ms; Python ran in ~60 ms; network blocked; GPU request rejected cleanly.

**POC verdict**: the core idea is proven — one API, provider-agnostic sandboxes, capability routing, strategy-based
selection, automatic fallback, and usage/cost events. Adding a cloud provider = one new file implementing `SandboxProvider`.

## Step 5 — E2B + Daytona adapters ✅ (live verification pending)
**Built**
- `src/providers/e2b.ts` — `E2BProvider` (Firecracker microVMs), written against `e2b@2.66`.
  - `image` → E2B **template** (default `base`); env, metadata, `timeoutSec` → sandbox lifetime, cpu/memory, `allowInternetAccess` (default **off**, matching Docker).
  - `exec` → `commands.run`; E2B's `CommandExitError` (non-zero exit) is normalised to a normal result; `TimeoutError` → exit `124`.
    Default exec timeout raised to 3600s (E2B's own default is 60s).
  - Files via `files.write` / `files.read({format:"bytes"})`; reconnects with `Sandbox.connect(id)` if the sandbox was created elsewhere.
  - `destroy` → `Sandbox.kill(id)` (idempotent); health → `Sandbox.list({limit:1})`.
- `src/providers/daytona.ts` — `DaytonaProvider`, written against `@daytonaio/sdk@0.23x`.
  - No `image` → **snapshot** (default or `defaultSnapshot`); `image` → built from image with resources (memory converted MB→GiB).
  - Always `ephemeral: true`; `timeoutSec` → `ttlMinutes`; `networkBlockAll` unless `internet: true`.
  - `exec` uses a **fresh session per call** (no cwd/env leakage, separate stdout/stderr); streaming via async session + log follow;
    timeout → `124`; session deleted afterwards (also kills a timed-out command).
  - `writeFile` creates parent dirs first; `destroy` treats NotFound/Gone as success.
- `src/providers/util.ts` — shared helpers: POSIX shell quoting, `wrapCommand(cmd, cwd, env)` (env names validated), lazy SDK loading with a clear "npm install X" error, error classification helpers.
- **Error classification** (drives router fallback): rate limit, service busy/unavailable, timeouts, connection/network errors **and auth errors** are `retryable`
  (another provider may work — a bad key on one vendor must not block the others). Invalid args / bad template / bad request are fatal.
- SDKs are **optional peer dependencies**, loaded with dynamic `import()` only when that provider is used.
- `vitest.config.ts` loads `.env` (git-ignored) for live tests; `.env.example` documents `E2B_API_KEY`, `DAYTONA_API_KEY`.

**Tests** — **48 passed, 4 skipped** (skipped = live cloud tests, waiting for keys). Stable across repeated runs.
- `tests/cloud-adapters.test.ts` (16): both adapters against **fake SDKs** — option mapping, exit/timeout normalisation, streaming,
  files, reconnect, error classification, idempotent destroy, health, router fallback from rate-limited E2B. `wrapCommand` is executed by a
  **real `sh`** with hostile input (quotes, `$(...)`, backticks, `;`).
- `tests/sdk-compat.typecheck.ts`: compile-time check that the real SDK types still match the adapter interfaces (`npm run typecheck` fails on drift).
- `tests/cloud-live.test.ts`: real E2B/Daytona lifecycle through the router incl. fallback, stdout/stderr split, files, streaming, timeout. Auto-skips without keys.
- Fixed a flaky Step 4 e2e test (container count now scoped to a per-run label, so parallel test files don't interfere).

**Known limitations / to verify live**
- Adapters are verified against SDK **types** and fakes, not yet against the real APIs — run the live tests once keys are in `.env`.
- Daytona: `image` (vs snapshot) builds an image on first use, which can be slow.
- `pricing` is not hard-coded for either vendor (prices change; set it per your plan for the `cheapest` strategy).
- `gpu: false` for both for now — GPU request options are not wired up yet.

## Step 7 — Core agent features ✅
**Built**
- **Interface** (`src/types.ts`): `Capabilities.ports`, `Requirements.ports`, `CreateOptions.ports`, new types `PortUrl`, `FileEntry`, `ProcessInfo`;
  providers must now implement `list()` and (if `ports: true`) `getPortUrl()`.
- **`src/sandbox.ts`** (Sandbox handle moved out of the router). Features built **once, on top of `exec`** using only POSIX sh + busybox/coreutils,
  so every provider behaves identically:
  - **Background processes:** `startProcess(cmd, {cwd, env})`, `listProcesses()`, `getProcess()`, `processLogs()`, `waitForProcess()`,
    `killProcess()` (SIGTERM → SIGKILL, whole process group via `setsid`). State lives in `/tmp/.boxwell/procs/<id>/` (pid, cmd, out, err, exit).
    Process IDs are validated (no path traversal / injection).
  - **Files:** `listFiles(dir)` → name, path, type (`file`/`dir`/`symlink`/`other`), size; includes hidden files; handles spaces/quotes.
  - **Ports:** `waitForPort(port)` (polls `/proc/net/tcp*` for LISTEN — no `nc`/bash needed), `getPortUrl(port)`.
- **Router** (`src/router.ts`): `bw.list()` across all providers (a failing provider is reported in `errors`, not fatal);
  `bw.connect(provider, id)` re-attaches after a restart / from another process (not tracked by `destroyAll`);
  `ports: [...]` automatically adds `requires: { ports: true }`.
- **Providers**
  - Docker: `--init` added (reaps orphaned background processes — without it they linger as zombies and look "running");
    ports published on **127.0.0.1 only** to a random host port; `getPortUrl` via `docker port`; `list` via labels + `docker inspect`.
    Exposing ports **requires `internet: true`** — Docker can't publish from network `none`, and we refuse to silently turn networking on.
  - E2B: tags `metadata.boxwell=1`; `list` via paginated `Sandbox.list` filtered by tag; `getPortUrl` → `https://<sbx.getHost(port)>`.
  - Daytona: tags `labels.boxwell=1`; `list` via `client.list({labels})`; `getPortUrl` → `getPreviewLink` + `X-Daytona-Preview-Token` header.
  - Mock: `list`, optional `ports` capability.

**Tests** — **60 passed, 4 skipped** (skipped = live cloud), stable across repeated runs, no leftover containers.
- `tests/agent-features.test.ts` (10, real Docker): file listing edge cases; background process status/logs/exit code/cwd/env;
  killing a whole child tree; malicious process IDs rejected; **real Python dev server** → `waitForPort` → `getPortUrl` → `fetch` from the host returns the page;
  port-wait timeout; ports-without-network refused; list + reconnect from a second router instance; ports routing + partial `list()` failure (mock).
- Cloud fakes extended: tag/list/port-URL tests for E2B and Daytona; SDK compat check still green.

**Known limitations**
- E2B/Daytona: background processes rely on `setsid` + `nohup`-style detachment surviving the end of the exec call. Verified on Docker only —
  **check in the live gate**; if a provider kills them, switch that adapter to its native background API (E2B `background: true`, Daytona async sessions).
- `listFiles` breaks on file names containing tab/newline characters (rare; documented).
- Process logs are read whole (no tail/streaming yet).

## Step 9 — MCP server ✅
**Built**
- `src/mcp/server.ts` — `createBoxwellMcpServer(bw, opts)` (MCP TypeScript SDK 1.32, zod 4). **13 tools:**
  | Tool | Purpose |
  |---|---|
  | `sandbox_create` | image, internet, ports, timeoutSec, provider, env → `sandboxId` + chosen provider (router fallback applies) |
  | `sandbox_exec` | run `sh -c`, returns exit code / duration / stdout / stderr |
  | `sandbox_write_file` / `sandbox_read_file` | utf8 or base64; binary auto-detected on read |
  | `sandbox_list_files` | directory listing |
  | `sandbox_start_process` / `sandbox_list_processes` / `sandbox_process_logs` / `sandbox_kill_process` | background processes |
  | `sandbox_get_port_url` | waits for the port to listen, returns URL + required headers |
  | `sandbox_list` / `sandbox_destroy` | across all providers |
  | `providers_status` | health + routing stats |
  - Tool **annotations** (`readOnlyHint` / `destructiveHint`) so clients can auto-approve safe calls and confirm destructive ones.
  - Errors are returned as readable tool errors (`isError`), never crash the server.
  - Outputs truncated at 30k chars per stream (configurable) to protect the agent's context.
  - Unknown sandbox IDs are resolved via `bw.list()` + `connect()` (survives server restarts).
- `src/mcp/cli.ts` — `boxwell-mcp` stdio binary (`bin` in package.json; `npm run mcp` for dev).
  - **Leak protection:** default sandbox lifetime 1h; all sandboxes created in the session are destroyed on disconnect / SIGINT / SIGTERM
    (`BOXWELL_KEEP_ON_EXIT=1` to opt out).
  - All diagnostics on **stderr** (stdout is the protocol).
- Package version set to `0.1.0`.

**Configuration (env)**
| Var | Default |
|---|---|
| `BOXWELL_PROVIDERS` | `docker` + each cloud provider whose key is set |
| `BOXWELL_STRATEGY` | `priority` |
| `BOXWELL_DOCKER_IMAGE` | `python:3.12-alpine` |
| `BOXWELL_DEFAULT_TIMEOUT_SEC` | `3600` |
| `BOXWELL_KEEP_ON_EXIT` / `BOXWELL_DEBUG` | off |
| `E2B_API_KEY`, `DAYTONA_API_KEY` | — |

**Use it from an agent** (after `npm run build`)
```bash
# Claude Code
claude mcp add boxwell -- node /home/shiiit/Boxwell/dist/mcp/cli.js
```
```json
// Claude Desktop / Cursor (mcpServers config)
{ "mcpServers": { "boxwell": { "command": "node", "args": ["/home/shiiit/Boxwell/dist/mcp/cli.js"],
                                "env": { "BOXWELL_PROVIDERS": "docker" } } } }
```

**Tests** — **66 passed, 4 skipped**, stable, no leftover containers.
- `tests/mcp.test.ts` — in-memory MCP client: tool list/schemas/annotations, full create→exec→files→list→destroy with fallback,
  readable errors, truncation, provider status. **Stdio e2e:** spawns the real `boxwell-mcp` process, writes + runs Python,
  lists files, starts `http.server`, fetches it from the host via `sandbox_get_port_url`, kills the process, and verifies a
  deliberately left-over sandbox is **destroyed when the client disconnects**.
- Compiled binary smoke-tested: `dist/mcp/cli.js` handshakes, lists 13 tools, cleans up on disconnect.

**Known limitations**
- MCP SDK + zod are regular dependencies of the core package for now; may split into a separate `boxwell-mcp` package at publish time (Step 11).
- No MCP resources/prompts yet — tools only. Streaming exec output is not surfaced to the client (returned when the command finishes).

## Step 10 — Benchmark harness ✅
**Built**
- `src/bench/bench.ts` — `runBenchmark(providers, opts)` → `BenchReport` (JSON). Per provider and iteration it measures:
  **create** (cold start), **first exec**, **warm exec**, **file round-trip** (1 KB write + read), **destroy**, and
  **time to first output** (create start → first command output — what a user actually waits for); plus success rate,
  up to 5 distinct errors, and estimated $/run when `pricing` is set.
  - Stats per metric: n, min, **p50**, **p90**, max, mean (nearest-rank percentiles).
  - Providers are benchmarked **directly, not via the router** (fallback must not mask a slow/failing provider) and **sequentially** (no competition for CPU/network).
  - **Warm-up runs excluded** (image pulls, connection setup). Every run **validates outputs** (a fast-but-wrong provider counts as a failure).
  - **Leak-safe:** each sandbox gets a 300 s lifetime by default and is always destroyed, even when an iteration fails.
  - `toMarkdown(report)` — table sorted by time to first output (ready for README / leaderboard).
  - `latencyHints(report)` → feeds the router.
- Router: new `latencyHints` option — a benchmark p50 counts as one prior sample for the **`fastest`** strategy, so it routes well from the very first call.
- `src/bench/cli.ts` — `npm run bench -- --providers docker,e2b --iterations 10` (also `boxwell-bench` bin). Writes JSON + Markdown to `bench-results/` (git-ignored).

**Docker baseline (2026-11-28, this machine: linux-x64, node 26.5.1, alpine:3, 10 runs, 2 warm-up)** — ms, p50 / p90

| Provider | Success | Time to first output | Create | First exec | Warm exec | File round-trip | Destroy |
|---|---|---|---|---|---|---|---|
| docker | 100% (10/10) | 238.6 / 274.7 | 162.6 / 186 | 83.3 / 91 | 59.8 / 81.6 | 83.2 / 148.7 | 70.4 / 78.4 |

**Tests** — `tests/bench.test.ts` (8): percentiles/summary, all phases measured + warm-up excluded, failure recording + no leaks on
create and mid-run failures, cost estimate, markdown ordering, benchmark → `latencyHints` → router picks the faster provider on call 1,
real Docker run at 100% success. Full suite **74 passed, 4 skipped**, stable, no leftover containers.

**Known limitations / next**
- E2B / Daytona numbers need keys — run `npm run bench` once they're in `.env` (part of the live gate).
- Sequential only; no concurrency/load test yet (e.g. 20 sandboxes at once). Single-machine, single-region numbers — a public leaderboard would need scheduled runs from a fixed location.

## Step 11 — Packaging ✅ (ready, not published)
**Decisions (2026-11-28):** MIT license · one package with both binaries · repo `github.com/0xkaushik-ai/boxwell` · npm name `boxwell` is free.

**Built**
- `LICENSE` (MIT), `README.md` (pitch, install, provider matrix with **honest verification status**, routing, sandbox API, MCP setup,
  benchmarks, security note on Docker, development, roadmap), `CHANGELOG.md` (0.1.0).
- `package.json` publish metadata: description, keywords, license, author, repository/homepage/bugs, `exports` map,
  `files` whitelist (`dist`, README, LICENSE, CHANGELOG), `engines: node >=22`, `sideEffects: false`,
  clean `build`, and `prepublishOnly` = typecheck + test + build.
- `.github/workflows/ci.yml` — Node 22 / 24 matrix: `npm ci` → typecheck → test (Docker + MCP e2e run on the runner;
  live cloud tests run only if `E2B_API_KEY` / `DAYTONA_API_KEY` secrets exist) → build → `npm pack --dry-run`.
- `.github/workflows/publish.yml` — on GitHub release: checks tag == package version, `npm publish --provenance --access public`
  (needs an `NPM_TOKEN` secret or npm trusted publishing).

**Verified**
- Package: package size: 30.0 kB;total files: 30; only `dist/` + docs (no tests, src, examples, `.env`).
- **Consumer test:** installed the packed tarball into an empty project → TypeScript types resolve, import runs (fallback to Docker works),
  `npx boxwell-mcp` serves 13 tools, `npx boxwell-bench` runs.
- Full suite still **74 passed, 4 skipped**; workflow YAML parses.

**Published to GitHub (2026-11-28):** public repo https://github.com/0xkaushik-ai/boxwell, default branch `main`.
- First CI run: Node 22 ✅, Node 24 ✅, **Node 20 ❌** — Vitest 5 requires Node ≥ 22.12 (`Map.groupBy` missing on 20) and
  **Node 20 is end-of-life (2026-04-30)**. Decision: **dropped Node 20** → `engines: >=22`, CI matrix 22 / 24, README updated.

**To publish (needs you)**
1. ~~Create the GitHub repo and push~~ ✅ done.
2. Add `NPM_TOKEN` as a repo secret (needs the user's npm account — see "npm release setup" below).
3. Create release `v0.1.0` → the publish workflow ships it to npm.

**npm release setup (2026-11-28)**
- `publish.yml` now runs on **Node 24 / npm 11** (required for npm trusted publishing later).
- Local `npm publish --dry-run` ✅: `boxwell@0.1.0`, 30 files, 30 kB; `prepublishOnly` (typecheck + 74 tests + build) passes. Only npm auth missing.
- Status: user is **not logged in to npm**; repo has **no secrets** yet. Waiting for the user to create an npm token and add it with
  `gh secret set NPM_TOKEN` (token must never be pasted into chat). Then: confirm → create release `v0.1.0` → watch publish workflow.
- **Update (2026-11-28): paused by the user.** `npm login` now works (user `kaushikraj`), but `npm publish` → E403: the npm account has
  no 2FA, which npm requires to publish. Nothing was published; `0.1.0` is unused. To resume: enable 2FA (authenticator app) on npmjs.com,
  then `npm publish --access public --otp=<code>`; afterwards tag/release `v0.1.0` without re-triggering publish.yml.
- After the first publish: enable trusted publishing for `0xkaushik-ai/boxwell` / `publish.yml` on npmjs.com, then delete the `NPM_TOKEN` secret.

---

## Step 12a — gVisor + Podman providers, isolation routing ✅ (2026-11-28)
Why: a real 2nd/3rd provider **without API keys or cost**, and a fix for "plain Docker isn't safe for hostile code".

- `Isolation` type in `src/types.ts`: `container < gvisor < microvm`; `Capabilities.isolation?` (undefined = unknown, never matches);
  `Requirements.isolation` = minimum level. Router filter uses `isolationAtLeast()`; fallback can never downgrade below it.
  E2B = `microvm`, Daytona = `container` (conservative), Docker/Podman = `container`.
- `src/providers/docker.ts`: `DockerProvider` generalized (`name`, `dockerPath`, `runtime`, `isolation` options + protected hooks:
  `resolveImage`, `runtimeRunArgs`, `runtimeOf`, `ownsRuntime`, `isEngineError`, `isRetryable`, `isNoSuchContainer`).
  - `GVisorProvider` = Docker + `--runtime runsc`, name `gvisor`. Health = daemon up **and** `runsc` in `docker info .Runtimes`.
    "unknown or invalid runtime" on create is **retryable** (host-specific → another provider may work).
  - `PodmanProvider` (name `podman`, or `podman-gvisor` with `runtime: "runsc"`): qualifies short image names to `docker.io/library/…`
    (Podman refuses short names without a TTY); runtime is a **global** flag (`podman --runtime runsc run …`); engine errors = exit 125 + `Error: `;
    health via `{{.Version.Version}}`; list filters by `OCIRuntime`.
  - `list()` filters by runtime, so `docker` and `gvisor` sharing one daemon don't claim each other's sandboxes.
- `src/providers/registry.ts`: `providerFromName` / `providerNames` / `PROVIDER_NAMES` — shared by `boxwell-mcp` and `boxwell-bench`.
- MCP: `sandbox_create` gets `isolation` (and returns the chosen provider's isolation); `providers_status` reports isolation per provider.
- `Boxwell.capabilitiesOf(name)`.
- Tests: `tests/container-engines.test.ts` (16, fake CLI script records argv); `tests/docker.test.ts` is now one conformance suite run
  per engine found (docker / gvisor / podman). **90 pass, 26 skipped.**
- ⚠️ **Not verified on real gVisor/Podman** — neither is installed and there is no passwordless sudo. To verify:
  `sudo apt install podman`; install runsc (gvisor.dev) + `sudo runsc install && sudo systemctl restart docker`; then `npm test`.
  Open questions to check then: `waitForPort` (/proc/net/tcp) under gVisor; rootless Podman `--pids-limit`/`--memory` (needs cgroup v2 delegation).
- **Update (2026-11-28): Podman verified on real Podman in GitHub CI** (ubuntu runners ship rootless Podman, overlay driver) — the
  conformance suite runs there automatically. It found one bug: Podman mounts `/` as **0555**, so with `--cap-drop ALL` root can't
  `mkdir /work` (Docker uses 0755). Fix: `PodmanProvider.create()` runs `chmod 755 /` (root owns `/`; no capability needed) instead of
  re-adding CAP_DAC_OVERRIDE. Diagnosed via a throwaway draft PR #1 (closed, branch deleted). gVisor is still unverified.

---

## Step 13 — Presets ✅ (2026-11-28)
Why: `image` is provider-specific (Docker image ≠ E2B template ≠ Daytona snapshot), so "switch providers with one line" silently broke
as soon as you asked for an environment. User chose to keep building without cloud keys; this was the top pick.

- `src/types.ts`: `Preset = "base" | "python" | "node"`, `PRESETS`, `PresetMap = Partial<Record<Preset, string | null>>`
  (`null` = provider's default env already satisfies it; missing key = unsupported). `CreateOptions.preset`; `SandboxProvider.presets?`.
- Router: preset acts as a capability filter; on each attempt `resolvePreset()` swaps preset → that provider's image, so fallback
  gives each provider its own image. `preset` + `image` → `RoutingError`. Providers never see `preset`.
- Mappings: `DOCKER_PRESETS` (alpine:3, python:3.12-alpine, node:24-alpine; inherited by gVisor/Podman, Podman qualifies names),
  `E2B_PRESETS` (all → "base" template), `DAYTONA_PRESETS` (all → null = default snapshot). Every provider takes `presets` to override.
- `MockProvider`: `presets` option (default: all) and `createCalls` for assertions.
- MCP `sandbox_create` takes `preset` (described as preferred over `image`).
- Tests: `tests/presets.test.ts` (routing + MCP + **real Docker contract** per preset), `tests/preset-contract.ts` (shared checks:
  python3 + pip, node + npm, sh), and `cloud-live.test.ts` now checks every preset on E2B/Daytona when keys are set.
  **100 pass, 32 skipped.**
- ⚠️ E2B "base" and Daytona default snapshot are *assumed* to have python3/pip/node/npm — the live suite will confirm or refute.

---

## Maintenance — offline-safe tests ✅ (2026-11-28)
- Problem: every Docker suite ran `docker pull` in setup unconditionally, so with Docker Hub unreachable the whole real-engine
  suite failed (4 failed / 58 skipped) even though all images were cached locally.
- Fix: `tests/images.ts` → `ensureImage(image, cli)` runs `image inspect` and pulls **only if the image is missing**.
  Used by docker / agent-features / e2e / mcp / bench / presets tests (Podman conformance passes `"podman"`).
- Verified with the registry unreachable: **101 pass, 32 skipped** (skipped = live cloud + gVisor/Podman not installed), no leftover containers.

---

## Strategy update (2026-11-28) — market check
- Market research found the multi-provider router is **not novel**: ComputeSDK (github.com/computesdk/computesdk, MIT, ~90 adapters,
  ~93 contributors) already ships a hosted router, BYOK/managed billing, public benchmarks and an MCP server; also opencoredev/sandbox-sdk,
  OpenAI Agents SDK (7 built-in providers), official E2B/Daytona MCP servers, Docker Sandboxes (local microVMs).
- Decision: **build our own adapters, few and verified**, aimed at **security-first / self-hosted** sandboxes (isolation levels, hardened
  defaults, network policy), instead of racing on provider count. Every adapter must pass one shared conformance suite against the real backend.

## Step 14 — Shared conformance suite ✅ (2026-11-28)
- `tests/conformance.ts` → `runConformance({ label, available, make, setup, timeoutMs, lifetimeSec, ports })`. 15 checks per provider:
  health, lifecycle, exit codes + separate stderr, env/cwd, text/binary files + parent dirs, missing file, streaming, **network off by default**,
  exec timeout → 124, lifetime self-destruct, idempotent destroy, `list()` with metadata, `listFiles`, background process exit code/logs/
  **tree kill**, and a **python dev server reachable from the host** via `getPortUrl`.
- Used by `tests/docker.test.ts` (docker / gvisor / podman), `tests/kubernetes.test.ts`, and `tests/cloud-live.test.ts` (E2B with 5 s
  lifetime; Daytona skips the lifetime check because `ttlMinutes` is whole minutes).
- Refactor: the CLI runner moved from `DockerProvider` into `util.ts` (`runCli`), shared with Kubernetes.

## Step 15 — Kubernetes provider ✅ (2026-11-28)
**Built** — `src/providers/kubernetes.ts`, `KubernetesProvider` (names `kubernetes`, `kubernetes-<runtimeClass>`; registry has
`kubernetes` and `kubernetes-gvisor`). Drives `kubectl` (zero new deps), namespace `boxwell` (auto-created).
- One pod per sandbox: `automountServiceAccountToken: false`, `enableServiceLinks: false`, RuntimeDefault seccomp, `capabilities.drop: ALL`,
  no privilege escalation, `restartPolicy: Never`, `shareProcessNamespace: true` (pause = PID 1 reaps orphaned background processes,
  like Docker's `--init`). Lifetime = `activeDeadlineSeconds` + `sleep N` main process, enforced by the cluster.
- **NetworkPolicies** (applied once per namespace): `boxwell-deny-all` (all sandboxes: no ingress/egress) + `boxwell-allow-internet`
  (only `internet: true` pods: public internet except 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, 127/8, plus kube-dns:53).
  `networkPolicies: false` to manage them yourself. Needs an enforcing CNI.
- `create` polls the pod: bad image / config → **fatal**; unschedulable > 15 s or not running in 180 s → **retryable** (fallback); pod
  deleted on failure. `exec` strips kubectl's "command terminated with exit code N" and tells kubectl errors apart from command exit codes.
- Ports via `kubectl port-forward` on 127.0.0.1 (works with network off); forwards are killed on destroy and on process exit.
- RuntimeClass → isolation (`gvisor` → gvisor, `kata*` → microvm); `healthCheck` = `/readyz` + RuntimeClass exists; `list` filters by RuntimeClass.

**Verified** on minikube v1.38 (Kubernetes 1.35, Docker driver, `--cni=calico`): conformance **15/15** (+ 4 pod-spec unit tests). Manual network check:
internet pod → public web ✅, DNS ✅, metadata 169.254.169.254 ❌, cluster API ❌, other sandbox ❌; offline pod → everything ❌;
no SA token; `CapEff: 0`. Full suite **124 pass, 70 skipped** (skipped = live cloud + gVisor/Podman not installed), no leftovers.

**Known limitations / next**
- `kubernetes-gvisor` / Kata RuntimeClasses not verified (no gVisor on this cluster).
- Exec timeout kills the kubectl client; the remote process keeps running until the sandbox is destroyed (same as Docker).
- With the default (non-enforcing) CNI, NetworkPolicies are silently ignored — the "network off by default" check catches this.
- **CI (2026-11-28):** pushed; CI green on Node 22/24. GitHub runners ran conformance **15/15 on Docker and on real Podman**
  (Podman now verified on the full suite).
- **Fix (2026-11-28):** an unreachable cluster ("The connection to the server … was refused", missing context) was classified
  as fatal, so the router did not fall back. Now retryable (`isRetryableKubectlError`, unit-tested + fallback test). Found by running the
  README example with the cluster down.
- **README repositioned (2026-11-28):** "Secure sandboxes for AI agents" (local, self-hosted Kubernetes, cloud); CI badge, 60-second MCP
  quick start, "What makes it different", provider table with verified vs 🧪 experimental; headline example executed for real.
- **Kubernetes CI job (2026-11-28):** `.github/workflows/ci.yml` job `kubernetes` installs minikube, starts it with `--cni=calico`,
  waits for calico-node, runs `tests/kubernetes.test.ts` with `BOXWELL_REQUIRE_K8S=1` (a missing cluster **fails** the job instead of
  skipping), and dumps pods/events on failure.

---

## Step 16 — README repositioning + announcement ✅ (2026-11-28)
- README rewritten for sharing: headline "Secure sandboxes for AI agents", CI + license badges, 60-second MCP quick start
  (`claude mcp add boxwell -- npx -y -p github:0xkaushik-ai/boxwell boxwell-mcp`), "What makes it different", provider table split into
  ✅ verified in CI vs 🧪 experimental, new roadmap. Over-broad security claims tightened (PID limits are Docker/Podman only; the lifetime
  needs `timeoutSec`, which the MCP server sets to 1 h by default).
- The headline example was **executed** with the cluster up (`45 0 kubernetes`) and down (`45 0 docker`). That run exposed the
  unreachable-cluster bug fixed in Step 15 (`isRetryableKubectlError`).
- Announcement text (short DM + longer post) written and handed to the user; it notes that install is from GitHub until npm publish.
- Commits: `4db26df` (fallback fix), `91841da` (README). CI green on all three jobs.

## Step 18 — MicroVMs on Kubernetes (Kata Containers) ✅ (2026-11-30)
- Local cluster: separate minikube profile `kata` (Docker driver, **containerd**, Calico, 6 CPU / 6 GB); host has KVM with nested virt,
  `/dev/kvm` and `/dev/vhost-vsock` visible in the node. Kata 4.4.0 installed with the kata-deploy Helm chart (helm binary in the scratchpad).
- Runtime classes tried: `kata-qemu-runtime-rs` (vsock agent connect timeout) and `kata-qemu` (QMP error) **fail** under minikube's Docker
  driver; **`kata-clh` and `kata-clh-runtime-rs` (Cloud Hypervisor) work**. Default for the new provider name `kubernetes-kata`: `kata-clh-runtime-rs`.
- `kubectl port-forward` does not work with Kata (it dials the pod netns on the node; the server lives inside the VM). New
  `portForward: "exec"` mode — each connection tunnelled through `kubectl exec` + `nc`/python3 relay — default for microVM runtimes.
- Tests: Kata conformance (16/16) + "runs its own kernel" check (guest 6.18.62 vs host 6.19.14). Conformance now destroys sandboxes
  after every test so microVMs don't pile up. CI: new `kata` job (KVM udev rule, vhost_vsock, minikube containerd, helm kata-deploy).

## Step 19 — Security policy layer ✅ (2026-11-30)
- **Egress allowlists** (`src/egress.ts`): `CreateOptions.egress = { allow: [...] }`, capability `egressAllowlist`, router requires it.
  Sandbox has no route out + no external DNS; a dependency-free Node proxy (CONNECT + plain HTTP) allows listed hosts only (80/443
  default), resolves itself, refuses private/loopback/link-local/CGNAT/metadata addresses, logs JSON lines (`Sandbox.egressLog()`).
  - Docker/Podman: per-sandbox `--internal` network + proxy container (non-root, read-only, no caps) on a shared `boxwell-egress` network.
    Docker's DNS refuses external names to a container whose only user-defined network is internal → that's why the proxy needs the
    shared network. Proxy also forwards `ports`, so Docker ports now work **without** internet. Stale networks pruned after 10 min.
  - Kubernetes: proxy pod + 2 per-sandbox NetworkPolicies (sandbox → its proxy only; proxy ← its sandbox only, → public IPs + DNS);
    proxy and policies get ownerReferences to the sandbox pod (GC) and are deleted on destroy.
  - Bugs found by the real-network test and fixed: Node BlockList matches IPv4 against `::ffff:0:0/96` (blocked every IPv4 address);
    Happy Eyeballs gave up on IPv4 after 250 ms on slow Wi-Fi; A lookups timing out while AAAA answered → resolve IPv4 explicitly with retries.
- **Policy** (`src/policy.ts`): `isolation` floor, `internet` allow/ask/deny, `allowedDomains` ceiling, `maxTimeoutSec`, ordered `rules`
  (create/command/writeFile/readFile/listFiles/exposePort/killProcess/destroy; regex `match`), `default`. `approve` hook, fail-closed.
  `PolicyError` never falls back. Docs say plainly: command regexes are guardrails, isolation + network are the wall.
- **Audit log**: one record per operation (allowed / denied / failed) with decidedBy, rule, exit code, bytes, duration; env values never
  logged. `jsonlAuditLog(path)` sink (mode 0600).
- **MCP**: `allowDomains` on `sandbox_create`, new `sandbox_egress_log` tool (14 tools), `BOXWELL_POLICY`, `BOXWELL_AUDIT_LOG`;
  "ask" → **MCP elicitation prompt** to the human; clients without elicitation get a clear denial.
- README security example executed for real on Docker: `pip install requests` through the allowlist ✅, attacker domain 403 ✅,
  `git push` blocked (no approver) ✅, `internet: true` denied by policy ✅, audit log complete ✅.

CI for `8ab566d`: all four jobs green on the first run, including the new `kata` job (Kata 4.4.0 via Helm on a GitHub runner with KVM;
43 Kubernetes tests passed, none skipped) and Podman egress in the `test` jobs.

## How to run
```bash
npm install
npm run typecheck
npm test        # 255 tests: 181 run locally (with a Kata cluster); live cloud (E2B/Daytona) and gVisor/Podman suites skip until keys / engines exist
                # Kubernetes suite runs against the current kubectl context: minikube start --driver=docker --cni=calico
                # works offline once the images (alpine:3, python:3.12-alpine, node:24-alpine) are cached
cp .env.example .env   # then add E2B_API_KEY / DAYTONA_API_KEY to run live tests
npm run demo    # full walkthrough with simulated outage + fallback
npm run build && node dist/mcp/cli.js   # MCP server over stdio (or: npm run mcp)
npm run bench -- --providers docker --iterations 10   # benchmark → bench-results/
```
