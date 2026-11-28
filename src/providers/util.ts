import { ProviderError } from "../types.js";

/** Quote a string for POSIX sh: 'it'"'"'s' style. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

/** Wrap a command with cwd + env so it runs the same way on any provider shell. */
export function wrapCommand(command: string, cwd?: string, env?: Record<string, string>): string {
  const vars = Object.entries(env ?? {}).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ProviderError(`invalid env var name: ${k}`, "boxwell", false);
    return `${k}=${shq(v)}`;
  });
  const run = `${vars.length ? `env ${vars.join(" ")} ` : ""}sh -c ${shq(command)}`;
  return cwd ? `cd ${shq(cwd)} && ${run}` : run;
}

export function dirname(path: string): string {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

export function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? new TextEncoder().encode(content) : content;
}

export function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? "";
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Network-level failures (fetch/axios/socket) are always worth trying elsewhere. */
export function isNetworkError(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? "";
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR/.test(code) || /fetch failed|network|socket hang up/i.test(errorMessage(e));
}

/** Load an optional peer-dependency SDK with a helpful error. */
export async function loadSdk<T>(pkg: string, provider: string): Promise<T> {
  try {
    return (await import(pkg)) as T;
  } catch (e) {
    throw new ProviderError(`${provider}: SDK "${pkg}" is not installed. Run: npm install ${pkg}`, provider, true, e);
  }
}
