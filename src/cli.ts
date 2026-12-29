import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { BOT_NAME, expandHome, homeDir, loadBots, loadConfig, loopbackUrl, pauseFile, pausedUntil } from "./config.ts";
import type { Job } from "./jobs.ts";
import { FINISHED } from "./jobs.ts";
import { RexCli } from "./rex.ts";
import { adminToken, serve } from "./server.ts";
import { skill } from "./skill.ts";

const USAGE = `rexbot — Rex bots driven from Slack, GitHub, Linear, webhooks and more

Operator:
  rexbot init
  rexbot serve
  rexbot bot new NAME [--preset claude|codex] [--repo DIR] [--purpose TEXT] [-- COMMAND...]
  rexbot bot ls
  rexbot pause BOT WEEKS [DAYS [HOURS [MINUTES]]]   e.g. pause pr-review 0 1 5 0 (29 hours)
  rexbot disable BOT
  rexbot enable BOT                                 ends a pause or a disable
  rexbot skill setup|status|remove [--force]       teach Claude Code, Codex, opencode, pi to use rexbot
  rexbot skill show                                 the guide that skill gives agents
  rexbot send BOT TEXT [--wait] [--thread T]       --thread answers a question from an earlier send
  rexbot jobs [--all]
  rexbot job ID
  rexbot open ID [--client C]
  rexbot cancel ID

Inside a job (uses REXBOT_URL, REXBOT_JOB):
  rexbot reply TEXT
  rexbot ask QUESTION [--option X]...
  rexbot done [SUMMARY] [--failed]
  rexbot post --connector C --address JSON TEXT

rexbot --version prints the version and commit. TEXT of "-" reads stdin. State lives in $REXBOT_HOME (default ~/.rexbot).`;

class UsageError extends Error {}

type Json = Record<string, unknown>;

async function request(url: string, token: string, method: string, body?: unknown): Promise<{ status: number; data: Json }> {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Json;
  if (res.status >= 400) throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
  return { status: res.status, data };
}

function daemonUrl(home: string): string {
  if (process.env.REXBOT_URL) return process.env.REXBOT_URL;
  const { host, port } = loadConfig(home).http;
  return loopbackUrl(host, port);
}

const admin = (home: string) => (method: string, path: string, body?: unknown) => request(daemonUrl(home) + path, adminToken(home), method, body).then((r) => r.data);

function jobClient(home: string) {
  const url = process.env.REXBOT_URL;
  const id = process.env.REXBOT_JOB;
  if (!url || !id) throw new UsageError("this command runs inside a rexbot job (REXBOT_URL and REXBOT_JOB are unset)");
  const token = readFileSync(join(home, "jobs", id, "token"), "utf8").trim();
  return (method: string, path: string, body?: unknown) => request(`${url}/api/jobs/${id}${path}`, token, method, body);
}

function text(positionals: string[], what: string, optional = false): string {
  const t = positionals.join(" ");
  if (t === "-") return readFileSync(0, "utf8").trim();
  if (!t && !optional) throw new UsageError(`${what} required`);
  return t;
}

const label = (j: Job) => (j.source.title ?? j.prompt).split("\n")[0].slice(0, 60);

function printJob(j: Job): void {
  console.log(`${j.id}  ${j.bot}  ${j.state}`);
  console.log(`  from ${j.source.connector}:${j.source.user.id} (thread ${j.source.thread})${j.parent ? `, follow-up to ${j.parent}` : ""}`);
  if (j.workdir) console.log(`  workdir ${j.workdir}${j.branch ? ` (branch ${j.branch})` : ""}`);
  if (j.rex) console.log(`  rex session ${j.rex.session} window ${j.rex.window}`);
  for (const e of j.events) console.log(`  ${e.at.slice(11, 19)} ${e.kind.padEnd(8)} ${e.text.replaceAll("\n", "\n" + " ".repeat(20))}`);
}

