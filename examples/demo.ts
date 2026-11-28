/**
 * Boxwell POC demo — run with: npm run demo
 *
 * Shows the router in front of two providers:
 *   - "cloud-a": a MockProvider standing in for a cloud vendor that is DOWN (simulated outage)
 *   - "docker":  the real local Docker adapter
 * The same API call transparently falls back from the broken provider to Docker.
 */
import { Boxwell, DockerProvider, MockProvider, RoutingError, type BoxwellEvent } from "../src/index.js";

const c = { dim: "\x1b[2m", green: "\x1b[32m", red: "\x1b[31m", cyan: "\x1b[36m", bold: "\x1b[1m", reset: "\x1b[0m" };
const title = (s: string) => console.log(`\n${c.bold}${c.cyan}▶ ${s}${c.reset}`);

function logEvent(e: BoxwellEvent) {
  switch (e.type) {
    case "create":
      return console.log(`${c.green}  ✓ create${c.reset}  on ${e.provider} (${e.durationMs} ms, attempt ${e.attempt})`);
    case "create_failed":
      return console.log(`${c.red}  ✗ create${c.reset}  on ${e.provider}: ${e.error} ${c.dim}[retryable=${e.retryable}]${c.reset}`);
    case "exec":
      return console.log(`${c.dim}  · exec on ${e.provider}: exit ${e.exitCode} in ${e.durationMs} ms${c.reset}`);
    case "destroy":
      return console.log(`${c.dim}  · destroy on ${e.provider} after ${e.lifetimeMs} ms` +
        (e.estimatedCostUsd !== undefined ? `, est. $${e.estimatedCostUsd.toFixed(6)}` : "") + c.reset);
  }
}

const cloudA = new MockProvider({
  name: "cloud-a",
  failCreate: "retryable", // simulated outage
  pricing: { usdPerSecond: 0.00001 },
  capabilities: { internet: true },
});
const docker = new DockerProvider({ defaultImage: "python:3.12-alpine" });

const bw = new Boxwell({
  providers: [cloudA, docker],
  strategy: "cheapest", // cloud-a is "cheaper" (docker is unpriced), so it is tried first
  onEvent: logEvent,
});

async function main() {
  title("1. Provider health");
  console.log(" ", await bw.health());

  title("2. Create a sandbox — cloud-a is down, router falls back to docker");
  const box = await bw.create({ timeoutSec: 300, metadata: { demo: "boxwell" } });
  console.log(`  sandbox ${box.id.slice(0, 12)} on ${c.bold}${box.provider}${c.reset}`);

  title("3. An 'agent' writes a Python file and runs it");
  await box.writeFile("/work/fib.py", [
    "def fib(n):",
    "    a, b = 0, 1",
    "    for _ in range(n): a, b = b, a + b",
    "    return a",
    "print([fib(i) for i in range(15)])",
  ].join("\n"));
  const r = await box.exec("python3 fib.py", { cwd: "/work" });
  console.log(`  stdout: ${r.stdout.trim()}`);

  title("4. Streaming output");
  await box.exec("for i in 1 2 3; do echo tick $i; sleep 0.3; done", {
    onStdout: (chunk) => process.stdout.write(`  ${c.green}${chunk}${c.reset}`),
  });

  title("5. Isolation: no network by default");
  const net = await box.exec("python3 -c \"import urllib.request; urllib.request.urlopen('http://1.1.1.1', timeout=2)\"");
  console.log(`  network call exit code: ${net.exitCode} ${net.exitCode !== 0 ? "(blocked ✓)" : "(!! reachable)"}`);

  title("6. Capability routing: ask for a GPU");
  try {
    await bw.create({ requires: { gpu: true } });
  } catch (e) {
    if (e instanceof RoutingError) console.log(`  ${c.red}RoutingError${c.reset}: ${e.message}`);
    else throw e;
  }

  title("7. Clean up + stats");
  await box.destroy();
  console.log(" ", bw.getStats());
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => bw.destroyAll());
