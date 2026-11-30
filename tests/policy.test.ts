import { describe, expect, it } from "vitest";
import { Boxwell, RoutingError } from "../src/router.js";
import { MockProvider } from "../src/providers/mock.js";
import { Guard, PolicyError, validatePolicy, type ApprovalRequest, type AuditRecord, type PolicyConfig } from "../src/policy.js";
import { egressRuleCovered, normalizeEgressAllow } from "../src/egress.js";

function setup(policy: PolicyConfig = {}, approve?: (r: ApprovalRequest) => boolean | Promise<boolean>, caps = {}) {
  const records: AuditRecord[] = [];
  const p = new MockProvider({ capabilities: { isolation: "microvm", internet: true, ports: true, egressAllowlist: true, ...caps } });
  const bw = new Boxwell({ providers: [p], policy, approve, audit: (r) => { records.push(r); } });
  return { bw, p, records };
}

describe("policy: rules", () => {
  it("first matching rule decides; default allow", async () => {
    const { bw, records } = setup({
      rules: [
        { action: "command", match: "^git push", decision: "deny", reason: "no pushing" },
        { action: "command", match: "^git", decision: "allow" },
      ],
    });
    const box = await bw.create();
    await expect(box.exec("git push origin main")).rejects.toThrow(PolicyError);
    await expect(box.exec("git status")).resolves.toMatchObject({ exitCode: 0 });
    await expect(box.exec("ls")).resolves.toMatchObject({ exitCode: 0 });

    const denied = records.find((r) => r.decision === "deny")!;
    expect(denied).toMatchObject({ op: "exec", target: "git push origin main", decidedBy: "rule", rule: 0, reason: "no pushing", sandboxId: box.id });
    expect(records.filter((r) => r.op === "exec" && r.decision === "allow")).toHaveLength(2);
  });

  it("default deny blocks everything not explicitly allowed", async () => {
    const { bw } = setup({ default: "deny", rules: [{ action: ["create", "destroy"], decision: "allow" }, { action: "command", match: "^python3 ", decision: "allow" }] });
    const box = await bw.create();
    await expect(box.exec("python3 main.py")).resolves.toBeDefined();
    await expect(box.exec("curl evil.example")).rejects.toThrow(/blocked by policy/);
    await expect(box.writeFile("/etc/passwd", "x")).rejects.toThrow(PolicyError);
    await box.destroy();
  });

  it("startProcess is a command too; file and port rules use paths and port numbers", async () => {
    const { bw } = setup({
      rules: [
        { action: "command", match: "nc -l", decision: "deny" },
        { action: ["writeFile", "readFile"], match: "^/etc/", decision: "deny" },
        { action: "exposePort", match: "^22$", decision: "deny" },
      ],
    });
    const box = await bw.create();
    await expect(box.startProcess("nc -l 4444")).rejects.toThrow(PolicyError);
    await expect(box.writeFile("/etc/shadow", "x")).rejects.toThrow(PolicyError);
    await expect(box.readFile("/etc/hosts")).rejects.toThrow(PolicyError);
    await box.writeFile("/work/a.txt", "ok");
    expect(await box.readText("/work/a.txt")).toBe("ok");
    await expect(box.getPortUrl(22)).rejects.toThrow(PolicyError);
    await expect(box.getPortUrl(3000)).resolves.toMatchObject({ port: 3000 });
  });

  it("rejects invalid policies with a readable message", () => {
    expect(() => validatePolicy({ internet: "maybe" })).toThrow(/internet must be/);
    expect(() => validatePolicy({ rules: [{ action: "exec", decision: "deny" }] })).toThrow(/rules\[0\]\.action "exec"/);
    expect(() => validatePolicy({ rules: [{ action: "command", match: "(", decision: "deny" }] })).toThrow(/rules\[0\]\.match/);
    expect(() => validatePolicy({ isolation: "vm" })).toThrow(/isolation/);
    expect(() => validatePolicy({ typo: 1 })).toThrow(/unknown field "typo"/);
    expect(() => validatePolicy({ allowedDomains: ["not a domain"] })).toThrow(/allowedDomains/);
  });
});

