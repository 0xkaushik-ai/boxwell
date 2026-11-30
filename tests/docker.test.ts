import { execSync } from "node:child_process";
import { DockerProvider, GVisorProvider, PodmanProvider } from "../src/providers/docker.js";
import { runConformance } from "./conformance.js";
import { ensureImage } from "./images.js";

const ok = (cmd: string) => { try { execSync(cmd, { stdio: "ignore", timeout: 20_000 }); return true; } catch { return false; } };
const dockerAvailable = ok("docker info");
const dockerRuntimes = (() => { try { return execSync("docker info --format '{{json .Runtimes}}'").toString(); } catch { return ""; } })();
const podmanAvailable = ok("podman info");

// Docker can only publish ports from a networked container.
const ports = { createOptions: { internet: true } };

/** The same conformance suite for every container engine found on this machine (gVisor/Podman skip until installed). */
runConformance({
  label: "docker", available: dockerAvailable, make: () => new DockerProvider(), ports,
  setup: () => { ensureImage("alpine:3"); ensureImage("python:3.12-alpine"); ensureImage("node:24-alpine"); },
});

runConformance({
  label: "gvisor (docker + runsc)", available: dockerAvailable && dockerRuntimes.includes('"runsc"'), make: () => new GVisorProvider(), ports,
  setup: () => { ensureImage("alpine:3"); ensureImage("python:3.12-alpine"); ensureImage("node:24-alpine"); },
});

runConformance({
  label: "podman", available: podmanAvailable, make: () => new PodmanProvider(), ports,
  setup: () => { ensureImage("docker.io/library/alpine:3", "podman"); ensureImage("docker.io/library/python:3.12-alpine", "podman"); ensureImage("docker.io/library/node:24-alpine", "podman"); },
});
