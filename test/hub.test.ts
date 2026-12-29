import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentArgv } from "../src/agent.ts";
import { loadBots } from "../src/config.ts";
import { Hub } from "../src/hub.ts";
import { JobStore } from "../src/jobs.ts";
import { makeHub, msg, tempHome } from "./helpers.ts";

test("routes by mention, label, explicit bot and connector default; ignores the rest", async () => {
  const { hub } = makeHub({ alice: {}, bob: {} }, { chat: { type: "test", defaultBot: "bob" } });
  assert.equal(hub.resolveBot(msg("hey @alice fix it"))?.name, "alice");
  assert.equal(hub.resolveBot(msg("x", { labels: ["bot:alice"] }))?.name, "alice");
  assert.equal(hub.resolveBot(msg("x", { bot: "alice" }))?.name, "alice");
  assert.equal(hub.resolveBot(msg("mail alice@example.com"))?.name, "bob");
  const { hub: noDefault } = makeHub({ alice: {} });
  assert.equal(noDefault.resolveBot(msg("@alicea nothing")), undefined);
  assert.equal(await noDefault.handle(msg("no bot here")), undefined);
});

test("a paused or disabled bot starts no jobs, follow-ups or automations until enabled or the pause ends", async () => {
  const { hub, home, rex } = makeHub({ alice: { automations: [{ name: "d", schedule: "* * * * *", prompt: "p" }] } });
  const file = join(home, "bots", "alice", "paused");
  const first = (await hub.handle(msg("@alice one", { thread: "a" })))!;
  await rex.exit(first.rex!.block, 0);
  writeFileSync(file, "");
  assert.equal(await hub.handle(msg("@alice two", { thread: "b" })), undefined, "disabled: no new job");
  assert.equal(await hub.handle(msg("@alice again", { thread: "a" })), undefined, "disabled: no follow-up child");
  const now = new Date();
  hub.runDue(new Date(now.getTime() - 120_000), now);
  assert.equal(hub.store.list().length, 1, "disabled: no automation");
  writeFileSync(file, new Date(Date.now() + 3600_000).toISOString());
  assert.equal(await hub.handle(msg("@alice two", { thread: "b" })), undefined, "paused: no new job");
  writeFileSync(file, new Date(Date.now() - 1000).toISOString());
  assert.ok(await hub.handle(msg("@alice two", { thread: "b" })), "an ended pause lets jobs start");
});

test("a paused bot does not wake a finished job whose window is still open", async () => {
  const { hub, home, rex } = makeHub({ alice: {} });
  const first = (await hub.handle(msg("@alice one", { thread: "a" })))!;
  await rex.status(first.rex!.block, "done", "ok");
  assert.equal(first.state, "done");
  writeFileSync(join(home, "bots", "alice", "paused"), "");
  assert.equal(await hub.handle(msg("@alice again", { thread: "a" })), undefined, "paused: message not taken");
  assert.equal(rex.sent.length, 0, "paused: nothing typed into the idle agent");
  assert.equal(first.state, "done");
});

test("a queued job of a paused bot waits until the bot is enabled", async () => {
  const { hub, home, rex } = makeHub({ alice: { maxConcurrent: 1 } });
  const file = join(home, "bots", "alice", "paused");
  const running = (await hub.handle(msg("@alice one", { thread: "a" })))!;
  const queued = (await hub.handle(msg("@alice two", { thread: "b" })))!;
  assert.equal(queued.state, "queued");
  writeFileSync(file, "");
  await rex.exit(running.rex!.block, 0);
  await hub.pump();
  assert.equal(queued.state, "queued", "paused: a freed slot does not start the queued job");
  rmSync(file);
  await hub.pump();
  assert.equal(queued.state, "running", "enabled: the queued job starts");
});

