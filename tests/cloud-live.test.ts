/**
 * Live tests against the real E2B / Daytona APIs.
 * Each suite runs only if its API key is set (env var or .env file); otherwise it is skipped.
 * They create real sandboxes, so they cost a little of your free credits.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Boxwell } from "../src/router.js";
import { E2BProvider } from "../src/providers/e2b.js";
import { DaytonaProvider } from "../src/providers/daytona.js";
import { MockProvider } from "../src/providers/mock.js";
import { PRESETS, type SandboxProvider } from "../src/types.js";
import { runConformance } from "./conformance.js";
import { PRESET_CONTRACT } from "./preset-contract.js";

// The same conformance suite as the local engines. Cloud calls are slower, so timeouts are generous.
runConformance({ label: "live e2b", available: !!process.env.E2B_API_KEY, make: () => new E2BProvider(), timeoutMs: 120_000, lifetimeSec: 5, lifetimeGraceMs: 10_000 });
// Daytona lifetimes are whole minutes (ttlMinutes), too slow for a test.
runConformance({ label: "live daytona", available: !!process.env.DAYTONA_API_KEY, make: () => new DaytonaProvider(), timeoutMs: 120_000, lifetimeSec: false });

const suites: [string, string, () => SandboxProvider][] = [
  ["e2b", "E2B_API_KEY", () => new E2BProvider()],
  ["daytona", "DAYTONA_API_KEY", () => new DaytonaProvider()],
];

for (const [name, envVar, make] of suites) {
  describe.skipIf(!process.env[envVar])(`live: ${name}`, () => {
    const p = make();
    const bw = new Boxwell({ providers: [new MockProvider({ name: "down", failCreate: "retryable" }), p] });
    afterAll(() => bw.destroyAll(), 120_000);

    it("health check passes", async () => {
      expect(await p.healthCheck()).toBe(true);
    }, 30_000);

    it("full lifecycle through the router, with fallback", async () => {
      const box = await bw.create({ timeoutSec: 300, env: { GREETING: "hi" } });
      expect(box.provider).toBe(name);

      const r = await box.exec('echo "$GREETING $X"; echo oops >&2; exit 3', { env: { X: "there" }, cwd: "/tmp" });
      expect(r).toMatchObject({ stdout: "hi there\n", stderr: "oops\n", exitCode: 3 });

      await box.writeFile("/tmp/boxwell/test.txt", "file-content");
      expect(await box.readText("/tmp/boxwell/test.txt")).toBe("file-content");

      const chunks: string[] = [];
      await box.exec("echo one; sleep 1; echo two", { onStdout: (c) => chunks.push(c) });
      expect(chunks.join("")).toContain("one\n");
      expect(chunks.join("")).toContain("two\n");

      expect((await box.exec("sleep 30", { timeoutSec: 2 })).exitCode).toBe(124);

      await box.destroy();
    }, 180_000);

    it.each(PRESETS)("preset %s keeps its contract", async (preset) => {
      const box = await new Boxwell({ providers: [p] }).create({ preset, timeoutSec: 300 });
      try {
        for (const check of PRESET_CONTRACT[preset]) {
          const r = await box.exec(check.command);
          expect(r.exitCode, `${check.command}\n${r.stderr}`).toBe(0);
          expect(r.stdout).toMatch(check.expect);
        }
      } finally {
        await box.destroy();
      }
    }, 180_000);
  });
}
