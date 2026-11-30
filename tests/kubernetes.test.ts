import { execSync } from "node:child_process";
import { release } from "node:os";
import { describe, expect, it } from "vitest";
import { isRetryableKubectlError, KubernetesProvider } from "../src/providers/kubernetes.js";
import { Boxwell } from "../src/router.js";
import { MockProvider } from "../src/providers/mock.js";
import { runConformance } from "./conformance.js";

/** Runs against the current kubectl context (e.g. `minikube start --cni=calico`); skips without a cluster. */
const clusterAvailable = (() => {
  try { return execSync("kubectl get --raw /readyz", { timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim() === "ok"; } catch { return false; }
})();

// In CI the cluster is required: a missing cluster must fail the job, not silently skip it.
if (process.env.BOXWELL_REQUIRE_K8S && !clusterAvailable) {
  throw new Error("BOXWELL_REQUIRE_K8S is set but no Kubernetes cluster is reachable (kubectl get --raw /readyz)");
}

runConformance({
  label: "kubernetes",
  available: clusterAvailable,
  make: () => new KubernetesProvider({ namespace: "boxwell-test" }),
  timeoutMs: 120_000,
  // The pod must be observed running before its lifetime ends, so give it a few seconds.
  lifetimeSec: 5,
  lifetimeGraceMs: 5_000,
  // Warm the node's image cache so the timed tests don't include pulls.
  setup: async () => {
    const p = new KubernetesProvider({ namespace: "boxwell-test" });
    for (const image of ["alpine:3", "python:3.12-alpine", "node:24-alpine"]) await p.destroy((await p.create({ image })).id);
  },
});

/** Kata Containers (e.g. installed with kata-deploy): every sandbox is a microVM with its own kernel. */
const KATA = process.env.BOXWELL_KATA_RUNTIME_CLASS ?? "kata-clh-runtime-rs";
const kataAvailable = clusterAvailable && (() => {
  try { execSync(`kubectl get runtimeclass ${KATA}`, { stdio: "ignore", timeout: 10_000 }); return true; } catch { return false; }
})();
if (process.env.BOXWELL_REQUIRE_KATA && !kataAvailable) throw new Error(`BOXWELL_REQUIRE_KATA is set but RuntimeClass ${KATA} is missing`);

const kata = () => new KubernetesProvider({ namespace: "boxwell-kata-test", runtimeClassName: KATA });
runConformance({
  label: `kubernetes + kata (${KATA})`,
  available: kataAvailable,
  make: kata,
  timeoutMs: 180_000,
  // A microVM has to boot before the pod counts as running: leave room within the lifetime.
  lifetimeSec: 20,
  lifetimeGraceMs: 10_000,
  setup: async () => {
    const p = kata();
    for (const image of ["alpine:3", "python:3.12-alpine"]) await p.destroy((await p.create({ image })).id);
  },
});

describe.skipIf(!kataAvailable)("kata: hardware isolation", () => {
  it("reports microvm isolation and runs its own kernel", async () => {
    const p = kata();
    expect(p.capabilities.isolation).toBe("microvm");
    const bw = new Boxwell({ providers: [new KubernetesProvider({ namespace: "boxwell-kata-test" }), p] });
    const box = await bw.create({ requires: { isolation: "microvm" } });
    try {
      expect(box.provider).toBe(p.name);
      const r = await box.exec("uname -r; cat /sys/class/dmi/id/sys_vendor 2>/dev/null || true");
      const guestKernel = r.stdout.split("\n")[0];
      // minikube/kind run on this machine, so a container would show the host's kernel.
      expect(guestKernel).not.toBe(release());
    } finally {
      await bw.destroyAll();
    }
  }, 180_000);
});

describe("KubernetesProvider pod spec (no cluster needed)", () => {
  const p = new KubernetesProvider();
  const spec = (opts = {}) => p.podManifest("bw-test", opts) as {
    metadata: { labels: Record<string, string>; annotations: Record<string, string> };
    spec: Record<string, any>;
  };

  it("is hardened by default", () => {
    const s = spec().spec;
    expect(s).toMatchObject({ automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", shareProcessNamespace: true });
    expect(s.securityContext.seccompProfile.type).toBe("RuntimeDefault");
    expect(s.containers[0].securityContext).toEqual({ allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ["ALL"] } });
    expect(s.runtimeClassName).toBeUndefined();
  });

  it("maps lifetime, env, resources, labels and metadata", () => {
    const m = spec({ timeoutSec: 60, env: { A: "1" }, resources: { cpu: 0.5, memoryMb: 256 }, internet: true, metadata: { team: "x" } });
    expect(m.spec.activeDeadlineSeconds).toBe(60);
    expect(m.spec.containers[0].command).toEqual(["sleep", "60"]);
    expect(m.spec.containers[0].env).toEqual([{ name: "A", value: "1" }]);
    expect(m.spec.containers[0].resources.limits).toEqual({ cpu: "0.5", memory: "256Mi" });
    expect(m.metadata.labels).toEqual({ "boxwell.io/sandbox": "1", "boxwell.io/name": "bw-test", "boxwell.io/internet": "true" });
    expect(JSON.parse(m.metadata.annotations["boxwell.io/metadata"])).toEqual({ team: "x" });
  });

  it("uses the RuntimeClass for isolation and naming", () => {
    const g = new KubernetesProvider({ runtimeClassName: "gvisor" });
    expect(g.name).toBe("kubernetes-gvisor");
    expect(g.capabilities.isolation).toBe("gvisor");
    expect((g.podManifest("bw-x", {}) as any).spec.runtimeClassName).toBe("gvisor");
    expect(new KubernetesProvider({ runtimeClassName: "kata-qemu" }).capabilities.isolation).toBe("microvm");
    expect(p.capabilities.isolation).toBe("container");
  });

  it("network policies deny all by default and keep internet sandboxes off private ranges and metadata", () => {
    const [deny, allow] = (p.networkPolicyManifest() as any).items;
    expect(deny.spec).toEqual({ podSelector: { matchLabels: { "boxwell.io/sandbox": "1" } }, policyTypes: ["Ingress", "Egress"] });
    expect(allow.spec.podSelector.matchLabels).toEqual({ "boxwell.io/sandbox": "1", "boxwell.io/internet": "true" });
    expect(allow.spec.policyTypes).toEqual(["Egress"]);
    expect(allow.spec.egress[0].to[0].ipBlock.except).toEqual(expect.arrayContaining(["10.0.0.0/8", "169.254.0.0/16", "192.168.0.0/16"]));
  });

  it("egress allowlist: sandbox reaches only its own proxy; proxy accepts only its sandbox and reaches only public IPs", () => {
    const [toProxy, proxyPol] = (p.egressPolicyManifest("bw-x") as any).items;
    expect(toProxy.spec).toEqual({
      podSelector: { matchLabels: { "boxwell.io/name": "bw-x" } },
      policyTypes: ["Egress"],
      egress: [{ to: [{ podSelector: { matchLabels: { "boxwell.io/egress-proxy-for": "bw-x" } } }], ports: [{ protocol: "TCP", port: 47128 }] }],
    });
    expect(proxyPol.spec.podSelector.matchLabels).toEqual({ "boxwell.io/egress-proxy-for": "bw-x" });
    expect(proxyPol.spec.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { "boxwell.io/name": "bw-x" } } }], ports: [{ protocol: "TCP", port: 47128 }] }]);
    expect(proxyPol.spec.egress[0].to[0].ipBlock.except).toEqual(expect.arrayContaining(["10.0.0.0/8", "169.254.0.0/16"]));
    for (const pol of [toProxy, proxyPol]) expect(pol.metadata.labels).toEqual({ "boxwell.io/owner": "bw-x" });
  });

  it("egress proxy pod is non-root, read-only, without capabilities or API token, and limited in lifetime", () => {
    const m = p.egressProxyManifest("bw-x", ["pypi.org"], 300) as any;
    expect(m.metadata).toEqual({ name: "bw-x-egress", labels: { "boxwell.io/owner": "bw-x", "boxwell.io/egress-proxy-for": "bw-x" } });
    expect(m.metadata.labels["boxwell.io/sandbox"]).toBeUndefined(); // not listed as a sandbox
    expect(m.spec).toMatchObject({ automountServiceAccountToken: false, enableServiceLinks: false, activeDeadlineSeconds: 300 });
    expect(m.spec.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000 });
    const c = m.spec.containers[0];
    expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, privileged: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    expect(c.env).toEqual(expect.arrayContaining([{ name: "BOXWELL_EGRESS_ALLOW", value: '["pypi.org"]' }]));
    expect(c.env.find((e: any) => e.name === "BOXWELL_EGRESS_ALLOW_PRIVATE")).toBeUndefined();
  });

  it("declares egress allowlists only when it manages NetworkPolicies", () => {
    expect(new KubernetesProvider().capabilities.egressAllowlist).toBe(true);
    expect(new KubernetesProvider({ networkPolicies: false }).capabilities.egressAllowlist).toBe(false);
  });
});

