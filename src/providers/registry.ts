import type { SandboxProvider } from "../types.js";
import { DaytonaProvider } from "./daytona.js";
import { DockerProvider, GVisorProvider, PodmanProvider } from "./docker.js";
import { E2BProvider } from "./e2b.js";
import { KubernetesProvider } from "./kubernetes.js";

/** Names accepted by BOXWELL_PROVIDERS and `boxwell-bench --providers`. */
export const PROVIDER_NAMES = ["docker", "gvisor", "podman", "podman-gvisor", "kubernetes", "kubernetes-gvisor", "kubernetes-kata", "e2b", "daytona"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export interface ProviderFactoryOptions {
  /** Default image for the container providers (docker, gvisor, podman*, kubernetes*). */
  defaultImage?: string;
}

/** Build a provider from its CLI/env name. */
export function providerFromName(name: string, opts: ProviderFactoryOptions = {}): SandboxProvider {
  const local = { defaultImage: opts.defaultImage };
  switch (name.trim().toLowerCase() as ProviderName) {
    case "docker": return new DockerProvider(local);
    case "gvisor": return new GVisorProvider(local);
    case "podman": return new PodmanProvider(local);
    case "podman-gvisor": return new PodmanProvider({ ...local, runtime: "runsc" });
    case "kubernetes": return new KubernetesProvider(local);
    case "kubernetes-gvisor": return new KubernetesProvider({ ...local, runtimeClassName: "gvisor" });
    // Kata Containers (kata-deploy's default runtime): every sandbox is a lightweight VM with its own kernel.
    case "kubernetes-kata": return new KubernetesProvider({ ...local, name: "kubernetes-kata", runtimeClassName: "kata-clh-runtime-rs" });
    case "e2b": return new E2BProvider();
    case "daytona": return new DaytonaProvider();
    default: throw new Error(`unknown provider "${name}" (known: ${PROVIDER_NAMES.join(", ")})`);
  }
}

/** Parse a comma list ("docker,e2b"), or default to docker + every cloud provider whose key is set. */
export function providerNames(list: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  if (list) return list.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return ["docker", ...(env.E2B_API_KEY ? ["e2b"] : []), ...(env.DAYTONA_API_KEY ? ["daytona"] : [])];
}
