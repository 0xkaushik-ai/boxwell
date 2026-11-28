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
- `boxwell-mcp`: MCP server with 13 tools and session cleanup.
- `boxwell-bench`: benchmark harness with p50/p90 stats; `latencyHints` for the `fastest` strategy.
