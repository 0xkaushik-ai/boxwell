import { execFileSync } from "node:child_process";

/**
 * Make sure a container image is available locally, pulling it only when it is missing.
 * Tests then work offline (or when the registry is unreachable) as long as the image is cached.
 */
export function ensureImage(image: string, cli: "docker" | "podman" = "docker"): void {
  try {
    execFileSync(cli, ["image", "inspect", image], { stdio: "ignore" });
  } catch {
    execFileSync(cli, ["pull", "-q", image], { stdio: "ignore" });
  }
}
