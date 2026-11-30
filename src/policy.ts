/**
 * Security policy layer: decide what an agent may do, ask a human for risky actions, and keep an
 * audit log of everything.
 *
 * What is a security boundary and what is not:
 * - Isolation floor, network (internet decision, egress allowlist ceiling) and lifetime cap are
 *   enforced by the sandbox engine/cluster: code inside the sandbox cannot get around them.
 * - Command/path rules match the text of a request. A determined attacker can phrase a command so
 *   a pattern misses it (`r''m`, base64, a script file), so treat rules as guardrails and approval
 *   triggers, not as the wall. The wall is isolation + network policy.
 */
import { appendFileSync } from "node:fs";
import { egressRuleCovered, normalizeEgressAllow } from "./egress.js";
import { ISOLATION_LEVELS, isolationAtLeast, type Isolation } from "./types.js";

export type Decision = "allow" | "ask" | "deny";

/** What a rule can target. "command" covers both exec() and startProcess(). */
export type PolicyAction = "create" | "command" | "writeFile" | "readFile" | "listFiles" | "exposePort" | "killProcess" | "destroy";
export const POLICY_ACTIONS: readonly PolicyAction[] = ["create", "command", "writeFile", "readFile", "listFiles", "exposePort", "killProcess", "destroy"];

export interface PolicyRule {
  /** Which requests the rule applies to. */
  action: PolicyAction | PolicyAction[] | "*";
  /**
   * Regular expression tested against the request's target: the command for "command", the path for
   * file actions, the port for "exposePort", the image or preset for "create". Omit to match everything.
   */
  match?: string | RegExp;
  decision: Decision;
  /** Shown in errors, approval prompts and the audit log. */
  reason?: string;
}

export interface PolicyConfig {
  /** Minimum isolation for every sandbox; stronger requests are kept, weaker ones are raised. */
  isolation?: Isolation;
  /** Unrestricted internet (`internet: true`). Default "allow". */
  internet?: Decision;
  /**
   * Ceiling for egress allowlists: a sandbox may only ask for these domains (or subdomains of a
   * "*.domain" entry). Undefined = any domain may be requested.
   */
  allowedDomains?: string[];
  /** Longest allowed sandbox lifetime. Sandboxes without a timeout get this one. */
  maxTimeoutSec?: number;
  /** Checked in order; the first rule that matches decides. */
  rules?: PolicyRule[];
  /** Decision when no rule matches. Default "allow". */
  default?: Decision;
}

/** What an approver is asked to decide. */
export interface ApprovalRequest {
  action: PolicyAction | "internet";
  /** Command, path, port, image/preset, or "unrestricted internet". */
  target: string;
  provider?: string;
  sandboxId?: string;
  /** Why approval is needed (the rule's reason). */
  reason?: string;
}

/** Return true to allow. Throwing or returning false denies. */
export type Approver = (req: ApprovalRequest) => boolean | Promise<boolean>;

/** One line of the audit log. */
export interface AuditRecord {
  ts: string;
  /** API operation: create, exec, startProcess, writeFile, readFile, listFiles, getPortUrl, killProcess, destroy. */
  op: string;
  target?: string;
  provider?: string;
  sandboxId?: string;
  decision: "allow" | "deny";
  /** "policy" = fixed setting (isolation, network, lifetime), "rule" = a rule, "approval" = a human/approver, "default" = no rule matched. */
  decidedBy: "policy" | "rule" | "approval" | "default";
  /** Index of the rule that matched. */
  rule?: number;
  reason?: string;
  exitCode?: number;
  durationMs?: number;
  bytes?: number;
  /** Set when the operation was allowed but failed. */
  error?: string;
  details?: Record<string, unknown>;
}

export type AuditSink = (record: AuditRecord) => void | Promise<void>;

/** A request the policy refused. Never retried on another provider. */
export class PolicyError extends Error {
  constructor(message: string, readonly action: string, readonly target: string, readonly reason?: string) {
    super(message);
    this.name = "PolicyError";
  }
}

/** Audit sink that appends one JSON object per line to a file (created with mode 0600). */
export function jsonlAuditLog(path: string): AuditSink {
  return (r) => appendFileSync(path, `${JSON.stringify(r)}\n`, { mode: 0o600 });
}

