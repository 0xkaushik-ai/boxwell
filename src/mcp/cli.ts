#!/usr/bin/env node
/**
 * boxwell-mcp — stdio MCP server.
 *
 * Environment:
 *   BOXWELL_PROVIDERS            comma list: docker,gvisor,podman,podman-gvisor,kubernetes,kubernetes-gvisor,kubernetes-kata,e2b,daytona.
 *                                Default: docker + every cloud provider whose key is set.
 *   BOXWELL_STRATEGY             priority | fastest | cheapest | round-robin. Default: priority.
 *   BOXWELL_DOCKER_IMAGE         default image for docker/gvisor/podman. Default: python:3.12-alpine.
 *   BOXWELL_DEFAULT_TIMEOUT_SEC  sandbox lifetime when the agent doesn't set one. Default: 3600.
 *   BOXWELL_KEEP_ON_EXIT=1       don't destroy this session's sandboxes when the server stops.
 *   BOXWELL_DEBUG=1              log routing events to stderr.
 *   BOXWELL_POLICY               path to a JSON policy file (rules, isolation floor, network, lifetime).
 *                                "ask" decisions are shown to the user as MCP approval prompts.
 *   BOXWELL_AUDIT_LOG            path of a JSON-lines audit log of every operation.
 *   E2B_API_KEY, DAYTONA_API_KEY provider credentials.
 */
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { jsonlAuditLog, validatePolicy, type PolicyConfig } from "../policy.js";
import { Boxwell, type Strategy } from "../router.js";
import { providerFromName, providerNames } from "../providers/registry.js";
import type { SandboxProvider } from "../types.js";
import { createBoxwellMcpServer, mcpApprover } from "./server.js";

// stdout carries the MCP protocol: all diagnostics must go to stderr.
const log = (...a: unknown[]) => console.error("[boxwell-mcp]", ...a);

function providersFromEnv(env: NodeJS.ProcessEnv): SandboxProvider[] {
  const defaultImage = env.BOXWELL_DOCKER_IMAGE ?? "python:3.12-alpine";
  return providerNames(env.BOXWELL_PROVIDERS, env).map((n) => providerFromName(n, { defaultImage }));
}

async function main() {
  const env = process.env;
  const strategy = (env.BOXWELL_STRATEGY ?? "priority") as Strategy;
  if (!["priority", "fastest", "cheapest", "round-robin"].includes(strategy)) throw new Error(`invalid BOXWELL_STRATEGY: ${strategy}`);

  const providers = providersFromEnv(env);
  let policy: PolicyConfig | undefined;
  if (env.BOXWELL_POLICY) {
    try { policy = validatePolicy(JSON.parse(readFileSync(env.BOXWELL_POLICY, "utf8"))); }
    catch (e) { throw new Error(`BOXWELL_POLICY ${env.BOXWELL_POLICY}: ${e instanceof Error ? e.message : e}`); }
  }
  let server: McpServer | undefined;
  const bw = new Boxwell({
    providers,
    strategy,
    onEvent: env.BOXWELL_DEBUG ? (e) => log(JSON.stringify(e)) : undefined,
    policy,
    approve: policy ? mcpApprover(() => server) : undefined,
    audit: env.BOXWELL_AUDIT_LOG ? jsonlAuditLog(env.BOXWELL_AUDIT_LOG) : undefined,
  });
  server = createBoxwellMcpServer(bw, {
    defaultTimeoutSec: env.BOXWELL_DEFAULT_TIMEOUT_SEC ? Number(env.BOXWELL_DEFAULT_TIMEOUT_SEC) : undefined,
  });

  let stopping = false;
  const shutdown = async (why: string) => {
    if (stopping) return;
    stopping = true;
    if (!env.BOXWELL_KEEP_ON_EXIT) {
      log(`${why}: destroying sandboxes created in this session`);
      await bw.destroyAll();
    }
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("client disconnected"));

  await server.connect(new StdioServerTransport());
  log(`ready — providers: ${providers.map((p) => p.name).join(", ")}; strategy: ${strategy}` +
    `${policy ? `; policy: ${env.BOXWELL_POLICY}` : ""}${env.BOXWELL_AUDIT_LOG ? `; audit log: ${env.BOXWELL_AUDIT_LOG}` : ""}`);
}

main().catch((e) => {
  log("fatal:", e instanceof Error ? e.message : e);
  process.exit(1);
});
