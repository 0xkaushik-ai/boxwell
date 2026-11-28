import type { Preset } from "../src/types.js";

/**
 * What each preset promises, as commands that must exit 0 and print a match.
 * Shared by the Docker suite (tests/presets.test.ts) and the live cloud suite.
 */
export const PRESET_CONTRACT: Record<Preset, { command: string; expect: RegExp }[]> = {
  base: [
    { command: "echo ok && ls / >/dev/null && cat /etc/os-release >/dev/null && echo done", expect: /^ok\ndone\n$/ },
  ],
  python: [
    { command: "python3 -c 'print(6*7)'", expect: /^42\n$/ },
    { command: "python3 -m pip --version", expect: /^pip \d+/ },
  ],
  node: [
    { command: "node -e 'console.log(6*7)'", expect: /^42\n$/ },
    { command: "npm --version", expect: /^\d+\.\d+/ },
  ],
};
