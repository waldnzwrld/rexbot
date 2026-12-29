import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { agentArgv, composePrompt } from "./agent.ts";
import { type Automation, type BotConfig, pausedUntil } from "./config.ts";
import { type Cron, cronMatches, parseCron } from "./cron.ts";
import { ACTIVE, FINISHED, type Job, type JobState, JobStore } from "./jobs.ts";
import type { Rex, RexBlockEvent, RexEventStream, RexProcess } from "./rex.ts";
import type { Address, Connector, ConnectorConfig, Inbound } from "./types.ts";
import { mentions, RecentIds } from "./connectors/util.ts";

const git = promisify(execFile);
const TAIL_LINES = 30;
const TAIL_CHARS = 3000;
const DAY_MS = 24 * 3600_000;
/** How far back the scheduler looks for slots missed while the daemon was down or the machine slept. */
const CATCH_UP_MS = 5 * 3600_000;

export interface HubOptions {
  home: string;
  bots: BotConfig[];
  rex: Rex;
  store: JobStore;
  connectors: Map<string, Connector>;
  connectorConfigs: Record<string, ConnectorConfig>;
  /** Absolute path of the `rexbot` command; its directory leads the agent's PATH. */
  rexbotBin: string;
  /** Base URL of this daemon's HTTP API, given to agents. */
  url: string;
  log?: (...args: unknown[]) => void;
}

export class Hub {
  o: HubOptions;
  store: JobStore;
  bots: Map<string, BotConfig>;
  streams = new Map<string, RexEventStream>();
  answerWaiters = new Map<string, () => void>();
  lastBlocked = new Map<string, string>();
  crons: { bot: BotConfig; automation: Automation; cron: Cron }[] = [];
  timer?: NodeJS.Timeout;
  sweeper?: NodeJS.Timeout;
  lastClean = 0;
  /** Worktrees being removed by cleanWorktrees; start() waits so it never opens an agent in one. */
  removing = new Map<string, Promise<unknown>>();
  /** Jobs inside start(); resolves once each has a window or has failed. */
  starting = new Map<string, Promise<void>>();
  /** `bot/connector:user` already told they are not on the allow list, so spam is not answered in kind. */
  refused = new RecentIds();
  log: (...args: unknown[]) => void;

  constructor(o: HubOptions) {
    this.o = o;
    this.store = o.store;
    this.bots = new Map(o.bots.map((b) => [b.name, b]));
    this.log = o.log ?? ((...a) => console.error(new Date().toISOString(), ...a));
    for (const bot of o.bots) {
      for (const automation of bot.automations) this.crons.push({ bot, automation, cron: parseCron(automation.schedule) });
    }
  }

  // ---- inbound ---------------------------------------------------------------

  /** Route one inbound message: follow-up to its thread's job, or a new job for the bot it names. */
  async handle(msg: Inbound): Promise<Job | undefined> {
    const existing = this.store.forThread(msg.connector, msg.thread);
    if (existing) {
      const bot = this.bots.get(existing.bot);
      // A follow-up-only message never revives a finished job: no child job, no typing into a lingering agent.
      if (bot && this.authorized(bot, msg) && !(msg.followUpOnly && FINISHED.has(existing.state))) return this.followUp(existing, msg);
    }
    if (msg.followUpOnly) return;
    const bot = this.resolveBot(msg);
    if (!bot) {
      this.log(`no bot for message on ${msg.connector} (thread ${msg.thread})`);
      return;
    }
    if (pausedUntil(bot.dir) !== undefined) {
      this.log(`bot ${bot.name} is paused; ignored message on ${msg.connector} (thread ${msg.thread})`);
      return;
    }
    if (!this.authorized(bot, msg)) {
      this.log(`refused ${msg.connector}:${msg.user.id} for bot ${bot.name}`);
      const key = `${bot.name}/${msg.connector}:${msg.user.id}`;
      if (msg.replyTo && !this.refused.has(key)) {
        this.refused.add(key);
        await this.postTo(msg.connector, msg.replyTo, `I only take requests from people my owner allows. Ask them to add \`${msg.connector}:${msg.user.id}\` to ${bot.name}'s allow list.`);
      }
      return;
    }
    const job = this.store.create({
      bot: bot.name,
      prompt: msg.text,
      source: { connector: msg.connector, thread: msg.thread, replyTo: msg.replyTo, user: msg.user, title: msg.title, url: msg.url },
    });
    await this.pump();
    return job;
  }

