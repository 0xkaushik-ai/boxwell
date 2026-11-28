#!/usr/bin/env node
/**
 * boxwell-bench — benchmark sandbox providers.
 *
 *   npm run bench -- --providers docker,e2b --iterations 10
 *
 * Options:
 *   --providers   comma list (docker,e2b,daytona). Default: docker + cloud providers whose key is set.
 *   --iterations  measured runs per provider (default 5)
 *   --warmup      unmeasured runs first (default 1)
 *   --warm-execs  warm commands per run (default 3)
 *   --image       image/template passed to create()
 *   --out         directory for the JSON + Markdown report (default bench-results/)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DockerProvider } from "../providers/docker.js";
import { E2BProvider } from "../providers/e2b.js";
import { DaytonaProvider } from "../providers/daytona.js";
import type { SandboxProvider } from "../types.js";
import { runBenchmark, toMarkdown } from "./bench.js";

const { values } = parseArgs({
  options: {
    providers: { type: "string" },
    iterations: { type: "string", default: "5" },
    warmup: { type: "string", default: "1" },
    "warm-execs": { type: "string", default: "3" },
    image: { type: "string" },
    out: { type: "string", default: "bench-results" },
  },
});

const env = process.env;
const names = values.providers
  ? values.providers.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  : ["docker", ...(env.E2B_API_KEY ? ["e2b"] : []), ...(env.DAYTONA_API_KEY ? ["daytona"] : [])];

const providers: SandboxProvider[] = names.map((n) => {
  switch (n) {
    case "docker": return new DockerProvider();
    case "e2b": return new E2BProvider();
    case "daytona": return new DaytonaProvider();
    default: throw new Error(`unknown provider: ${n}`);
  }
});

const int = (s: string, name: string) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
};

console.error(`Benchmarking ${names.join(", ")} …`);
const report = await runBenchmark(providers, {
  iterations: int(values.iterations, "iterations"),
  warmup: int(values.warmup, "warmup"),
  warmExecs: int(values["warm-execs"], "warm-execs"),
  createOptions: values.image ? { image: values.image } : undefined,
  onProgress: (e) => process.stderr.write(e.ok ? (e.warmup ? "w" : ".") : "x"),
});
process.stderr.write("\n\n");

const md = toMarkdown(report);
mkdirSync(values.out, { recursive: true });
const stamp = report.finishedAt.replace(/[:.]/g, "-");
const jsonPath = join(values.out, `bench-${stamp}.json`);
const mdPath = join(values.out, `bench-${stamp}.md`);
writeFileSync(jsonPath, JSON.stringify(report, null, 2));
writeFileSync(mdPath, `${md}\n`);

console.log(md);
console.error(`\nSaved ${jsonPath} and ${mdPath}`);