describe("policy: approvals", () => {
  it("ask → approver decides; its request carries the context", async () => {
    const asked: ApprovalRequest[] = [];
    const { bw, records } = setup(
      { rules: [{ action: "command", match: "rm -rf", decision: "ask", reason: "destructive" }] },
      (r) => { asked.push(r); return r.target.includes("/tmp"); },
    );
    const box = await bw.create();
    await expect(box.exec("rm -rf /tmp/build")).resolves.toBeDefined();
    await expect(box.exec("rm -rf /work")).rejects.toThrow(/destructive/);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ action: "command", target: "rm -rf /tmp/build", reason: "destructive", sandboxId: box.id, provider: "mock" });
    expect(records.find((r) => r.target === "rm -rf /tmp/build")).toMatchObject({ decision: "allow", decidedBy: "approval" });
    expect(records.find((r) => r.target === "rm -rf /work")).toMatchObject({ decision: "deny", decidedBy: "approval" });
  });

  it("fails closed: no approver, a throwing approver, or a non-true answer all deny", async () => {
    const policy: PolicyConfig = { rules: [{ action: "command", decision: "ask" }] };
    for (const approve of [undefined, () => { throw new Error("ui crashed"); }, () => "yes" as unknown as boolean]) {
      const { bw } = setup(policy, approve);
      const box = await bw.create();
      await expect(box.exec("ls")).rejects.toThrow(PolicyError);
    }
    const { bw } = setup(policy);
    await expect((await bw.create()).exec("ls")).rejects.toThrow(/no approver configured/);
  });
});

describe("policy: create-time limits", () => {
  it("isolation floor raises weaker requests and keeps stronger ones", async () => {
    const records: AuditRecord[] = [];
    const weak = new MockProvider({ name: "weak", capabilities: { isolation: "container" } });
    const strong = new MockProvider({ name: "strong", capabilities: { isolation: "gvisor" } });
    const bw = new Boxwell({ providers: [weak, strong], policy: { isolation: "gvisor" }, audit: (r) => { records.push(r); } });
    expect((await bw.create()).provider).toBe("strong");
    expect((await bw.create({ requires: { isolation: "container" } })).provider).toBe("strong");
    await expect(bw.create({ requires: { isolation: "microvm" } })).rejects.toThrow(RoutingError);
    expect(records[0]).toMatchObject({ op: "create", decision: "allow", provider: "strong", details: { isolation: "gvisor" } });
    expect(records[2]).toMatchObject({ op: "create", error: expect.stringMatching(/no provider matches/) });
  });

  it("internet: deny / ask", async () => {
    await expect(setup({ internet: "deny" }).bw.create({ internet: true })).rejects.toThrow(/unrestricted internet is not allowed/);
    await expect(setup({ internet: "deny" }).bw.create({ egress: { allow: ["pypi.org"] } })).resolves.toBeDefined();
    const asked: ApprovalRequest[] = [];
    const { bw } = setup({ internet: "ask" }, (r) => { asked.push(r); return true; });
    await bw.create({ internet: true });
    expect(asked[0]).toMatchObject({ action: "internet" });
  });

  it("allowedDomains is a ceiling for egress allowlists", async () => {
    const { bw, p } = setup({ allowedDomains: ["pypi.org", "*.pythonhosted.org"] });
    await bw.create({ egress: { allow: ["PyPI.org", "files.pythonhosted.org"] } });
    expect(p.createCalls.at(-1)!.egress).toEqual({ allow: ["pypi.org", "files.pythonhosted.org"] });
    await expect(bw.create({ egress: { allow: ["pypi.org", "evil.com"] } })).rejects.toThrow(/evil\.com is outside/);
    await expect(bw.create({ egress: { allow: ["pythonhosted.org"] } })).rejects.toThrow(PolicyError);
  });

  it("maxTimeoutSec: default lifetime, and longer requests are refused", async () => {
    const { bw, p } = setup({ maxTimeoutSec: 600 });
    await bw.create();
    expect(p.createCalls.at(-1)!.timeoutSec).toBe(600);
    await bw.create({ timeoutSec: 60 });
    expect(p.createCalls.at(-1)!.timeoutSec).toBe(60);
    await expect(bw.create({ timeoutSec: 3600 })).rejects.toThrow(/exceeds the policy maximum/);
  });

  it("create rules match the image or preset", async () => {
    const { bw } = setup({ rules: [{ action: "create", match: "^preset:(python|node)$", decision: "allow" }, { action: "create", decision: "deny" }] });
    await expect(bw.create({ preset: "python" })).resolves.toBeDefined();
    await expect(bw.create({ image: "kalilinux/kali-rolling" })).rejects.toThrow(PolicyError);
  });

  it("a denied create never reaches a provider and is not retried elsewhere", async () => {
    const { bw, p } = setup({ internet: "deny" });
    await expect(bw.create({ internet: true })).rejects.toThrow(PolicyError);
    expect(p.createCalls).toHaveLength(0);
  });
});

