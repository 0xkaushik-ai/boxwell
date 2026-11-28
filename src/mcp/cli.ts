#!/usr/bin/env node
/**
 * boxwell-mcp — stdio MCP server.
 *
 * Environment:
 *   BOXWELL_PROVIDERS            comma list: docker,e2b,daytona. Default: docker + every cloud provider whose key is set.
 *   BOXWELL_STRATEGY             priority | fastest | cheapest | round-robin. Default: priority.
 *   BOXWELL_DOCKER_IMAGE         default Docker image. Default: python:3.12-alpine.
 *   BOXWELL_DEFAULT_TIMEOUT_SEC  sandbox lifetime when the agent doesn't set one. Default: 3600.
 *   BOXWELL_KEEP_ON_EXIT=1       don't destroy this session's sandboxes when the server stops.
 *   BOXWELL_DEBUG=1              log routing events to stderr.
 *   E2B_API_KEY, DAYTONA_API_KEY provider credentials.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Boxwell, type Strategy } from "../router.js";
import { DockerProvider } from "../providers/docker.js";
import { E2BProvider } from "../providers/e2b.js";
import { DaytonaProvider } from "../providers/daytona.js";
import type { SandboxProvider } from "../types.js";
import { createBoxwellMcpServer } from "./server.js";

// stdout carries the MCP protocol: all diagnostics must go to stderr.
const log = (...a: unknown[]) => console.error("[boxwell-mcp]", ...a);

function providersFromEnv(env: NodeJS.ProcessEnv): SandboxProvider[] {
  const names = env.BOXWELL_PROVIDERS
    ? env.BOXWELL_PROVIDERS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : ["docker", ...(env.E2B_API_KEY ? ["e2b"] : []), ...(env.DAYTONA_API_KEY ? ["daytona"] : [])];
  return names.map((n) => {
    switch (n) {
      case "docker": return new DockerProvider({ defaultImage: env.BOXWELL_DOCKER_IMAGE ?? "python:3.12-alpine" });
      case "e2b": return new E2BProvider();
      case "daytona": return new DaytonaProvider();
      default: throw new Error(`unknown provider in BOXWELL_PROVIDERS: ${n}`);
    }
  });
}

async function main() {
  const env = process.env;
  const strategy = (env.BOXWELL_STRATEGY ?? "priority") as Strategy;
  if (!["priority", "fastest", "cheapest", "round-robin"].includes(strategy)) throw new Error(`invalid BOXWELL_STRATEGY: ${strategy}`);

  const providers = providersFromEnv(env);
  const bw = new Boxwell({
    providers,
    strategy,
    onEvent: env.BOXWELL_DEBUG ? (e) => log(JSON.stringify(e)) : undefined,
  });
  const server = createBoxwellMcpServer(bw, {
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
  log(`ready — providers: ${providers.map((p) => p.name).join(", ")}; strategy: ${strategy}`);
}

main().catch((e) => {
  log("fatal:", e instanceof Error ? e.message : e);
  process.exit(1);
});
