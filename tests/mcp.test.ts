import { execSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureImage } from "./images.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createBoxwellMcpServer, mcpApprover } from "../src/mcp/server.js";
import type { AuditRecord } from "../src/policy.js";
import { MockProvider } from "../src/providers/mock.js";
import { Boxwell } from "../src/router.js";

type Result = { content: { type: string; text: string }[]; isError?: boolean };
const textOf = (r: unknown) => (r as Result).content.map((c) => c.text).join("");

async function inMemoryClient(bw: Boxwell, opts = {}) {
  const server = createBoxwellMcpServer(bw, opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Result;
  return { client, call };
}

/** Client that answers approval prompts (elicitation) with `answer`, recording the messages. */
async function approvingClient(answer: "approve" | "decline" | "none", policy = { rules: [{ action: "command" as const, match: "^rm ", decision: "ask" as const, reason: "deletes files" }] }) {
  let server: McpServer | undefined;
  const audit: AuditRecord[] = [];
  const bw = new Boxwell({ providers: [new MockProvider()], policy, approve: mcpApprover(() => server), audit: (r) => { audit.push(r); } });
  server = createBoxwellMcpServer(bw);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: answer === "none" ? {} : { elicitation: {} } });
  const prompts: string[] = [];
  if (answer !== "none") {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push((req.params as { message: string }).message);
      return answer === "approve" ? { action: "accept", content: { approve: true } } : { action: "decline" };
    });
  }
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Result;
  const id = JSON.parse(textOf(await call("sandbox_create"))).sandboxId as string;
  return { call, id, prompts, audit };
}

