import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Approver } from "../policy.js";
import type { Boxwell, Sandbox } from "../router.js";
import { ProviderError } from "../types.js";

export interface BoxwellMcpOptions {
  /** Lifetime applied when the agent does not pass timeoutSec. Default 3600s. 0 = provider default. */
  defaultTimeoutSec?: number;
  /** Max characters returned per output stream / file. Default 30_000. */
  maxOutputChars?: number;
  /** Server name/version reported to the client. */
  name?: string;
  version?: string;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const json = (v: unknown): ToolResult => text(JSON.stringify(v, null, 2));

/**
 * Build an MCP server that exposes a Boxwell router as tools, so any MCP client
 * (Claude, Cursor, ...) can create and drive sandboxes on any configured provider.
 */
export function createBoxwellMcpServer(bw: Boxwell, opts: BoxwellMcpOptions = {}): McpServer {
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 3600;
  const max = opts.maxOutputChars ?? 30_000;
  const server = new McpServer({ name: opts.name ?? "boxwell", version: opts.version ?? "0.1.0" });
  const handles = new Map<string, Sandbox>();

  const clip = (s: string) => (s.length > max ? `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]` : s);

  /** Find a sandbox handle: created in this session, or any live Boxwell sandbox (reconnect). */
  async function box(id: string): Promise<Sandbox> {
    const known = handles.get(id);
    if (known) return known;
    const { sandboxes } = await bw.list();
    const info = sandboxes.find((s) => s.id === id);
    if (!info) throw new ProviderError(`unknown sandbox "${id}" — create one with sandbox_create or check sandbox_list`, "boxwell", false);
    const h = await bw.connect(info.provider, id);
    handles.set(id, h);
    return h;
  }

  /** Wrap a handler so failures come back as readable tool errors instead of protocol errors. */
  const safe = <A>(fn: (a: A) => Promise<ToolResult>) => async (a: A): Promise<ToolResult> => {
    try {
      return await fn(a);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  };

  const sandboxId = z.string().describe("Sandbox ID returned by sandbox_create");

  server.registerTool("sandbox_create", {
    title: "Create sandbox",
    description:
      "Create an isolated sandbox for running code. Boxwell picks a provider (Docker, E2B, Daytona, ...) " +
      "and falls back automatically if one is down. Network is OFF unless internet=true (everything) or allowDomains " +
      "(only those domains, e.g. [\"pypi.org\", \"*.pythonhosted.org\"] to pip install). Prefer allowDomains over internet. Returns the sandbox ID.",
    inputSchema: {
      preset: z.enum(["base", "python", "node"]).optional().describe(
        "Portable environment, works on every provider: base (sh + coreutils), python (python3 + pip), node (node + npm). Prefer this over image."),
      image: z.string().optional().describe("Provider-specific image/template (Docker image, E2B template, Daytona image). Don't combine with preset. Omit for the default."),
      internet: z.boolean().optional().describe("Allow unrestricted outbound network access. Default false."),
      allowDomains: z.array(z.string()).optional().describe(
        "Allow outbound HTTP(S) only to these domains (\"*.example.com\" = subdomains), enforced outside the sandbox. Don't combine with internet."),
      ports: z.array(z.number().int().min(1).max(65535)).optional().describe("Ports you will open a URL to later (dev servers)."),
      timeoutSec: z.number().int().min(0).optional().describe(`Auto-destroy after N seconds. Default ${defaultTimeoutSec}.`),
      provider: z.string().optional().describe("Force a specific provider by name."),
      isolation: z.enum(["container", "gvisor", "microvm"]).optional().describe(
        "Minimum isolation from the host. Use \"gvisor\" or \"microvm\" for untrusted or AI-generated code you would not run on your own machine. " +
        "container < gvisor (user-space kernel) < microvm (own kernel)."),
      env: z.record(z.string(), z.string()).optional().describe("Environment variables for every command."),
    },
  }, safe(async (a) => {
    const timeoutSec = a.timeoutSec ?? (defaultTimeoutSec || undefined);
    const { isolation, allowDomains, ...rest } = a;
    const h = await bw.create({
      ...rest, timeoutSec: timeoutSec || undefined, requires: isolation ? { isolation } : undefined,
      ...(allowDomains ? { egress: { allow: allowDomains } } : {}),
    });
    handles.set(h.id, h);
    return json({ sandboxId: h.id, provider: h.provider, isolation: bw.capabilitiesOf(h.provider)?.isolation ?? "unknown", timeoutSec: timeoutSec ?? null });
  }));

  server.registerTool("sandbox_exec", {
    title: "Run command",
    description: "Run a shell command (sh -c) in a sandbox and wait for it. Returns exit code, stdout and stderr. For servers or long jobs use sandbox_start_process.",
    inputSchema: {
      sandboxId,
      command: z.string().describe("Shell command, e.g. `python3 main.py`"),
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      timeoutSec: z.number().positive().optional().describe("Kill the command after N seconds (exit code 124)."),
    },
  }, safe(async ({ sandboxId: id, command, ...o }) => {
    const r = await (await box(id)).exec(command, o);
    return text(`exit_code: ${r.exitCode}\nduration_ms: ${r.durationMs}\n--- stdout ---\n${clip(r.stdout)}\n--- stderr ---\n${clip(r.stderr)}`);
  }));

  server.registerTool("sandbox_write_file", {
    title: "Write file",
    description: "Create or overwrite a file in a sandbox. Parent directories are created.",
    inputSchema: {
      sandboxId,
      path: z.string().describe("Absolute path, e.g. /work/main.py"),
      content: z.string(),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Use base64 for binary content. Default utf8."),
    },
  }, safe(async ({ sandboxId: id, path, content, encoding }) => {
    const data = encoding === "base64" ? new Uint8Array(Buffer.from(content, "base64")) : content;
    await (await box(id)).writeFile(path, data);
    return text(`wrote ${typeof data === "string" ? Buffer.byteLength(data) : data.length} bytes to ${path}`);
  }));

  server.registerTool("sandbox_read_file", {
    title: "Read file",
    description: "Read a file from a sandbox. Text is returned as-is; binary files are returned base64-encoded.",
    inputSchema: { sandboxId, path: z.string() },
    annotations: { readOnlyHint: true },
  }, safe(async ({ sandboxId: id, path }) => {
    const bytes = await (await box(id)).readFile(path);
    const decoded = decodeUtf8(bytes);
    if (decoded === undefined) return text(`[binary, ${bytes.length} bytes, base64]\n${clip(Buffer.from(bytes).toString("base64"))}`);
    return text(clip(decoded));
  }));

  server.registerTool("sandbox_list_files", {
    title: "List directory",
    description: "List the entries of a directory in a sandbox (name, type, size), hidden files included.",
    inputSchema: { sandboxId, path: z.string().default("/").describe("Directory path") },
    annotations: { readOnlyHint: true },
  }, safe(async ({ sandboxId: id, path }) => json(await (await box(id)).listFiles(path))));

  server.registerTool("sandbox_start_process", {
    title: "Start background process",
    description: "Start a long-running command (dev server, watcher, training job) and return immediately with a process ID.",
    inputSchema: {
      sandboxId,
      command: z.string(),
      cwd: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
    },
  }, safe(async ({ sandboxId: id, command, ...o }) => json(await (await box(id)).startProcess(command, o))));

  server.registerTool("sandbox_list_processes", {
    title: "List background processes",
    description: "Status of every background process in a sandbox (running, exit code).",
    inputSchema: { sandboxId },
    annotations: { readOnlyHint: true },
  }, safe(async ({ sandboxId: id }) => json(await (await box(id)).listProcesses())));

  server.registerTool("sandbox_process_logs", {
    title: "Background process output",
    description: "stdout/stderr written so far by a background process.",
    inputSchema: { sandboxId, processId: z.string() },
    annotations: { readOnlyHint: true },
  }, safe(async ({ sandboxId: id, processId }) => {
    const b = await box(id);
    const [p, logs] = await Promise.all([b.getProcess(processId), b.processLogs(processId)]);
    return text(`running: ${p.running}\nexit_code: ${p.exitCode ?? "-"}\n--- stdout ---\n${clip(logs.stdout)}\n--- stderr ---\n${clip(logs.stderr)}`);
  }));

  server.registerTool("sandbox_kill_process", {
    title: "Stop background process",
    description: "Stop a background process and all of its children.",
    inputSchema: { sandboxId, processId: z.string() },
    annotations: { destructiveHint: true },
  }, safe(async ({ sandboxId: id, processId }) => {
    await (await box(id)).killProcess(processId);
    return text(`stopped ${processId}`);
  }));

  server.registerTool("sandbox_get_port_url", {
    title: "Get URL for a port",
    description: "Wait until something listens on the port inside the sandbox, then return a URL to reach it (plus any required headers).",
    inputSchema: {
      sandboxId,
      port: z.number().int().min(1).max(65535),
      waitTimeoutSec: z.number().int().min(0).optional().describe("How long to wait for the port to open. Default 30. 0 = don't wait."),
    },
    annotations: { readOnlyHint: true },
  }, safe(async ({ sandboxId: id, port, waitTimeoutSec }) => {
    const b = await box(id);
    if (waitTimeoutSec !== 0) await b.waitForPort(port, { timeoutSec: waitTimeoutSec ?? 30 });
    return json(await b.getPortUrl(port));
  }));

  server.registerTool("sandbox_egress_log", {
    title: "Network log",
    description: "Every destination a sandbox created with allowDomains tried to reach, and whether it was allowed. Use it when a download fails.",
    inputSchema: { sandboxId },
    annotations: { readOnlyHint: true },
  }, safe(async ({ sandboxId: id }) => json(await (await box(id)).egressLog())));

  server.registerTool("sandbox_list", {
    title: "List sandboxes",
    description: "All live Boxwell sandboxes across every configured provider.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, safe(async () => {
    const { sandboxes, errors } = await bw.list();
    return json({
      sandboxes: sandboxes.map((s) => ({ sandboxId: s.id, provider: s.provider, createdAt: s.createdAt.toISOString(), metadata: s.metadata })),
      errors,
    });
  }));

  server.registerTool("sandbox_destroy", {
    title: "Destroy sandbox",
    description: "Permanently delete a sandbox and everything in it.",
    inputSchema: { sandboxId },
    annotations: { destructiveHint: true },
  }, safe(async ({ sandboxId: id }) => {
    await (await box(id)).destroy();
    handles.delete(id);
    return text(`destroyed ${id}`);
  }));

  server.registerTool("providers_status", {
    title: "Provider status",
    description: "Health, isolation level and routing stats of every configured sandbox provider.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, safe(async () => {
    const health = await bw.health();
    const isolation = Object.fromEntries(Object.keys(health).map((n) => [n, bw.capabilitiesOf(n)?.isolation ?? "unknown"]));
    return json({ health, isolation, stats: bw.getStats() });
  }));

  return server;
}

/**
 * Approver that asks the human through the MCP client (elicitation): used for requests the policy
 * marks "ask". Clients without elicitation support get a clear denial instead of a silent allow.
 */
export function mcpApprover(getServer: () => McpServer | undefined): Approver {
  return async (req) => {
    const server = getServer()?.server;
    if (!server?.getClientCapabilities()?.elicitation) {
      throw new Error("this MCP client cannot show approval prompts (elicitation); change the policy or use a client that supports it");
    }
    const where = req.sandboxId ? `\nSandbox: ${req.sandboxId} (${req.provider})` : "";
    const r = await server.elicitInput({
      message: `Boxwell policy needs your approval.\nAction: ${req.action}\nTarget: ${req.target}${where}\nReason: ${req.reason ?? "policy"}`,
      requestedSchema: {
        type: "object",
        properties: { approve: { type: "boolean", title: "Allow this action?", default: false } },
        required: ["approve"],
      },
    });
    return r.action === "accept" && r.content?.approve === true;
  };
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