test("refuses unlisted users once with the identity to add, and admits allowed ones", async () => {
  const { hub, chat, rex } = makeHub({ alice: { allow: ["chat:u2"] } });
  assert.equal(await hub.handle(msg("@alice go", { trusted: false })), undefined);
  assert.match(chat.texts()[0], /`chat:u1`/);
  assert.equal(rex.windows.length, 0);
  await hub.handle(msg("@alice go again", { trusted: false, thread: "t3" }));
  assert.equal(chat.texts().length, 1, "refused once per user, not per message");
  const job = await hub.handle(msg("@alice go", { trusted: false, user: { id: "u2" }, thread: "t2" }));
  assert.equal(job?.state, "running");
  const { hub: wild } = makeHub({ alice: {} }, { chat: { type: "test", allow: ["chat:*"] } });
  assert.ok(await wild.handle(msg("@alice go", { trusted: false })));
});

test("job lifecycle: window, prompt, env, ack, reply, finish without tail", async () => {
  const { hub, rex, chat, home } = makeHub();
  const job = (await hub.handle(msg("@alice add tests", { title: "Add tests" })))!;
  const w = rex.windows[0];
  assert.equal(w.session, "s-rexbot:alice");
  assert.equal(w.label, "Add tests");
  const promptFile = join(home, "jobs", job.id, "prompt.md");
  assert.deepEqual(w.argv, ["agent", promptFile]);
  assert.equal(w.env.REXBOT_JOB, job.id);
  assert.equal(w.env.REXBOT_URL, "http://127.0.0.1:1");
  assert.ok(!Object.values(w.env).includes(readFileSync(join(home, "jobs", job.id, "token"), "utf8")), "token stays out of Rex");
  const prompt = readFileSync(promptFile, "utf8");
  assert.match(prompt, /I am alice\./);
  assert.match(prompt, /`rexbot reply "TEXT"`/);
  assert.match(w.env.PATH, /^\/bin:/);
  assert.match(prompt, /@alice add tests/);
  assert.match(chat.texts()[0], new RegExp(`Job \`${job.id}\``));

  await hub.reply(job, "halfway");
  rex.screen.set(w.block, "noise");
  await rex.exit(w.block, 0);
  assert.equal(job.state, "done");
  assert.deepEqual(chat.texts().slice(1), ["halfway"], "no tail after the agent replied");
  assert.equal(new JobStore(home).jobs.get(job.id)?.state, "done", "state persisted");
});

