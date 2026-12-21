import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, User } from "./types.ts";

export type JobState = "queued" | "running" | "needs_you" | "done" | "failed" | "canceled";
export const ACTIVE: ReadonlySet<JobState> = new Set(["running", "needs_you"]);
export const FINISHED: ReadonlySet<JobState> = new Set(["done", "failed", "canceled"]);

export interface JobEvent {
  at: string;
  kind: "created" | "started" | "reply" | "ask" | "answer" | "input" | "status" | "finished" | "error";
  text: string;
}

export interface Job {
  id: string;
  bot: string;
  state: JobState;
  createdAt: string;
  updatedAt: string;
  source: { connector: string; thread: string; replyTo: Address | null; user: User; title?: string; url?: string };
  prompt: string;
  parent?: string;
  workdir?: string;
  branch?: string;
  rex?: { session: string; window: string; block: string };
  ask?: { id: string; question: string; options?: string[]; answer?: string };
  exitCode?: number | null;
  /** The agent posted at least one reply, so the terminal tail need not be posted on finish. */
  replied?: boolean;
  events: JobEvent[];
}

export class JobStore {
  dir: string;
  jobs = new Map<string, Job>();

  constructor(home: string) {
    this.dir = join(home, "jobs");
    mkdirSync(this.dir, { recursive: true });
    for (const id of readdirSync(this.dir)) {
      const path = join(this.dir, id, "job.json");
      if (existsSync(path)) this.jobs.set(id, JSON.parse(readFileSync(path, "utf8")));
    }
  }

  create(fields: Pick<Job, "bot" | "source" | "prompt" | "parent" | "workdir" | "branch">): Job {
    const now = new Date().toISOString();
    // A repeated id would inherit an earlier job's folder and overwrite its token and record.
    let id: string;
    do id = `${now.slice(0, 10).replaceAll("-", "")}-${randomBytes(3).toString("hex")}`;
    while (existsSync(this.jobDir(id)));
    const job: Job = { id, state: "queued", createdAt: now, updatedAt: now, events: [], ...fields };
    mkdirSync(this.jobDir(id), { recursive: true });
    writeFileSync(join(this.jobDir(id), "token"), randomBytes(24).toString("hex"), { mode: 0o600 });
    this.jobs.set(id, job);
    this.event(job, "created", fields.prompt);
    return job;
  }

  jobDir(id: string): string {
    return join(this.dir, id);
  }

  token(id: string): string {
    return readFileSync(join(this.jobDir(id), "token"), "utf8");
  }

  /** Forget a job and delete its folder. Only for one the sweep has already stripped of everything live. */
  remove(id: string): void {
    this.jobs.delete(id);
    rmSync(this.jobDir(id), { recursive: true, force: true });
  }

  event(job: Job, kind: JobEvent["kind"], text: string): void {
    job.events.push({ at: new Date().toISOString(), kind, text });
    this.save(job);
  }

  save(job: Job): void {
    job.updatedAt = new Date().toISOString();
    const path = join(this.jobDir(job.id), "job.json");
    writeFileSync(`${path}.tmp`, JSON.stringify(job, null, 2));
    renameSync(`${path}.tmp`, path);
  }

  /** The newest job in a thread, which owns follow-ups. */
  forThread(connector: string, thread: string): Job | undefined {
    let best: Job | undefined;
    for (const j of this.jobs.values()) {
      if (j.source.connector === connector && j.source.thread === thread && (!best || j.createdAt >= best.createdAt)) best = j;
    }
    return best;
  }

  forBlock(block: string): Job | undefined {
    for (const j of this.jobs.values()) if (j.rex?.block === block) return j;
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}
