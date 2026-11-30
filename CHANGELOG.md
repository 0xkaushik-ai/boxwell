# Changelog

## 0.1.0 — unreleased

First public version.

- Unified `SandboxProvider` interface; `Boxwell` router with `priority`, `fastest`, `cheapest`, `round-robin` strategies,
  capability filtering, create-time fallback on retryable errors, cooldown, usage/cost events, `list` / `connect` / `destroyAll`.
- Providers: Docker (tested end-to-end), gVisor (`runsc`) and Podman (unit-tested with a fake CLI; real-engine suite runs when installed),
  E2B and Daytona (built against SDK types, not yet verified live), Mock.
- Kubernetes provider (`KubernetesProvider`, names `kubernetes` / `kubernetes-gvisor`): hardened pod per sandbox via kubectl,
  NetworkPolicies (deny by default; internet = public only, no metadata/private ranges/other sandboxes), RuntimeClass isolation,
  ports via port-forward. Tested end-to-end on minikube + Calico.
- Shared conformance suite (`tests/conformance.ts`) that every provider runs, locally or live.
- Presets (`base`, `python`, `node`): portable environments that each provider maps to its own image/template;
  routed like a capability, resolved per provider on fallback, overridable per provider, contract-tested on Docker.
- Isolation levels (`container < gvisor < microvm`) as a routable capability: `requires: { isolation: "gvisor" }`, also on MCP `sandbox_create`.
- Sandbox API: exec with streaming and timeouts, files, directory listing, background processes, port waiting and URLs.
- `boxwell-mcp`: MCP server with 14 tools and session cleanup.
- **Egress allowlists** (`egress: { allow: ["pypi.org", "*.pythonhosted.org"] }`): the sandbox has no route out and no external DNS;
  a hardened, dependency-free proxy next to it allows only listed hosts and refuses private/metadata addresses (DNS-rebinding safe).
  Docker/Podman (private `--internal` network) and Kubernetes (per-sandbox NetworkPolicies, proxy pod owned by the sandbox pod).
  `Sandbox.egressLog()` / MCP `sandbox_egress_log`. Routed as a capability: providers that can't enforce it are never chosen.
- Docker/Podman: `ports` work without giving the sandbox network (published by the proxy).
- **Security policy layer** (`policy`, `approve`, `audit` on `Boxwell`): isolation floor, internet allow/ask/deny, allowed-domain
  ceiling, max lifetime, ordered rules for commands/files/ports/create/destroy; fail-closed approvals; JSON-lines audit log
  (`jsonlAuditLog`). MCP: `BOXWELL_POLICY`, `BOXWELL_AUDIT_LOG`, approvals shown to the human via MCP elicitation.
- **MicroVMs on Kubernetes** with Kata Containers (`kubernetes-kata`, RuntimeClass `kata-clh-runtime-rs`): conformance suite and an
  own-kernel check on minikube + Kata 4.4.0; CI job on a KVM-enabled runner.
- `boxwell-bench`: benchmark harness with p50/p90 stats; `latencyHints` for the `fastest` strategy.