describe("MCP: policy approvals through the client (elicitation)", () => {
  it("asks the human and runs the command when approved", async () => {
    const { call, id, prompts, audit } = await approvingClient("approve");
    const r = await call("sandbox_exec", { sandboxId: id, command: "rm -rf /tmp/x" });
    expect(r.isError).toBeFalsy();
    expect(prompts[0]).toMatch(/Action: command\nTarget: rm -rf \/tmp\/x[\s\S]*Reason: deletes files/);
    expect(audit.find((x) => x.op === "exec")).toMatchObject({ decision: "allow", decidedBy: "approval" });
    // Commands that don't match the rule don't prompt.
    await call("sandbox_exec", { sandboxId: id, command: "ls" });
    expect(prompts).toHaveLength(1);
  });

  it("blocks when the human declines", async () => {
    const { call, id, audit } = await approvingClient("decline");
    const r = await call("sandbox_exec", { sandboxId: id, command: "rm -rf /" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/blocked by policy/);
    expect(audit.find((x) => x.op === "exec")).toMatchObject({ decision: "deny", decidedBy: "approval" });
  });

  it("fails closed with a clear message when the client can't show prompts", async () => {
    const { call, id } = await approvingClient("none");
    const r = await call("sandbox_exec", { sandboxId: id, command: "rm -rf /" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/cannot show approval prompts/);
  });
});

describe("MCP server (in-memory, mock providers)", () => {
  it("passes allowDomains through as an egress allowlist", async () => {
    const p = new MockProvider({ capabilities: { internet: true, egressAllowlist: true } });
    const { call } = await inMemoryClient(new Boxwell({ providers: [p] }));
    const r = await call("sandbox_create", { allowDomains: ["PyPI.org", "*.pythonhosted.org"] });
    expect(r.isError).toBeFalsy();
    expect(p.createCalls[0].egress).toEqual({ allow: ["pypi.org", "*.pythonhosted.org"] });
    const id = JSON.parse(textOf(r)).sandboxId;
    expect(JSON.parse(textOf(await call("sandbox_egress_log", { sandboxId: id })))).toEqual([]);
  });

  it("exposes the full tool set with schemas and annotations", async () => {
    const { client } = await inMemoryClient(new Boxwell({ providers: [new MockProvider()] }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "providers_status", "sandbox_create", "sandbox_destroy", "sandbox_egress_log", "sandbox_exec", "sandbox_get_port_url",
      "sandbox_kill_process", "sandbox_list", "sandbox_list_files", "sandbox_list_processes",
      "sandbox_process_logs", "sandbox_read_file", "sandbox_start_process", "sandbox_write_file",
    ]);
    const exec = tools.find((t) => t.name === "sandbox_exec")!;
    expect(exec.inputSchema.required).toEqual(expect.arrayContaining(["sandboxId", "command"]));
    expect(tools.find((t) => t.name === "sandbox_destroy")!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "sandbox_read_file")!.annotations?.readOnlyHint).toBe(true);
  });

  it("create → exec → files → destroy, with fallback and default lifetime", async () => {
    const events: string[] = [];
    const bw = new Boxwell({
      providers: [new MockProvider({ name: "down", failCreate: "retryable" }), new MockProvider({ name: "up" })],
      onEvent: (e) => events.push(`${e.type}:${e.provider}`),
    });
    const { call } = await inMemoryClient(bw, { defaultTimeoutSec: 120 });

    const created = JSON.parse(textOf(await call("sandbox_create", {})));
    expect(created).toMatchObject({ provider: "up", timeoutSec: 120 });
    expect(events).toEqual(["create_failed:down", "create:up"]);
    const id = created.sandboxId;

    expect(textOf(await call("sandbox_exec", { sandboxId: id, command: "echo hi" }))).toMatch(/^exit_code: 0\n[\s\S]*--- stdout ---\necho hi\n--- stderr ---\n$/);

    await call("sandbox_write_file", { sandboxId: id, path: "/a.txt", content: "hello" });
    expect(textOf(await call("sandbox_read_file", { sandboxId: id, path: "/a.txt" }))).toBe("hello");

    await call("sandbox_write_file", { sandboxId: id, path: "/b.bin", content: Buffer.from([0, 1, 255]).toString("base64"), encoding: "base64" });
    expect(textOf(await call("sandbox_read_file", { sandboxId: id, path: "/b.bin" }))).toBe("[binary, 3 bytes, base64]\nAAH/");

    const listed = JSON.parse(textOf(await call("sandbox_list")));
    expect(listed.sandboxes.map((s: { sandboxId: string }) => s.sandboxId)).toEqual([id]);

    expect(textOf(await call("sandbox_destroy", { sandboxId: id }))).toBe(`destroyed ${id}`);
    expect(JSON.parse(textOf(await call("sandbox_list"))).sandboxes).toEqual([]);
  });

  it("returns readable tool errors instead of crashing", async () => {
    const { call } = await inMemoryClient(new Boxwell({ providers: [new MockProvider()] }));
    const r = await call("sandbox_exec", { sandboxId: "ghost", command: "ls" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/unknown sandbox "ghost"/);

    const bad = await call("sandbox_create", { requires: "nonsense", provider: "nope" });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/no provider matches/);
  });

  it("truncates huge outputs", async () => {
    const bw = new Boxwell({ providers: [new MockProvider({ onExec: () => ({ stdout: "x".repeat(500) }) })] });
    const { call } = await inMemoryClient(bw, { maxOutputChars: 100 });
    const id = JSON.parse(textOf(await call("sandbox_create"))).sandboxId;
    expect(textOf(await call("sandbox_exec", { sandboxId: id, command: "spam" }))).toContain("…[truncated 400 chars]");
  });

  it("reports provider health and stats", async () => {
    const { call } = await inMemoryClient(new Boxwell({ providers: [new MockProvider({ name: "a" }), new MockProvider({ name: "b", healthy: false })] }));
    expect(JSON.parse(textOf(await call("providers_status"))).health).toEqual({ a: true, b: false });
  });
});

// ---------------------------------------------------------------------------

const dockerAvailable = (() => {
  try { execSync("docker info", { stdio: "ignore" }); return true; } catch { return false; }
})();

describe.skipIf(!dockerAvailable)("boxwell-mcp over stdio with real Docker", () => {
  beforeAll(() => { ensureImage("python:3.12-alpine"); }, 300_000);

  it("drives a full agent workflow and cleans up when the client disconnects", async () => {
    const transport = new StdioClientTransport({
      command: "npx",
      args: ["tsx", "src/mcp/cli.ts"],
      env: { ...process.env, BOXWELL_PROVIDERS: "docker", BOXWELL_DEFAULT_TIMEOUT_SEC: "600" } as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as Result;
      if (r.isError) throw new Error(textOf(r));
      return textOf(r);
    };

    // 1. a sandbox with a web server
    const { sandboxId: id, provider } = JSON.parse(await call("sandbox_create", { ports: [8000], internet: true }));
    expect(provider).toBe("docker");
    await call("sandbox_write_file", { sandboxId: id, path: "/app/main.py", content: "print(sum(range(10)))" });
    expect(await call("sandbox_exec", { sandboxId: id, command: "python3 main.py", cwd: "/app" })).toContain("--- stdout ---\n45\n");

    const files = JSON.parse(await call("sandbox_list_files", { sandboxId: id, path: "/app" }));
    expect(files).toEqual([{ name: "main.py", path: "/app/main.py", type: "file", size: 21 }]);

    await call("sandbox_write_file", { sandboxId: id, path: "/site/index.html", content: "served-by-mcp" });
    const proc = JSON.parse(await call("sandbox_start_process", { sandboxId: id, command: "python3 -m http.server 8000", cwd: "/site" }));
    const { url } = JSON.parse(await call("sandbox_get_port_url", { sandboxId: id, port: 8000, waitTimeoutSec: 20 }));
    expect(await (await fetch(url)).text()).toContain("served-by-mcp");

    expect(await call("sandbox_process_logs", { sandboxId: id, processId: proc.id })).toContain("running: true");
    await call("sandbox_kill_process", { sandboxId: id, processId: proc.id });
    expect(JSON.parse(await call("sandbox_list_processes", { sandboxId: id }))[0].running).toBe(false);

    // 2. a second sandbox left running on purpose: must be destroyed when the client goes away
    const { sandboxId: leftover } = JSON.parse(await call("sandbox_create", {}));

    await call("sandbox_destroy", { sandboxId: id });
    await client.close();

    // Server destroys session sandboxes on disconnect.
    const deadline = Date.now() + 15_000;
    const alive = () => execSync(`docker ps -aq --no-trunc`).toString().includes(leftover);
    while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    expect(alive()).toBe(false);
  }, 120_000);
});