  resolveBot(msg: Inbound): BotConfig | undefined {
    const cfg = this.o.connectorConfigs[msg.connector] ?? {};
    const pick = (name: unknown) => (typeof name === "string" ? this.bots.get(name) : undefined);
    const byConfig = pick(cfg.bot) ?? pick(msg.bot);
    if (byConfig) return byConfig;
    for (const bot of this.bots.values()) {
      if (mentions(msg.text, bot.name)) return bot;
    }
    for (const bot of this.bots.values()) {
      if (msg.labels?.some((l) => l.toLowerCase() === `bot:${bot.name}`)) return bot;
    }
    return pick(cfg.defaultBot);
  }

  authorized(bot: BotConfig, msg: Inbound): boolean {
    if (msg.trusted) return true;
    const cfg = this.o.connectorConfigs[msg.connector] ?? {};
    if (cfg.trusted === true) return true;
    const allow = [...bot.allow, ...(Array.isArray(cfg.allow) ? (cfg.allow as string[]) : [])];
    return allow.some((a) => a === "*" || a === `${msg.connector}:*` || a === `${msg.connector}:${msg.user.id}`);
  }

  async followUp(job: Job, msg: Inbound): Promise<Job | undefined> {
    if (job.ask && job.ask.answer === undefined) {
      job.ask.answer = msg.text;
      job.state = "running";
      this.store.event(job, "answer", msg.text);
      this.answerWaiters.get(job.ask.id)?.();
      return job;
    }
    if (job.state === "queued") {
      job.prompt += `\n\n${msg.text}`;
      this.store.event(job, "input", msg.text);
      return job;
    }
    const starting = this.starting.get(job.id);
    if (starting) {
      await starting;
      return this.followUp(job, msg);
    }
    const proc = job.rex ? await this.o.rex.process(job.rex.session, job.rex.block) : null;
    // Another follow-up may have started a child job during the await; send this one there instead.
    const newer = this.store.forThread(msg.connector, msg.thread);
    if (newer && newer !== job) return this.followUp(newer, msg);
    const bot = this.bots.get(job.bot);
    // A finished job's agent may still sit at its prompt; a paused bot must not wake it. Running jobs keep taking input.
    if (bot && pausedUntil(bot.dir) !== undefined && (FINISHED.has(job.state) || !(job.rex && proc?.alive))) {
      this.log(`bot ${bot.name} is paused; no follow-up for ${job.id}`);
      return undefined;
    }
    if (job.rex && proc?.alive) {
      await this.o.rex.send(job.rex.session, job.rex.block, msg.text);
      if (job.state !== "running") this.lastBlocked.delete(job.id);
      job.state = "running";
      this.store.event(job, "input", msg.text);
      return job;
    }
    if (msg.followUpOnly) return job; // the job ended while this message waited: never start a child for it
    const next = this.store.create({
      bot: job.bot,
      prompt: msg.text,
      parent: job.id,
      workdir: job.workdir,
      branch: job.branch,
      source: { ...job.source, user: msg.user },
    });
    await this.pump();
    return next;
  }

  // ---- running jobs ----------------------------------------------------------

  /** Start queued jobs while each bot is under its concurrency limit. */
  async pump(): Promise<void> {
    for (const job of this.store.list()) {
      if (job.state !== "queued") continue;
      const bot = this.bots.get(job.bot);
      if (!bot || pausedUntil(bot.dir) !== undefined) continue; // reconcile's sweep pumps again once the pause ends
      const active = this.store.list().filter((j) => j.bot === bot.name && ACTIVE.has(j.state)).length;
      if (active >= bot.maxConcurrent) continue;
      job.state = "running";
      this.store.save(job);
      const { promise, resolve } = Promise.withResolvers<void>();
      this.starting.set(job.id, promise);
      try {
        await this.start(bot, job);
      } catch (e) {
        this.store.event(job, "error", (e as Error).message);
        await this.finish(job, "failed", `Could not start: ${(e as Error).message}`);
      } finally {
        this.starting.delete(job.id);
        resolve();
      }
    }
  }