test("exit without replies posts the terminal tail; non-zero exit fails", async () => {
  const { hub, rex, chat } = makeHub();
  const job = (await hub.handle(msg("@alice run")))!;
  rex.screen.set("b1", Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"));
  await rex.exit("b1", 3);
  assert.equal(job.state, "failed");
  const last = chat.texts().at(-1)!;
  assert.match(last, /^Failed \(exit 3\)\. Last output:/);
  assert.match(last, /line 49/);
  assert.doesNotMatch(last, /line 19\n/);
});

test("OSC 7501 status: blocked posts once per message, working resumes, done finishes", async () => {
  const { hub, rex, chat } = makeHub();
  const job = (await hub.handle(msg("@alice deploy")))!;
  await rex.status("b1", "blocked", "Allow rm -rf build?");
  await rex.status("b1", "blocked", "Allow rm -rf build?");
  assert.equal(job.state, "needs_you");
  assert.equal(chat.texts().filter((t) => t.startsWith("Needs you")).length, 1);
  await rex.status("b1", "working");
  assert.equal(job.state, "running");
  await rex.status("b1", "done", "Deployed v2");
  assert.equal(job.state, "done");
  assert.equal(chat.texts().at(-1), "Deployed v2");
  await rex.exit("b1", 1);
  assert.equal(job.state, "done", "a finished job stays finished");
});

test("follow-ups: answer an ask, type into a live program, start a child job when it exited", async () => {
  const { hub, rex, chat } = makeHub();
  const job = (await hub.handle(msg("@alice migrate")))!;

  const askId = await hub.ask(job, "Which database?", ["pg", "mysql"]);
  assert.equal(job.state, "needs_you");
  assert.match(chat.texts().at(-1)!, /Which database\?\nOptions: pg \/ mysql/);
  const waiting = hub.answer(job, askId, 5000);
  await hub.handle(msg("pg"));
  assert.equal(await waiting, "pg");
  assert.equal(job.state, "running");
  assert.equal(job.ask, undefined);
  assert.equal(rex.sent.length, 0, "an answer is not typed into the terminal");

  await rex.status("b1", "blocked", "Continue?");
  await hub.handle(msg("yes, continue"));
  assert.deepEqual(rex.sent, [{ block: "b1", text: "yes, continue" }]);
  assert.equal(job.state, "running");

  await rex.exit("b1", 0);
  const child = (await hub.handle(msg("now also update the docs", { user: { id: "u9" } })))!;
  assert.notEqual(child.id, job.id);
  assert.equal(child.parent, job.id);
  assert.equal(child.workdir, job.workdir);
  assert.equal(child.source.user.id, "u9");
  const prompt = readFileSync(join(hub.store.jobDir(child.id), "prompt.md"), "utf8");
  assert.match(prompt, /Earlier in this thread[\s\S]*@alice migrate/);
  assert.match(prompt, /Person: pg\n[\s\S]*Person: yes, continue\n/, "answers and typed input carry over");
});

test("simultaneous follow-ups to an exited job start one child, not two", async () => {
  const { hub, rex } = makeHub();
  const job = (await hub.handle(msg("@alice migrate")))!;
  await rex.exit("b1", 0);
  const [a, b] = await Promise.all([hub.handle(msg("first")), hub.handle(msg("second"))]);
  assert.equal(a!.id, b!.id);
  assert.equal(hub.store.list().length, 2);
  assert.equal(a!.parent, job.id);
  assert.deepEqual(rex.sent, [{ block: "b2", text: "second" }]);
});

test("ask times out to undefined and resolves empty when the job ends", async () => {
  const { hub } = makeHub();
  const job = (await hub.handle(msg("@alice x")))!;
  const id = await hub.ask(job, "Q?");
  assert.equal(await hub.answer(job, id, 10), undefined);
  const waiting = hub.answer(job, id, 5000);
  await hub.done(job, undefined, true);
  assert.equal(await waiting, "");
  await assert.rejects(hub.answer(job, "nope", 10), /no such question/);
});

test("follow-ups from unauthorized users in a thread are not delivered", async () => {
  const { hub, rex } = makeHub({ alice: { allow: ["chat:u1"] } });
  await hub.handle(msg("@alice go", { trusted: false }));
  await hub.handle(msg("rm everything", { trusted: false, user: { id: "intruder" } }));
  assert.equal(rex.sent.length, 0);
  assert.equal(hub.store.list().length, 1);
});

test("followUpOnly messages never start a job", async () => {
  const { hub } = makeHub();
  assert.equal(await hub.handle(msg("@alice hello", { followUpOnly: true })), undefined);
  assert.equal(hub.store.list().length, 0);
});

test("followUpOnly never revives a finished job", async () => {
  const { hub, rex } = makeHub();
  await hub.handle(msg("@alice migrate"));
  await rex.exit("b1", 0);
  assert.equal(await hub.handle(msg("thanks, merged", { followUpOnly: true })), undefined);
  assert.equal(hub.store.list().length, 1);
  assert.equal(rex.windows.length, 1);
});

test("followUpOnly waiting on a start that fails does not start a child job", async () => {
  const { hub, rex } = makeHub();
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  rex.newWindow = async () => {
    await gate;
    throw new Error("rex is down");
  };
  const first = hub.handle(msg("@alice go"));
  await new Promise((r) => setImmediate(r));
  const waiting = hub.handle(msg("LGTM", { followUpOnly: true }));
  resolve();
  const job = (await first)!;
  await waiting;
  assert.equal(job.state, "failed");
  assert.equal(hub.store.list().length, 1);
});

test("maxConcurrent queues jobs; queued jobs collect follow-ups and start when a slot frees", async () => {
  const { hub, rex } = makeHub({ alice: { maxConcurrent: 1 } });
  const a = (await hub.handle(msg("@alice one", { thread: "a" })))!;
  const b = (await hub.handle(msg("@alice two", { thread: "b" })))!;
  assert.equal(b.state, "queued");
  await hub.handle(msg("more detail", { thread: "b" }));
  assert.equal(rex.windows.length, 1);
  await hub.done(a, "ok", false);
  assert.equal(b.state, "running");
  assert.equal(rex.windows.length, 2);
  assert.match(readFileSync(join(hub.store.jobDir(b.id), "prompt.md"), "utf8"), /@alice two\n\nmore detail/);
});

test("cancel closes the window; a person closing the window cancels", async () => {
  const { hub, rex } = makeHub();
  const a = (await hub.handle(msg("@alice one", { thread: "a" })))!;
  await hub.cancel(a);
  assert.equal(a.state, "canceled");
  assert.deepEqual(rex.closed, ["w1"]);
  const b = (await hub.handle(msg("@alice two", { thread: "b" })))!;
  await rex.emit("b2", "closed", {});
  assert.equal(b.state, "canceled");
});

test("canceling a job while its window is being created closes the window", async () => {
  const { hub, rex, chat } = makeHub();
  const newWindow = rex.newWindow.bind(rex);
  rex.newWindow = async (o) => {
    await hub.cancel(hub.store.list()[0]);
    return newWindow(o);
  };
  const job = (await hub.handle(msg("@alice go")))!;
  assert.equal(job.state, "canceled");
  assert.deepEqual(rex.closed, ["w1"]);
  assert.equal(job.rex, undefined);
  assert.deepEqual(chat.texts(), ["Canceled."], "no \"On it\" for a canceled job");
});

test("start failure fails the job and reports it", async () => {
  const { hub, rex, chat } = makeHub();
  rex.newWindow = async () => {
    throw new Error("rex is down");
  };
  const job = (await hub.handle(msg("@alice go")))!;
  assert.equal(job.state, "failed");
  assert.match(chat.texts().at(-1)!, /Could not start: rex is down/);
});

test("repo bots run each job in its own git worktree", async () => {
  const repo = mkdtempSync(join(tmpdir(), "rexbot-repo-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "hi");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  const { hub, rex } = makeHub({ alice: { repo, cleanupDays: 2 } });
  const job = (await hub.handle(msg("@alice go")))!;
  assert.equal(job.branch, `rexbot/alice/${job.id}`);
  assert.ok(existsSync(join(job.workdir!, "README.md")));
  assert.equal(rex.windows[0].cwd, job.workdir);

  const later = Date.now() + 3 * 24 * 3600_000;
  await hub.finish(job, "done", "ok");
  await hub.cleanWorktrees(Date.now() + 24 * 3600_000);
  assert.deepEqual(rex.closed, [], "nothing closes before cleanupDays");
  const closeWindow = rex.closeWindow;
  rex.closeWindow = async () => {
    throw new Error("rex: connection refused");
  };
  await hub.cleanWorktrees(later);
  assert.ok(job.rex, "a failed close is retried on the next sweep");
  assert.ok(existsSync(job.workdir!), "a worktree whose agent is still alive stays");

  const process = rex.process;
  rex.process = async () => {
    // A follow-up claims the worktree while the hub is still checking agents.
    hub.store.jobs.set("claim", { ...job, id: "claim", state: "running", rex: undefined });
    return { alive: false, exitCode: 0 };
  };
  await hub.cleanWorktrees(later);
  assert.ok(existsSync(job.workdir!), "a worktree claimed during the checks stays");
  hub.store.jobs.delete("claim");
  rex.process = process;
  // The real `rex window close` error for a window a person already closed (Rex CLI, exit 3).
  const other = (await hub.handle(msg("@alice other", { thread: "gone" })))!;
  await rex.exit(other.rex!.block, 0);
  rex.closeWindow = async (session, window) => {
    if (window !== other.rex!.window) return closeWindow.call(rex, session, window);
    throw new Error(`rex window close: Error: window target "${window}" not found`);
  };
  await hub.cleanWorktrees(later);
  assert.equal(other.rex, undefined, "an already-closed window counts as closed");
  rex.closeWindow = closeWindow;

  await hub.cleanWorktrees(later);
  assert.deepEqual(rex.closed, ["w1"], "the idle agent's window is closed after cleanupDays");
  assert.ok(!existsSync(job.workdir!), "old finished worktree removed");
  // The prune only takes records the same sweep has already closed and stripped of a worktree.
  assert.ok(!hub.store.jobs.has(job.id) && !existsSync(join(hub.o.home, "jobs", job.id)), "the closed job's record and folder are gone");
  // A thread's job is also how a bare reply finds its bot, so this one has to name it again.
  const next = (await hub.handle(msg("@alice again")))!;
  // Nothing is left in that thread to continue, so this is a fresh job on a fresh branch, not a restored one.
  assert.notEqual(next.branch, job.branch);
  assert.notEqual(next.workdir, job.workdir);
  assert.ok(existsSync(join(next.workdir!, "README.md")));

  await rex.exit(next.rex!.block, 0);
  // A removal still in flight must finish before a follow-up decides whether to restore.
  git("worktree", "remove", "--force", next.workdir!);
  git("worktree", "add", next.workdir!, next.branch!);
  const gate = Promise.withResolvers<void>();
  let removed = false;
  hub.removing.set(next.workdir!, gate.promise.then(() => {
    git("worktree", "remove", "--force", next.workdir!);
    removed = true;
  }));
  let restoredAtStart = false;
  const newWindow = rex.newWindow.bind(rex);
  rex.newWindow = async (o) => {
    restoredAtStart = removed && existsSync(join(next.workdir!, "README.md"));
    return newWindow(o);
  };
  const pending = hub.handle(msg("once more"));
  await new Promise((r) => setImmediate(r));
  gate.resolve();
  await pending;
  assert.ok(restoredAtStart, "follow-up waits for the removal, then restores the worktree");
});

test("the cleanup sweep keeps a record while its window is open, and prunes it once closed", async () => {
  const { hub, rex } = makeHub({ alice: { cleanupDays: 1 } });
  const job = (await hub.handle(msg("@alice go")))!;
  await hub.finish(job, "done", "ok");
  const later = Date.now() + 2 * 24 * 3600_000;
  const close = rex.closeWindow;
  rex.closeWindow = async () => {
    throw new Error("rex: connection refused");
  };
  await hub.cleanWorktrees(later);
  assert.ok(hub.store.jobs.has(job.id) && existsSync(join(hub.o.home, "jobs", job.id)), "a job with an open window keeps its record");
  rex.closeWindow = close;
  await hub.cleanWorktrees(later);
  assert.ok(!hub.store.jobs.has(job.id) && !existsSync(join(hub.o.home, "jobs", job.id)), "once closed, the record is pruned");
});

test("a record inside the scheduler's catch-up window is never pruned", async () => {
  // The record is also how the scheduler knows an automation slot already ran, so a short cleanupDays cannot reach it.
  const { hub } = makeHub({ alice: { cleanupDays: 0.0001 } });
  const job = (await hub.handle(msg("@alice go")))!;
  await hub.finish(job, "done", "ok");
  await hub.cleanWorktrees(Date.now() + 10_000);
  assert.ok(hub.store.jobs.has(job.id), "expired, but still inside the catch-up window");
  await hub.cleanWorktrees(Date.now() + 6 * 3600_000);
  assert.ok(!hub.store.jobs.has(job.id), "past the catch-up window it goes");
});

test("a finished job a follow-up still inherits from is not pruned", async () => {
  const { hub } = makeHub({ alice: { cleanupDays: 0.0001 } });
  const job = (await hub.handle(msg("@alice go")))!;
  await hub.finish(job, "done", "ok");
  await hub.cleanWorktrees(Date.now() + 10_000);
  const child = (await hub.handle(msg("and more")))!;
  assert.equal(child.parent, job.id);
  await hub.cleanWorktrees(Date.now() + 6 * 3600_000);
  assert.ok(hub.store.jobs.has(job.id), "the parent stays while its child exists");
});

test("a record whose worktree removal failed stays, so the next sweep retries", async () => {
  const repo = mkdtempSync(join(tmpdir(), "rexbot-repo-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "hi");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  const { hub } = makeHub({ alice: { repo, cleanupDays: 1 } });
  const job = (await hub.handle(msg("@alice go")))!;
  // `git worktree remove` without --force refuses a dirty worktree, and the record is the only pointer to it.
  writeFileSync(join(job.workdir!, "wip.txt"), "x");
  await hub.finish(job, "done", "ok");
  const later = Date.now() + 2 * 24 * 3600_000;
  await hub.cleanWorktrees(later);
  assert.ok(existsSync(job.workdir!), "the dirty worktree is a person's to look at");
  assert.ok(hub.store.jobs.has(job.id), "so its record stays, and the sweep retries next time");
  git("worktree", "remove", "--force", job.workdir!);
  await hub.cleanWorktrees(later);
  assert.ok(!hub.store.jobs.has(job.id), "once the worktree is gone, so is the record");
});

test("reconcile settles a job whose exit event was missed", async () => {
  const { hub, rex } = makeHub();
  const job = (await hub.handle(msg("@alice go")))!;
  rex.procs.set("b1", { alive: false, exitCode: 2 });
  await hub.reconcile();
  assert.equal(job.state, "failed");
  rex.procs.delete("b1");
  const next = (await hub.handle(msg("@alice again", { thread: "t9" })))!;
  rex.procs.delete("b2");
  await hub.reconcile();
  assert.equal(next.state, "canceled", "a vanished window cancels");
});

test("reconcile cleans worktrees at most hourly", async () => {
  const { hub } = makeHub();
  let cleans = 0;
  hub.cleanWorktrees = async () => void cleans++;
  await hub.reconcile();
  await hub.reconcile();
  assert.equal(cleans, 1);
});

test("reconcile keeps watching a finished job's open window and stops once it closes", async () => {
  const { hub, rex } = makeHub();
  const job = (await hub.handle(msg("@alice go")))!;
  await hub.reconcile();
  assert.equal(rex.listeners.size, 1);
  // The agent reported done but its program is still alive at its prompt.
  await rex.status(job.rex!.block, "done", "ok");
  // A restarted daemon has no streams yet.
  rex.listeners.clear();
  hub.streams.clear();
  await hub.reconcile();
  assert.equal(rex.listeners.size, 1, "a person may still work in the finished job's window");
  await rex.emit(job.rex!.block, "closed", {});
  assert.equal(job.rex, undefined);
  await hub.reconcile();
  assert.equal(rex.listeners.size, 0);
});

test("reconcile stops watching a finished job whose window vanished while the daemon was down", async () => {
  const { hub, rex } = makeHub();
  const job = (await hub.handle(msg("@alice go")))!;
  await rex.status(job.rex!.block, "done", "ok");
  rex.procs.delete(job.rex!.block);
  await hub.reconcile();
  assert.equal(job.rex, undefined);
  assert.equal(job.state, "done");
  assert.equal(rex.listeners.size, 0);
});

test("a program that exits has its window closed, never left as a dead --keep-open shell", async () => {
  const { hub, rex } = makeHub();
  const ok = (await hub.handle(msg("@alice one", { thread: "a" })))!;
  await rex.exit(ok.rex!.block, 0);
  assert.equal(ok.state, "done");
  assert.deepEqual(rex.closed, ["w1"]);
  assert.equal(ok.rex, undefined);
  const bad = (await hub.handle(msg("@alice two", { thread: "b" })))!;
  await rex.exit(bad.rex!.block, 2);
  assert.equal(bad.state, "failed");
  assert.deepEqual(rex.closed, ["w1", "w2"]);
});

test("a failed close of an exited program's window is retried by reconcile, which also closes one whose exit event was missed", async () => {
  const { hub, rex } = makeHub();
  const close = rex.closeWindow;
  rex.closeWindow = async () => {
    throw new Error("rex: connection refused");
  };
  const job = (await hub.handle(msg("@alice go")))!;
  await rex.exit(job.rex!.block, 0);
  assert.ok(job.rex, "still recorded, so the next sweep retries");
  rex.closeWindow = close;
  await hub.reconcile();
  assert.equal(job.rex, undefined);
  assert.deepEqual(rex.closed, ["w1"]);

  const missed = (await hub.handle(msg("@alice again", { thread: "m" })))!;
  rex.procs.set(missed.rex!.block, { alive: false, exitCode: 0 });
  await hub.reconcile();
  assert.equal(missed.state, "done");
  assert.equal(missed.rex, undefined);
  assert.deepEqual(rex.closed, ["w1", "w2"]);
});

test("a person working in a finished job's window keeps it open past cleanupDays", async () => {
  const { hub, rex } = makeHub({ alice: { cleanupDays: 2 } });
  const job = (await hub.handle(msg("@alice go")))!;
  await hub.finish(job, "done", "ok");
  const finished = job.events.find((e) => e.kind === "finished")!;
  finished.at = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
  await rex.status(job.rex!.block, "working");
  await hub.cleanWorktrees();
  assert.deepEqual(rex.closed, [], "recent activity after the job finished keeps the window");
  await hub.cleanWorktrees(Date.now() + 3 * 24 * 3600_000);
  assert.deepEqual(rex.closed, ["w1"]);
});

test("a Rex error neither cancels a job nor starts a second agent on follow-up", async () => {
  const { hub, rex } = makeHub();
  const job = (await hub.handle(msg("@alice go")))!;
  const real = rex.process.bind(rex);
  rex.process = async () => {
    throw new Error("rex: connection refused");
  };
  await hub.reconcile();
  assert.equal(job.state, "running");
  await assert.rejects(hub.handle(msg("more")));
  assert.equal(hub.store.jobs.size, 1);
  rex.process = real;
});

test("the claude preset pre-allows the rexbot callbacks", () => {
  const vars = { prompt: "P", promptFile: "f", workdir: "w", jobId: "j", bot: "b" };
  assert.deepEqual(agentArgv({ preset: "claude", args: ["--model", "x"] }, vars), ["claude", "--allowedTools=Bash(rexbot:*)", "--model", "x", "--", "P"]);
  assert.deepEqual(agentArgv({ preset: "codex" }, vars), ["codex", "--", "P"]);
  assert.deepEqual(agentArgv({ command: ["a", "--in={promptFile}", "{jobId}"] }, vars), ["a", "--in=f", "j"]);
});

test("automations start jobs that report to their address; reconcile settles stale jobs", async () => {
  const { hub, rex, chat, home } = makeHub({
    alice: { automations: [{ name: "digest", schedule: "0 9 * * *", prompt: "Summarize", reportTo: { connector: "chat", address: { room: "daily" } } }] },
  });
  const bot = hub.bots.get("alice")!;
  const job = await hub.runAutomation(bot, bot.automations[0], new Date("2026-01-01T09:00:00Z"));
  assert.equal(job.state, "running");
  await rex.status(job.rex!.block, "blocked", "Allow?");
  assert.equal(job.state, "needs_you");
  assert.equal(chat.posts.length, 0, "no start notice or unanswerable prompt in the report channel");
  assert.match(readFileSync(join(hub.store.jobDir(job.id), "prompt.md"), "utf8"), /Summarize/);
  await hub.done(job, "Digest ready", false);
  assert.deepEqual(chat.posts, [{ address: { room: "daily" }, text: "Digest ready" }]);

  // A restarted daemon finds the job's program has exited meanwhile.
  rex.procs.set("b1", { alive: false, exitCode: 0 });
  const restarted = new Hub({ ...hub.o, bots: loadBots(home), store: new JobStore(home), log: () => {} });
  await restarted.reconcile();
  assert.equal(restarted.store.jobs.get(job.id)?.state, "done");
});

test("the scheduler runs a missed slot once, late, and only the latest one", async () => {
  const { hub } = makeHub({
    alice: {
      automations: [
        { name: "weekly", schedule: "30 15 * * *", prompt: "Report" },
        { name: "hourly", schedule: "0 * * * *", prompt: "Ping" },
      ],
    },
  });
  const now = new Date(2026, 11, 22, 18, 0, 30);
  const since = new Date(now.getTime() - 5 * 3600_000);
  hub.runDue(since, now);
  const slot = (name: string, h: number, m: number) => `schedule:alice:${name}:${new Date(2026, 11, 22, h, m).toISOString().slice(0, 16)}`;
  assert.deepEqual(hub.store.list().map((j) => j.source.thread).sort(), [slot("hourly", 18, 0), slot("weekly", 15, 30)].sort());
  // A restart re-scans the same window: slots that already have a job stay put.
  hub.runDue(since, now);
  assert.equal(hub.store.list().length, 2);
  // A slot older than the window is skipped: 15:30 is 5h01m before 20:31.
  const fresh = makeHub({ alice: { automations: [{ name: "weekly", schedule: "30 15 * * *", prompt: "Report" }] } }).hub;
  const late = new Date(2026, 11, 22, 20, 31);
  fresh.runDue(new Date(late.getTime() - 5 * 3600_000), late);
  assert.equal(fresh.store.list().length, 0);
});

test("the scheduler only catches up slots missed since the last saved tick", () => {
  const every = { alice: { automations: [{ name: "now", schedule: "* * * * *", prompt: "Ping" }] } };
  // Config edited and daemon restarted right after a tick: the new automation's current slot has nothing missed before it.
  const edited = makeHub(every);
  writeFileSync(join(edited.home, "last-tick"), String(Date.now()));
  edited.hub.startScheduler();
  edited.hub.stop();
  assert.equal(edited.hub.store.list().length, 0);
  // No saved tick (first start): the window is the 5h catch-up.
  const first = makeHub(every);
  first.hub.startScheduler();
  first.hub.stop();
  assert.equal(first.hub.store.list().length, 1);
  assert.ok(Number(readFileSync(join(first.home, "last-tick"), "utf8")) > 0);
});

test("a last-tick file the scheduler cannot write is logged, not thrown", () => {
  const { hub, home } = makeHub();
  writeFileSync(join(home, "last-tick"), "0", { mode: 0o444 });
  const logs: unknown[][] = [];
  hub.log = (...a) => void logs.push(a);
  try {
    hub.startScheduler();
  } finally {
    hub.stop();
  }
  assert.match(String(logs[0]?.[0]), /last tick/);
});

test("loadBots rejects agent commands the `env` prefix would misread", () => {
  for (const command of [[], ["-x", "a"], ["/opt/x=y/agent"]]) {
    assert.throws(() => loadBots(tempHome({ alice: { agent: { command } } })), /agent/);
  }
});

test("loadBots rejects bad lists, cleanupDays and maxConcurrent, and keeps a good agent.args", () => {
  assert.throws(() => loadBots(tempHome({ alice: { allow: "github:*" } })), /"allow" must be a list/);
  assert.throws(() => loadBots(tempHome({ alice: { postTo: "slack-ops" } })), /"postTo" must be a list/);
  assert.throws(() => loadBots(tempHome({ alice: { agent: { command: ["agent", "{prompt}"], args: "--model opus" } } })), /"agent\.args" must be a list/);
  assert.throws(() => loadBots(tempHome({ alice: { cleanupDays: 0 } })), /cleanupDays/);
  assert.throws(() => loadBots(tempHome({ alice: { maxConcurrent: 0 } })), /maxConcurrent/);
  assert.throws(() => loadBots(tempHome({ alice: { maxConcurrent: 1.5 } })), /maxConcurrent/);
  assert.equal(loadBots(tempHome())[0].cleanupDays, 7);
  assert.deepEqual(loadBots(tempHome({ alice: { agent: { command: ["agent", "{prompt}"], args: ["--model", "x"] } } }))[0].agent.args, ["--model", "x"]);
});