const MAX_TARGET = 10_000;

type Decided = { decidedBy: AuditRecord["decidedBy"]; rule?: number; reason?: string };

/** Applies a PolicyConfig, asks the approver, and writes the audit log. Used by Boxwell and Sandbox. */
export class Guard {
  private readonly policy: PolicyConfig;
  private readonly rules: { action: PolicyAction[] | "*"; re?: RegExp; decision: Decision; reason?: string }[];
  private readonly sinks: AuditSink[];

  constructor(policy: PolicyConfig = {}, private readonly approver?: Approver, sinks: AuditSink[] = []) {
    this.policy = validatePolicy(policy);
    this.rules = (this.policy.rules ?? []).map((r) => ({
      action: r.action === "*" ? "*" : Array.isArray(r.action) ? r.action : [r.action],
      re: r.match === undefined ? undefined : r.match instanceof RegExp ? r.match : new RegExp(r.match),
      decision: r.decision,
      reason: r.reason,
    }));
    this.sinks = sinks;
  }

  get config(): Readonly<PolicyConfig> {
    return this.policy;
  }

  /**
   * Check a create request and return the adjustments the policy makes (isolation floor, default
   * lifetime). Throws PolicyError (and audits the denial) when refused.
   */
  async checkCreate(req: {
    target: string; internet?: boolean; egress?: string[]; timeoutSec?: number; isolation?: Isolation;
  }): Promise<{ isolation?: Isolation; timeoutSec?: number; decided: Decided }> {
    const p = this.policy;
    const deny = (reason: string): never => this.deny({ op: "create", target: req.target, decidedBy: "policy", reason }, "create");

    let timeoutSec = req.timeoutSec;
    if (p.maxTimeoutSec !== undefined) {
      if (!timeoutSec) timeoutSec = p.maxTimeoutSec;
      else if (timeoutSec > p.maxTimeoutSec) deny(`timeoutSec ${timeoutSec} exceeds the policy maximum of ${p.maxTimeoutSec}`);
    }

    if (req.internet) {
      const d = p.internet ?? "allow";
      if (d === "deny") deny("unrestricted internet is not allowed by policy (use an egress allowlist)");
      if (d === "ask") await this.ask({ action: "internet", target: "unrestricted internet", reason: "policy requires approval for internet access" }, "create");
    }

    if (req.egress && p.allowedDomains) {
      const outside = req.egress.filter((d) => !egressRuleCovered(d, p.allowedDomains!));
      if (outside.length) deny(`egress to ${outside.join(", ")} is outside the policy's allowed domains`);
    }

    const isolation = p.isolation && !isolationAtLeast(req.isolation, p.isolation) ? p.isolation : req.isolation;
    const decided = await this.check({ action: "create", target: req.target }, "create");
    return { isolation, timeoutSec, decided };
  }

  /** Decide a request with the rules (asking the approver if needed). Throws PolicyError when denied. */
  async check(req: ApprovalRequest, op: string): Promise<Decided> {
    const i = this.rules.findIndex((r) => (r.action === "*" || r.action.includes(req.action as PolicyAction)) && (!r.re || r.re.test(req.target)));
    const rule = i >= 0 ? this.rules[i] : undefined;
    const decision = rule?.decision ?? this.policy.default ?? "allow";
    const base: Decided = { decidedBy: rule ? "rule" : "default", rule: rule ? i : undefined, reason: rule?.reason };
    if (decision === "allow") return base;
    if (decision === "deny") {
      return this.deny({ op, target: req.target, provider: req.provider, sandboxId: req.sandboxId, ...base, reason: base.reason ?? "denied by policy" }, req.action);
    }
    return this.ask({ ...req, reason: base.reason ?? "policy requires approval" }, op, base.rule);
  }

  /** Write an audit record to every sink. A failing sink is reported on stderr, never thrown. */
  audit(r: Omit<AuditRecord, "ts">): void {
    if (!this.sinks.length) return;
    const rec: AuditRecord = { ts: new Date().toISOString(), ...r, ...(r.target && r.target.length > MAX_TARGET ? { target: `${r.target.slice(0, MAX_TARGET)}…` } : {}) };
    for (const s of this.sinks) {
      try {
        const p = s(rec);
        if (p && typeof (p as Promise<void>).catch === "function") (p as Promise<void>).catch((e) => auditFailed(e));
      } catch (e) { auditFailed(e); }
    }
  }