  async start(bot: BotConfig, job: Job): Promise<void> {
    if (!job.workdir) {
      if (bot.repo) {
        job.branch = `rexbot/${bot.name}/${job.id}`;
        job.workdir = join(this.o.home, "worktrees", bot.name, job.id);
        mkdirSync(join(this.o.home, "worktrees", bot.name), { recursive: true });
        await git("git", ["-C", bot.repo, "worktree", "add", "-b", job.branch, job.workdir, "HEAD"]);
      } else {
        job.workdir = bot.workdir ?? bot.dir;
      }
    } else if (bot.repo && job.branch && (await this.removing.get(job.workdir), !existsSync(job.workdir))) {
      // The parent's worktree was cleaned up; restore it from its branch.
      await git("git", ["-C", bot.repo, "worktree", "add", job.workdir, job.branch]);
    }
    const soulPath = join(bot.dir, "SOUL.md");
    const soul = existsSync(soulPath) ? readFileSync(soulPath, "utf8") : "";
    const prompt = composePrompt(bot, job, soul, job.parent ? this.history(job.parent) : undefined);
    const promptFile = join(this.store.jobDir(job.id), "prompt.md");
    writeFileSync(promptFile, prompt);

    const title = (job.source.title ?? job.prompt).split("\n")[0].slice(0, 40).trim() || job.id;
    const win = await this.o.rex.newWindow({
      sessionLabel: `rexbot:${bot.name}`,
      label: title,
      cwd: job.workdir,
      argv: agentArgv(bot.agent, { prompt, promptFile, workdir: job.workdir, jobId: job.id, bot: bot.name }),
      env: { REXBOT_URL: this.o.url, REXBOT_JOB: job.id, REXBOT_HOME: this.o.home, PATH: `${dirname(this.o.rexbotBin)}:${process.env.PATH ?? ""}` },
    });
    // Canceled while the window was being created.
    if (FINISHED.has(job.state)) return void (await this.o.rex.closeWindow(win.session, win.window).catch(() => {}));
    this.watch(win.session);
    job.rex = win;
    this.store.event(job, "started", `rex ${win.session} ${win.window}`);
    // A schedule's address is a channel, not a person waiting on an acknowledgement.
    if (!job.source.thread.startsWith("schedule:")) {
      await this.post(job, `On it. Job \`${job.id}\` is running in Rex session \`rexbot:${bot.name}\`. Reply here to add context.`);
    }
  }

  /** Text of a finished job and its replies, given to a follow-up job. */
  history(id: string): string {
    const lines: string[] = [];
    for (let j = this.store.jobs.get(id); j; j = j.parent ? this.store.jobs.get(j.parent) : undefined) {
      // Input before `started` is already part of j.prompt.
      const started = j.events.findIndex((e) => e.kind === "started");
      const replies = j.events.flatMap((e, i) => {
        if (e.kind === "reply" || e.kind === "finished") return [`  - ${e.text}`];
        if (e.kind === "answer" || (e.kind === "input" && started >= 0 && i > started)) return [`  - Person: ${e.text}`];
        return [];
      });
      lines.unshift(`- Request: ${j.prompt}`, ...replies);
    }
    return lines.join("\n");
  }

  watch(session: string): void {
    if (!this.streams.has(session)) this.streams.set(session, this.o.rex.events(session, (e) => void this.onRexEvent(e).catch((err) => this.log("rex event:", err))));
  }

