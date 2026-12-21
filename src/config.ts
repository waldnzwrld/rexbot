import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Address, ConnectorConfig } from "./types.ts";

export interface AgentConfig {
  preset?: "claude" | "codex";
  args?: string[];
  command?: string[];
}

export interface Automation {
  name: string;
  schedule: string;
  prompt: string;
  reportTo?: { connector: string; address: Address };
}

export interface BotConfig {
  name: string;
  dir: string;
  agent: AgentConfig;
  repo?: string;
  workdir?: string;
  allow: string[];
  /** Connectors this bot's jobs may `rexbot post` to, beyond their own thread. */
  postTo: string[];
  maxConcurrent: number;
  /** Days after a job finishes before its window is closed and its worktree removed. */
  cleanupDays: number;
  automations: Automation[];
}

export interface Config {
  home: string;
  http: { host: string; port: number };
  connectors: Record<string, ConnectorConfig>;
}

export function homeDir(): string {
  return expandHome(process.env.REXBOT_HOME || join(homedir(), ".rexbot"));
}

/** Daemon URL for local callers; agents and the CLI use loopback even when it listens on all interfaces. */
export function loopbackUrl(host: string, port: number): string {
  const h = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${h.includes(":") ? `[${h}]` : h}:${port}`;
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

/** Resolve `env:NAME` and `file:PATH` string values, recursively. */
export function resolveSecrets<T>(value: T, baseDir: string): T {
  if (typeof value === "string") {
    if (value.startsWith("env:")) {
      const name = value.slice(4);
      const v = process.env[name];
      if (v === undefined) throw new Error(`environment variable ${name} is not set`);
      return v as T;
    }
    if (value.startsWith("file:")) {
      return readFileSync(resolve(baseDir, expandHome(value.slice(5))), "utf8").trim() as T;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveSecrets(v, baseDir)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveSecrets(v, baseDir)])) as T;
  }
  return value;
}

function readJson(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
}

export function loadConfig(home = homeDir()): Config {
  const path = join(home, "config.json");
  const raw = existsSync(path) ? readJson(path) : {};
  const http = (raw.http ?? {}) as Partial<Config["http"]>;
  const connectors = resolveSecrets((raw.connectors ?? {}) as Record<string, ConnectorConfig>, home);
  for (const [name, c] of Object.entries(connectors)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) throw new Error(`connector name "${name}" must be alphanumeric`);
    if (typeof c?.type !== "string") throw new Error(`connector "${name}" needs a "type"`);
  }
  return {
    home,
    http: { host: http.host ?? "127.0.0.1", port: http.port ?? 7717 },
    connectors,
  };
}

export const BOT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** `bots/<name>/paused` holds an ISO end time, or nothing when the bot is disabled until enabled. */
export const pauseFile = (botDir: string) => join(botDir, "paused");

/** When the bot's pause ends (Infinity: disabled), or undefined when it is active. Read per call so `rexbot pause` needs no daemon restart. */
export function pausedUntil(botDir: string, now = Date.now()): number | undefined {
  const file = pauseFile(botDir);
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; // also when `rexbot enable` removes it mid-read
    throw e;
  }
  const until = text ? Date.parse(text) : Infinity;
  if (Number.isNaN(until)) return Infinity; // a hand-edited file that does not parse keeps the bot off rather than on
  return until > now ? until : undefined;
}

export function loadBots(home = homeDir()): BotConfig[] {
  const dir = join(home, "bots");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "bot.json")))
    .map((d) => loadBot(join(dir, d.name)));
}

export function loadBot(dir: string): BotConfig {
  const name = dir.split("/").pop()!;
  if (!BOT_NAME.test(name)) throw new Error(`bot folder "${name}" must be lowercase alphanumeric, - or _`);
  const raw = readJson(join(dir, "bot.json"));
  const agent = (raw.agent ?? { preset: "claude" }) as AgentConfig;
  if (agent.command && !agent.command.length) throw new Error(`bot ${name}: agent "command" must not be empty`);
  if (!agent.command && agent.preset !== "claude" && agent.preset !== "codex") {
    throw new Error(`bot ${name}: agent needs "preset" (claude|codex) or "command"`);
  }
  // The job runs as `env K=V ... <command>`: env would read a leading `-x` as an option and `a=b` as an assignment.
  if (agent.command && /^-|=/.test(agent.command[0])) {
    throw new Error(`bot ${name}: agent command program "${agent.command[0]}" must not start with "-" or contain "="`);
  }
  // A string here would be spread into characters, and "*" would admit everyone.
  const strings = (key: string, value: unknown = raw[key]): string[] => {
    const v = value ?? [];
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) throw new Error(`bot ${name}: "${key}" must be a list of strings`);
    return v;
  };
  if (agent.args !== undefined) agent.args = strings("agent.args", agent.args);
  const cleanupDays = raw.cleanupDays ?? 7;
  if (typeof cleanupDays !== "number" || !(cleanupDays > 0)) throw new Error(`bot ${name}: "cleanupDays" must be a positive number`);
  const maxConcurrent = raw.maxConcurrent ?? 2;
  if (typeof maxConcurrent !== "number" || !Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new Error(`bot ${name}: "maxConcurrent" must be a positive whole number`);
  const automations = (raw.automations ?? []) as Automation[];
  for (const a of automations) {
    if (!a.name || !a.schedule || !a.prompt) throw new Error(`bot ${name}: automation needs name, schedule, prompt`);
  }
  return {
    name,
    dir,
    agent,
    repo: typeof raw.repo === "string" ? resolve(dir, expandHome(raw.repo)) : undefined,
    workdir: typeof raw.workdir === "string" ? resolve(dir, expandHome(raw.workdir)) : undefined,
    allow: strings("allow"),
    postTo: strings("postTo"),
    maxConcurrent,
    cleanupDays,
    automations,
  };
}