  private async ask(req: ApprovalRequest, op: string, rule?: number): Promise<Decided> {
    let ok = false;
    let why = req.reason;
    if (!this.approver) why = `${req.reason ?? "approval required"} — no approver configured`;
    else {
      try { ok = (await this.approver(req)) === true; } catch (e) { why = `approver failed: ${e instanceof Error ? e.message : String(e)}`; }
    }
    if (!ok) return this.deny({ op, target: req.target, provider: req.provider, sandboxId: req.sandboxId, decidedBy: "approval", rule, reason: why ?? "not approved" }, req.action);
    return { decidedBy: "approval", rule, reason: req.reason };
  }

  private deny(r: Omit<AuditRecord, "ts" | "decision">, action: string): never {
    this.audit({ ...r, decision: "deny" });
    throw new PolicyError(`blocked by policy: ${r.op} ${short(r.target ?? "")} — ${r.reason}`, action, r.target ?? "", r.reason);
  }
}

let warned = false;
function auditFailed(e: unknown): void {
  if (warned) return;
  warned = true;
  console.error("[boxwell] audit sink failed:", e instanceof Error ? e.message : e);
}

function short(s: string): string {
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

const DECISIONS: readonly Decision[] = ["allow", "ask", "deny"];

/** Validate a policy (e.g. loaded from JSON) and return it; throws a readable error. */
export function validatePolicy(input: unknown): PolicyConfig {
  const fail = (m: string): never => { throw new Error(`invalid policy: ${m}`); };
  if (input === null || typeof input !== "object" || Array.isArray(input)) fail("must be an object");
  const p = { ...(input as Record<string, unknown>) };
  const known = ["isolation", "internet", "allowedDomains", "maxTimeoutSec", "rules", "default"];
  for (const k of Object.keys(p)) if (!known.includes(k)) fail(`unknown field "${k}" (known: ${known.join(", ")})`);
  if (p.isolation !== undefined && !ISOLATION_LEVELS.includes(p.isolation as Isolation)) fail(`isolation must be one of ${ISOLATION_LEVELS.join(", ")}`);
  for (const k of ["internet", "default"]) {
    if (p[k] !== undefined && !DECISIONS.includes(p[k] as Decision)) fail(`${k} must be "allow", "ask" or "deny"`);
  }
  if (p.maxTimeoutSec !== undefined && !(Number.isInteger(p.maxTimeoutSec) && (p.maxTimeoutSec as number) > 0)) fail("maxTimeoutSec must be a positive integer");
  if (p.allowedDomains !== undefined) {
    try { p.allowedDomains = normalizeEgressAllow(p.allowedDomains as string[]); } catch (e) { fail(`allowedDomains: ${(e as Error).message}`); }
  }
  if (p.rules !== undefined) {
    if (!Array.isArray(p.rules)) fail("rules must be an array");
    (p.rules as unknown[]).forEach((r, i) => {
      if (!r || typeof r !== "object") fail(`rules[${i}] must be an object`);
      const rule = r as Record<string, unknown>;
      const actions = rule.action === "*" ? [] : Array.isArray(rule.action) ? rule.action : [rule.action];
      for (const a of actions) if (!POLICY_ACTIONS.includes(a as PolicyAction)) fail(`rules[${i}].action "${String(a)}" (known: *, ${POLICY_ACTIONS.join(", ")})`);
      if (!DECISIONS.includes(rule.decision as Decision)) fail(`rules[${i}].decision must be "allow", "ask" or "deny"`);
      if (rule.match !== undefined && !(rule.match instanceof RegExp)) {
        if (typeof rule.match !== "string") fail(`rules[${i}].match must be a string (regular expression)`);
        try { new RegExp(rule.match as string); } catch (e) { fail(`rules[${i}].match: ${(e as Error).message}`); }
      }
    });
  }
  return p as PolicyConfig;
}