  async onRexEvent(e: RexBlockEvent): Promise<void> {
    const job = this.store.forBlock(e.block);
    if (!job) return;
    if (e.name === "program_status_changed" && e.payload.id === "") {
      const record = (e.payload.record ?? {}) as { state?: string; msg?: string };
      const msg = record.msg ?? "";
      const status = `${record.state}${msg ? `: ${msg}` : ""}`;
      if (job.events.findLast((ev) => ev.kind === "status")?.text !== status) this.store.event(job, "status", status);
      if (record.state === "blocked" && !FINISHED.has(job.state)) {
        job.state = "needs_you";
        this.store.save(job);
        // A reply in a schedule's report channel cannot reach the job, so the prompt waits in Rex and `rexbot jobs`.
        if (this.lastBlocked.get(job.id) !== msg && !job.source.thread.startsWith("schedule:")) {
          this.lastBlocked.set(job.id, msg);
          await this.post(job, `Needs you: ${msg || "the agent is waiting for input."} Reply here to answer.`);
        }
      } else if (record.state === "working" && job.state === "needs_you" && !job.ask) {
        job.state = "running";
        this.lastBlocked.delete(job.id);
        this.store.save(job);
      } else if (record.state === "done" || record.state === "error") {
        await this.finish(job, record.state === "done" ? "done" : "failed", msg || undefined);
      }
    } else if (e.name === "child_exited") {
      const code = typeof e.payload.exit_code === "number" ? e.payload.exit_code : null;
      job.exitCode = code;
      await this.finish(job, code === 0 ? "done" : "failed");
      await this.closeWindow(job);
    } else if (e.name === "closed") {
      if (!FINISHED.has(job.state)) await this.finish(job, "canceled", "The job's Rex window was closed.");
      // Nothing is left to watch or clean up; reconcile stops the stream once no job holds a window in its session.
      job.rex = undefined;
      this.store.save(job);
    }
  }

  /** Move a job to a final state and report it, unless it is already there. */
  async finish(job: Job, state: JobState, summary?: string): Promise<void> {
    if (FINISHED.has(job.state)) {
      this.store.save(job);
      return;
    }
    job.state = state;
    if (job.ask && job.ask.answer === undefined) {
      job.ask.answer = "";
      this.answerWaiters.get(job.ask.id)?.();
    }
    this.lastBlocked.delete(job.id);
    let text = summary;
    if (!text && !job.replied && job.rex) {
      const tail = await this.tail(job);
      const head = state === "done" ? "Finished." : `Failed${job.exitCode != null ? ` (exit ${job.exitCode})` : ""}.`;
      text = tail ? `${head} Last output:\n\`\`\`\n${tail}\n\`\`\`` : head;
    }
    this.store.event(job, "finished", `${state}${text ? `: ${text}` : ""}`);
    if (text) await this.post(job, text);
    await this.pump();
  }

  async tail(job: Job): Promise<string> {
    const out = await this.o.rex.capture(job.rex!.session, job.rex!.block).catch(() => "");
    return out.trimEnd().split("\n").slice(-TAIL_LINES).join("\n").slice(-TAIL_CHARS);
  }

  async post(job: Job, text: string): Promise<void> {
    if (!job.source.replyTo) return;
    try {
      await this.postTo(job.source.connector, job.source.replyTo, text);
    } catch (e) {
      this.store.event(job, "error", `post failed: ${(e as Error).message}`);
      this.log(`post to ${job.source.connector} failed:`, e);
    }
  }

  async postTo(connector: string, address: Address, text: string): Promise<void> {
    const c = this.o.connectors.get(connector);
    if (!c) throw new Error(`no connector "${connector}"`);
    await c.post(address, text);
  }

  /**
   * Close the job's window and drop `rex`, which records the close across restarts. False when Rex could not close it
   * (the next sweep retries); a window that is already gone counts as closed.
   */
  async closeWindow(job: Job): Promise<boolean> {
    if (!job.rex) return true;
    const closed = await this.o.rex.closeWindow(job.rex.session, job.rex.window).then(
      () => true,
      (e: Error) => /not found/.test(e.message) || (this.log(`close ${job.id}:`, e.message), false),
    );
    if (closed) {
      job.rex = undefined;
      this.store.save(job);
    }
    return closed;
  }

  async cancel(job: Job): Promise<void> {
    if (FINISHED.has(job.state)) return;
    if (job.rex) await this.o.rex.closeWindow(job.rex.session, job.rex.window).catch(() => {});
    await this.finish(job, "canceled", "Canceled.");
  }

  // ---- agent callbacks -------------------------------------------------------

  async reply(job: Job, text: string): Promise<void> {
    job.replied = true;
    this.store.event(job, "reply", text);
    if (job.source.replyTo) await this.postTo(job.source.connector, job.source.replyTo, text);
  }