describe("audit log", () => {
  it("records every operation with outcome, without env values", async () => {
    const { bw, records } = setup();
    const box = await bw.create({ preset: "python" });
    await box.exec("echo hi", { env: { TOKEN: "secret-value" } });
    await box.writeFile("/a.txt", "12345");
    await box.readFile("/a.txt");
    await expect(box.readFile("/missing")).rejects.toThrow();
    await box.destroy();
    expect(records.map((r) => r.op)).toEqual(["create", "exec", "writeFile", "readFile", "readFile", "destroy"]);
    expect(records[0]).toMatchObject({ target: "preset:python", provider: "mock", sandboxId: box.id, decidedBy: "default" });
    expect(records[1]).toMatchObject({ exitCode: 0, details: { envKeys: ["TOKEN"] } });
    expect(JSON.stringify(records)).not.toContain("secret-value");
    expect(records[2]).toMatchObject({ bytes: 5 });
    expect(records[4]).toMatchObject({ decision: "allow", error: expect.stringMatching(/no such file/) });
    for (const r of records) expect(Date.parse(r.ts)).not.toBeNaN();
  });

  it("a failing audit sink never breaks the operation", async () => {
    const bw = new Boxwell({ providers: [new MockProvider()], audit: () => { throw new Error("disk full"); } });
    const box = await bw.create();
    await expect(box.exec("ls")).resolves.toBeDefined();
  });

  it("no policy and no audit = no overhead path (plain behaviour)", async () => {
    const bw = new Boxwell({ providers: [new MockProvider()] });
    await expect((await bw.create()).exec("ls")).resolves.toMatchObject({ stdout: "ls" });
  });

  it("Guard can be used on its own", async () => {
    const g = new Guard({ rules: [{ action: "command", match: "sudo", decision: "deny" }] });
    await expect(g.check({ action: "command", target: "sudo su" }, "exec")).rejects.toThrow(PolicyError);
    await expect(g.check({ action: "command", target: "ls" }, "exec")).resolves.toMatchObject({ decidedBy: "default" });
  });
});

describe("egress allowlists: routing and validation", () => {
  it("normalises and validates rules", () => {
    expect(normalizeEgressAllow(["PyPI.org", "pypi.org.", "*.Example.com:8443"])).toEqual(["pypi.org", "*.example.com:8443"]);
    for (const bad of ["*", "http://pypi.org", "pypi.org/simple", "a b.com", "*.*.com", "x.com:99999", ""]) {
      expect(() => normalizeEgressAllow([bad])).toThrow(/invalid egress rule/);
    }
  });

  it("coverage: exact, wildcard subdomains, ports must match", () => {
    expect(egressRuleCovered("pypi.org", ["pypi.org"])).toBe(true);
    expect(egressRuleCovered("a.b.example.com", ["*.example.com"])).toBe(true);
    expect(egressRuleCovered("*.b.example.com", ["*.example.com"])).toBe(true);
    expect(egressRuleCovered("example.com", ["*.example.com"])).toBe(false);
    expect(egressRuleCovered("badexample.com", ["*.example.com"])).toBe(false);
    expect(egressRuleCovered("pypi.org:8080", ["pypi.org"])).toBe(false);
  });

  it("routes only to providers that can enforce an allowlist; never to one that can't", async () => {
    const cannot = new MockProvider({ name: "cannot", capabilities: { internet: true } });
    const can = new MockProvider({ name: "can", capabilities: { internet: true, egressAllowlist: true } });
    const bw = new Boxwell({ providers: [cannot, can] });
    expect((await bw.create({ egress: { allow: ["pypi.org"] } })).provider).toBe("can");
    await expect(new Boxwell({ providers: [cannot] }).create({ egress: { allow: ["pypi.org"] } })).rejects.toThrow(RoutingError);
    expect(cannot.createCalls).toHaveLength(0);
  });

  it("internet + egress together is an error", async () => {
    const bw = new Boxwell({ providers: [new MockProvider({ capabilities: { internet: true, egressAllowlist: true } })] });
    await expect(bw.create({ internet: true, egress: { allow: ["pypi.org"] } })).rejects.toThrow(/not both/);
  });
});