describe("KubernetesProvider error classification", () => {
  it("an unreachable or unconfigured cluster is retryable, so the router falls back", () => {
    for (const msg of [
      "The connection to the server localhost:8080 was refused - did you specify the right host or port?",
      "Unable to connect to the server: dial tcp 192.168.49.2:8443: i/o timeout",
      "error: You must be logged in to the server (Unauthorized)",
      'error: context "prod" does not exist',
      "Error from server (ServiceUnavailable): the server is currently unable to handle the request",
    ]) expect(isRetryableKubectlError(msg), msg).toBe(true);
  });

  it("bad requests stay fatal", () => {
    for (const msg of [
      'Error from server (NotFound): pods "bw-x" not found',
      'The Pod "bw-x" is invalid: spec.containers[0].image: Required value',
    ]) expect(isRetryableKubectlError(msg), msg).toBe(false);
  });

  it("falls back to the next provider when the cluster is unreachable", async () => {
    // A kubectl that always fails like an unreachable API server.
    const k8s = new KubernetesProvider({ kubectlPath: "sh", context: "unused" });
    (k8s as unknown as { kubectl: () => Promise<unknown> }).kubectl = async () => ({
      stdout: Buffer.from(""), code: 1, timedOut: false,
      stderr: "The connection to the server localhost:8080 was refused - did you specify the right host or port?",
    });
    const bw = new Boxwell({ providers: [k8s, new MockProvider({ name: "local" })] });
    expect((await bw.create()).provider).toBe("local");
  });
});
