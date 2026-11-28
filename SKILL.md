# Boxwell — Progress Log

> **Boxwell = "OpenRouter for sandboxes."** One API in front of many code-execution
> sandbox providers (E2B, Daytona, Modal, ...), with routing, fallback, and unified logging.
> This file is updated after every completed phase.

## Guiding decisions
- **TypeScript SDK first**; hosted gateway / billing / dashboard come later.
- **Docker-first development** (free, offline, testable). Cloud adapters with API keys are added once core functionality is done.
- **Cloud-first interface from day one**: everything async and ID-based, capability flags, no Docker-specific concepts in the core. Adding E2B/Daytona must not require changing the core.
- Docker is a **dev / test / self-host** adapter, **not** a hardened sandbox for hostile code (shared kernel).

## Roadmap & status

| Step | Description | Status |
|---|---|---|
| 1 | Project setup + provider interface | ✅ Done (2026-11-28) |
| 2 | Docker adapter | ✅ Done (2026-11-28) |
| 3 | Router: strategies, fallback, logging (+ mock provider) | ✅ Done (2026-11-28) |
| 4 | Demo script + end-to-end tests | ✅ Done (2026-11-28) — **POC complete** |
| 5 | E2B, Daytona adapters | ✅ Built + unit-tested (2026-11-28) — live verification pending API keys |
| 6 | Live verification with real keys, then POC summary / discussion | ⏳ Next |
| Later | MCP server, npm publish, hosted gateway | ⬜ |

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

---

## How to run
```bash
npm install
npm run typecheck
npm test        # 48 tests (+4 live cloud tests that run when keys are in .env)
cp .env.example .env   # then add E2B_API_KEY / DAYTONA_API_KEY to run live tests
npm run demo    # full walkthrough with simulated outage + fallback
```