  async ask(job: Job, question: string, options?: string[]): Promise<string> {
    const id = randomBytes(4).toString("hex");
    job.ask = { id, question, options };
    job.state = "needs_you";
    this.store.event(job, "ask", question);
    const opts = options?.length ? `\nOptions: ${options.join(" / ")}` : "";
    await this.post(job, `Question: ${question}${opts}\nReply here to answer.`);
    return id;
  }

  /** Wait up to `ms` for the answer to ask `id`; undefined on timeout. */
  async answer(job: Job, id: string, ms: number): Promise<string | undefined> {
    if (job.ask?.id !== id) throw new Error("no such question");
    if (job.ask.answer === undefined) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.answerWaiters.set(id, resolve);
      const t = setTimeout(resolve, ms);
      await promise;
      clearTimeout(t);
      this.answerWaiters.delete(id);
    }
    const answer = job.ask?.id === id ? job.ask.answer : undefined;
    if (answer !== undefined) {
      job.ask = undefined;
      this.store.save(job);
    }
    return answer;
  }

  async done(job: Job, summary: string | undefined, failed: boolean): Promise<void> {
    if (summary) job.replied = true;
    await this.finish(job, failed ? "failed" : "done", summary);
  }

  // ---- lifecycle -------------------------------------------------------------

  async runAutomation(bot: BotConfig, a: Automation, at = new Date()): Promise<Job> {
    const job = this.store.create({
      bot: bot.name,
      prompt: a.prompt,
      source: {
        connector: a.reportTo?.connector ?? "schedule",
        thread: slotThread(bot, a, at),
        replyTo: a.reportTo?.address ?? null,
        user: { id: "schedule", name: `automation ${a.name}` },
        title: a.name,
      },
    });
    await this.pump();
    return job;
  }

  /** Resume watching jobs that were running when the daemon stopped, and settle the ones that ended. */
  async reconcile(): Promise<void> {
    for (const job of this.store.list()) {
      if (!job.rex) continue;
      let p: RexProcess | null;
      try {
        p = await this.o.rex.process(job.rex.session, job.rex.block);
      } catch (e) {
        // Rex unreachable is not "window gone": retry on the next sweep.
        this.log(`reconcile ${job.id}:`, e);
        continue;
      }
      if (!p) {
        if (ACTIVE.has(job.state)) await this.finish(job, "canceled", "The job's Rex window is gone.");
        job.rex = undefined;
        this.store.save(job);
      } else if (!p.alive) {
        if (ACTIVE.has(job.state)) {
          job.exitCode = p.exitCode;
          await this.finish(job, p.exitCode === 0 ? "done" : "failed");
        }
        // A missed exit event leaves the --keep-open window behind as a dead shell.
        await this.closeWindow(job);
      }
    }
    await this.pump();
    // Every window stays watched, a finished job's too: a person working in it is activity cleanWorktrees must see.
    // A closed session's stream would otherwise restart `rex events` forever, so closed windows drop their job's `rex`.
    const live = new Set(this.store.list().flatMap((j) => (j.rex ? [j.rex.session] : [])));
    for (const session of live) this.watch(session);
    for (const [session, stream] of this.streams) {
      if (live.has(session)) continue;
      stream.stop();
      this.streams.delete(session);
    }
    // Hourly: a worktree that can't be removed (dirty) would otherwise log a failure every sweep.
    if (Date.now() - this.lastClean >= 3_600_000) {
      this.lastClean = Date.now();
      await this.cleanWorktrees();
    }
  }

  /**
   * For jobs finished over their bot's `cleanupDays` ago: close the window (an interactive agent idles at its prompt
   * until then), remove the worktree once all its jobs qualify, then delete the record. The branch is kept in the repo.
   */
  async cleanWorktrees(now = Date.now()): Promise<void> {
    // From the latest `finished` or `status` event, not updatedAt: a person taking over the window moves it, and closing the window below re-saves the job.
    const expired = (j: Job) =>
      FINISHED.has(j.state) && now - Date.parse(j.events.findLast((e) => e.kind === "finished" || e.kind === "status")?.at ?? j.updatedAt) >= (this.bots.get(j.bot)?.cleanupDays ?? 7) * DAY_MS;
    // A follow-up to a closed job starts a child job.
    for (const j of this.store.list()) if (j.rex && expired(j)) await this.closeWindow(j);
    const byDir = new Map<string, Job[]>();
    for (const j of this.store.jobs.values()) {
      if (j.workdir && j.branch) byDir.set(j.workdir, [...(byDir.get(j.workdir) ?? []), j]);
    }
    for (const [dir, jobs] of byDir) {
      const repo = this.bots.get(jobs[0].bot)?.repo;
      if (!repo || !existsSync(dir)) continue;
      if (!jobs.every(expired)) continue;
      // A window that failed to close leaves its agent in a deleted cwd. Rex errors count as alive.
      const alive = await Promise.all(jobs.map(async (j) => j.rex && (await this.o.rex.process(j.rex.session, j.rex.block).then((p) => p?.alive, () => true))));
      if (alive.some(Boolean)) continue;
      // A follow-up may have claimed the worktree during the awaits above.
      if ([...this.store.jobs.values()].some((j) => j.workdir === dir && !FINISHED.has(j.state))) continue;
      // No --force: a worktree with uncommitted changes stays for a person to look at.
      const removal = git("git", ["-C", repo, "worktree", "remove", dir]).catch((e) => this.log(`worktree remove ${dir}:`, (e as Error).message));
      this.removing.set(dir, removal);
      await removal;
      this.removing.delete(dir);
    }
    // Past cleanupDays a finished job is only history. Two things still need a record: a worktree whose removal failed
    // (the next sweep retries, and a person can see why), and the scheduler's memory that a slot already ran.
    for (const j of this.store.list()) {
      if (!expired(j) || j.rex || (j.branch && j.workdir && existsSync(j.workdir))) continue;
      if (this.store.list().some((k) => k.parent === j.id)) continue; // a child still reads its history
      if (now - Date.parse(j.events.findLast((e) => e.kind === "finished")?.at ?? j.updatedAt) < CATCH_UP_MS) continue;
      try {
        this.store.remove(j.id);
      } catch (e) {
        this.log(`prune ${j.id}:`, (e as Error).message); // the record survives; the next sweep retries
      }
    }
  }

  /** Start each automation's latest slot in (since, now] that has no job yet, so one missed while the daemon was down or asleep runs late, once. */
  runDue(since: Date, now: Date): void {
    const ran = new Set(this.store.list().map((j) => j.source.thread));
    for (const { bot, automation, cron } of this.crons) {
      for (let t = now.getTime() - (now.getTime() % 60_000); t > since.getTime(); t -= 60_000) {
        const at = new Date(t);
        if (!cronMatches(cron, at)) continue;
        if (pausedUntil(bot.dir, t) !== undefined) break;
        if (!ran.has(slotThread(bot, automation, at))) void this.runAutomation(bot, automation, at).catch((e) => this.log(`automation ${automation.name}:`, e));
        break;
      }
    }
  }

  startScheduler(): void {
    // The last tick survives restarts, so only slots missed while the daemon was down count, not ones a config edit made new.
    const lastFile = join(this.o.home, "last-tick");
    let last = existsSync(lastFile) ? Number(readFileSync(lastFile, "utf8")) || 0 : 0;
    const tick = () => {
      const now = new Date();
      this.runDue(new Date(Math.max(last, now.getTime() - CATCH_UP_MS)), now);
      last = now.getTime();
      try {
        writeFileSync(lastFile, String(last));
      } catch (e) {
        this.log("scheduler: saving last tick:", e);
      }
      this.timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50);
    };
    tick();
    // Rex events missed while `rex events` restarts would leave jobs running forever.
    this.sweeper = setInterval(() => void this.reconcile().catch((e) => this.log("reconcile:", e)), 30_000);
  }

  stop(): void {
    clearTimeout(this.timer);
    clearInterval(this.sweeper);
    for (const s of this.streams.values()) s.stop();
    for (const w of this.answerWaiters.values()) w();
  }
}

/** The thread id of one scheduled run; also how the scheduler knows a slot already ran. */
function slotThread(bot: BotConfig, a: Automation, at: Date): string {
  return `schedule:${bot.name}:${a.name}:${at.toISOString().slice(0, 16)}`;
}