async function sendAndWait(api: ReturnType<typeof admin>, bot: string, body: string, wait: boolean, thread?: string): Promise<number> {
  const job = (await api("POST", "/api/messages", { bot, text: body, ...(thread ? { thread } : {}) })) as unknown as Job | null;
  if (!job) throw new Error("the daemon did not start a job");
  console.log(`job ${job.id} ${job.state}`);
  if (!wait) return 0;
  let seen = 0;
  let hinted = false;
  for (;;) {
    const j = (await api("GET", `/api/jobs/${job.id}`)) as unknown as Job;
    for (const e of j.events.slice(seen)) if (["reply", "ask", "answer", "finished", "error"].includes(e.kind)) console.log(`[${e.kind}] ${e.text}`);
    seen = j.events.length;
    if (FINISHED.has(j.state)) return j.state === "done" ? 0 : 1;
    if (j.state === "needs_you" && !hinted) {
      hinted = true;
      console.log(`[needs you] answer with: rexbot send ${bot} --thread ${j.source.thread} "YOUR ANSWER"`);
    } else if (j.state !== "needs_you") hinted = false;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const home = homeDir();
  const parse = <const O extends ParseArgsOptionsConfig>(options: O) => parseArgs({ args: rest, options, allowPositionals: true, strict: true });

  switch (cmd) {
    case "init": {
      mkdirSync(join(home, "bots"), { recursive: true });
      const cfg = join(home, "config.json");
      if (!existsSync(cfg)) writeFileSync(cfg, `${JSON.stringify({ http: { host: "127.0.0.1", port: 7717 }, connectors: {} }, null, 2)}\n`);
      const tok = join(home, "admin.token");
      if (!existsSync(tok)) writeFileSync(tok, randomBytes(24).toString("hex"), { mode: 0o600 });
      console.log(`rexbot home: ${home}`);
      console.log(`For claude bots, run \`claude\` once in ${home} and trust the folder; job worktrees inherit it.`);
      return 0;
    }
    case "serve": {
      const d = await serve(home);
      const { promise, resolve: stop } = Promise.withResolvers<void>();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await promise;
      await d.stop();
      return 0;
    }
    case "bot": {
      const [sub, ...botArgs] = rest;
      if (sub === "ls") {
        for (const b of loadBots(home)) {
          const agent = b.agent.command ? b.agent.command.join(" ") : b.agent.preset;
          const until = pausedUntil(b.dir);
          const state = until === undefined ? "" : until === Infinity ? "  disabled" : `  paused until ${new Date(until).toLocaleString()}`;
          console.log(`${b.name}  agent=${agent}${b.repo ? `  repo=${b.repo}` : ""}  automations=${b.automations.length}${state}`);
        }
        return 0;
      }
      if (sub !== "new") throw new UsageError("bot new | bot ls");
      const dash = botArgs.indexOf("--");
      const command = dash >= 0 ? botArgs.slice(dash + 1) : undefined;
      const { values, positionals } = parseArgs({
        args: dash >= 0 ? botArgs.slice(0, dash) : botArgs,
        options: { preset: { type: "string" }, repo: { type: "string" }, purpose: { type: "string" } },
        allowPositionals: true,
      });
      const name = positionals[0];
      if (!name || !BOT_NAME.test(name)) throw new UsageError("bot name must be lowercase alphanumeric, - or _ (max 32)");
      const dir = join(home, "bots", name);
      if (existsSync(join(dir, "bot.json"))) throw new Error(`bot ${name} already exists`);
      if (command && !command.length) throw new UsageError("command after -- is empty");
      const preset = values.preset ?? "claude";
      if (!command && preset !== "claude" && preset !== "codex") throw new UsageError("--preset must be claude or codex");
      mkdirSync(dir, { recursive: true });
      const bot = { agent: command ? { command } : { preset }, ...(values.repo ? { repo: resolve(expandHome(values.repo)) } : {}), allow: [], maxConcurrent: 2, automations: [] };
      writeFileSync(join(dir, "bot.json"), `${JSON.stringify(bot, null, 2)}\n`);
      writeFileSync(join(dir, "SOUL.md"), `${values.purpose ?? `You are ${name}, a helpful engineering bot.`}\n`);
      writeFileSync(join(dir, "MEMORY.md"), "");
      console.log(`created ${dir}`);
      return 0;
    }
    case "send": {
      const { values, positionals } = parse({ wait: { type: "boolean" }, thread: { type: "string" } });
      const [bot, ...words] = positionals;
      if (!bot) throw new UsageError("send BOT TEXT");
      return sendAndWait(admin(home), bot, text(words, "TEXT"), values.wait === true, values.thread);
    }
    case "jobs": {
      const { values } = parse({ all: { type: "boolean" } });
      const jobs = (await admin(home)("GET", values.all ? "/api/jobs?all=1" : "/api/jobs")) as unknown as Job[];
      for (const j of jobs) console.log(`${j.id}  ${j.bot.padEnd(12)} ${j.state.padEnd(9)} ${label(j)}`);
      return 0;
    }
    case "job":
    case "open":
    case "cancel": {
      const { values, positionals } = parse({ client: { type: "string" } });
      const id = positionals[0];
      if (!id) throw new UsageError(`${cmd} ID`);
      const api = admin(home);
      if (cmd === "cancel") {
        printJob((await api("POST", `/api/jobs/${id}/cancel`)) as unknown as Job);
        return 0;
      }
      const j = (await api("GET", `/api/jobs/${id}`)) as unknown as Job;
      if (cmd === "job") printJob(j);
      else if (!j.rex) throw new Error(`job ${id} has no open Rex window`);
      else await new RexCli().select(j.rex.session, j.rex.window, values.client);
      return 0;
    }
    case "reply": {
      await jobClient(home)("POST", "/reply", { text: text(rest, "TEXT") });
      return 0;
    }
    case "done": {
      const { values, positionals } = parse({ failed: { type: "boolean" } });
      await jobClient(home)("POST", "/done", { text: text(positionals, "SUMMARY", true), failed: values.failed === true });
      return 0;
    }
    case "ask": {
      const { values, positionals } = parse({ option: { type: "string", multiple: true } });
      const call = jobClient(home);
      const { data } = await call("POST", "/ask", { text: text(positionals, "QUESTION"), options: values.option });
      for (;;) {
        const r = await call("GET", `/asks/${data.ask}?wait=25`);
        if (r.status === 200) {
          const answer = typeof r.data.answer === "string" ? r.data.answer : "";
          console.log(answer);
          return answer ? 0 : 1;
        }
      }
    }
    case "post": {
      const { values, positionals } = parse({ connector: { type: "string" }, address: { type: "string" } });
      if (!values.connector || !values.address) throw new UsageError("post --connector C --address JSON TEXT");
      await jobClient(home)("POST", "/post", { connector: values.connector, address: JSON.parse(values.address), text: text(positionals, "TEXT") });
      return 0;
    }
    case "skill": {
      const { values, positionals } = parse({ force: { type: "boolean" } });
      const code = skill(positionals[0], values.force === true);
      if (code < 0) throw new UsageError("skill setup | status | remove | show");
      return code;
    }
    case "pause":
    case "disable":
    case "enable": {
      const [name, ...nums] = rest;
      const dir = join(home, "bots", name ?? "");
      if (!name || !BOT_NAME.test(name) || !existsSync(join(dir, "bot.json"))) throw new UsageError(`no bot named "${name ?? ""}"`);
      if (cmd === "enable") {
        rmSync(pauseFile(dir), { force: true });
        console.log(`${name} enabled`);
        return 0;
      }
      if (cmd === "disable") {
        writeFileSync(pauseFile(dir), "");
        console.log(`${name} disabled until \`rexbot enable ${name}\``);
        return 0;
      }
      const units = [7 * 24 * 60, 24 * 60, 60, 1]; // minutes per week, day, hour, minute
      if (!nums.length || nums.length > 4 || nums.some((n) => !/^\d+$/.test(n))) throw new UsageError("pause BOT WEEKS [DAYS [HOURS [MINUTES]]] (whole numbers)");
      const minutes = nums.reduce((sum, n, i) => sum + Number(n) * units[i], 0);
      if (!minutes) throw new UsageError("pause length must be more than 0");
      const until = new Date(Date.now() + minutes * 60_000);
      if (Number.isNaN(until.getTime())) throw new UsageError("pause length is too long; use `rexbot disable` instead");
      writeFileSync(pauseFile(dir), `${until.toISOString()}\n`);
      console.log(`${name} paused until ${until.toLocaleString()}`);
      return 0;
    }
    case "version":
    case "--version":
    case "-v": {
      const root = join(import.meta.dirname, "..");
      const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
      let commit = "";
      // only rexbot's own checkout: under node_modules git would find the enclosing repo
      if (existsSync(join(root, ".git"))) {
        try {
          commit = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        } catch {}
      }
      console.log(`rexbot ${version}${commit ? ` (${commit})` : ""}`);
      return 0;
    }
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(USAGE);
      return 0;
  }
  throw new UsageError(`unknown command "${cmd}"`);
}

export async function run(argv: string[]): Promise<void> {
  try {
    process.exitCode = await main(argv);
  } catch (e) {
    if (e instanceof UsageError) console.error(`rexbot: ${e.message}\n\n${USAGE}`);
    else console.error(`rexbot: ${(e as Error).message}`);
    process.exitCode = e instanceof UsageError ? 2 : 1;
  }
}
