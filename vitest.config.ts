import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Load API keys from .env (never committed) so live cloud tests can run.
if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({ test: { include: ["tests/**/*.test.ts"] } });
