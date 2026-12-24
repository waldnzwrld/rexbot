import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { type Job, JobStore } from "../src/jobs.ts";
import { adminToken, REXBOT_BIN, serve } from "../src/server.ts";
import { FakeRex } from "./fake-rex.ts";
import { tempHome } from "./helpers.ts";

const run = promisify(execFile);

/** A daemon on a random port with a webhook connector whose callbacks land in `received`. */
async function daemon() {
  const received: { thread: string; text: string }[] = [];
  const nextPost: (() => void)[] = [];
  const cb = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push(JSON.parse(body));
      nextPost.shift()?.();
      res.end("{}");
    });
  });
  cb.listen(0, "127.0.0.1");
  await once(cb, "listening");
  const callbackUrl = `http://127.0.0.1:${(cb.address() as AddressInfo).port}/`;
  const home = tempHome({ alice: {} }, { config: { http: { port: 0 }, connectors: { hook: { type: "webhook", token: "hooktok" } } } });
  const rex = new FakeRex();
  const d = await serve(home, { rex, port: 0, log: () => {} });
  rex.handler = (e) => d.hub.onRexEvent(e);
  const api = (path: string, init: RequestInit = {}, token = "admin-secret") =>
    fetch(d.url + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
  /** Resolves once the callback server receives its next post. */
  const posted = () => new Promise<void>((r) => nextPost.push(r));
  const cli = (args: string[], env: Record<string, string> = {}) =>
    run(REXBOT_BIN, args, { env: { ...process.env, REXBOT_HOME: home, REXBOT_URL: d.url, ...env } }).then(
      (r) => ({ code: 0, out: r.stdout, err: r.stderr }),
      (e) => ({ code: e.code as number, out: e.stdout as string, err: e.stderr as string }),
    );
  return {
    home,
    rex,
    d,
    api,
    cli,
    received,
    posted,
    callbackUrl,
    async close() {
      await d.stop();
      cb.close();
    },
  };
}

test("webhook → job → agent callbacks through the rexbot CLI, with job-token auth", async (t) => {
  const s = await daemon();
  t.after(() => s.close());

  const ack = s.posted();
  const res = await fetch(`${s.d.url}/hooks/hook`, {
    method: "POST",
    headers: { authorization: "Bearer hooktok" },
    body: JSON.stringify({ text: "@alice ship it", thread: "T1", callbackUrl: s.callbackUrl }),
  });
  assert.equal(res.status, 202);
  const { job: id } = (await res.json()) as { job: string };
  await ack;
  assert.match(s.received[0].text, /^On it\./);
  assert.equal(s.received[0].thread, "T1");
  const env = { REXBOT_JOB: id };

  // Job token is required and scoped to its job.
  assert.equal((await s.api(`/api/jobs/${id}/reply`, { method: "POST", body: '{"text":"x"}' }, "wrong")).status, 401);
  const token = readFileSync(join(s.home, "jobs", id, "token"), "utf8");
  assert.equal(statSync(join(s.home, "jobs", id, "token")).mode & 0o777, 0o600);
  assert.equal((await s.api("/api/jobs", {}, token)).status, 401, "a job token is not an admin token");

  assert.deepEqual(await s.cli(["reply", "halfway", "there"], env), { code: 0, out: "", err: "" });
  const denied = await s.cli(["post", "--connector", "hook", "--address", JSON.stringify({ url: s.callbackUrl }), "elsewhere"], env);
  assert.match(denied.err, /may not post to "hook" \(add it to postTo\)/);
  assert.equal(s.received[1].text, "halfway there");

  // ask blocks until a thread reply arrives through the webhook.
  const question = s.posted();
  const asking = s.cli(["ask", "Deploy to prod?", "--option", "yes", "--option", "no"], env);
  await question;
  assert.equal(s.received[2].text, "Question: Deploy to prod?\nOptions: yes / no\nReply here to answer.");
  await fetch(`${s.d.url}/hooks/hook`, { method: "POST", headers: { authorization: "Bearer hooktok" }, body: JSON.stringify({ text: "yes", thread: "T1" }) });
  assert.deepEqual(await asking, { code: 0, out: "yes\n", err: "" });

  assert.equal((await s.cli(["done", "Shipped", "v2"], env)).code, 0);
  const job = (await (await s.api(`/api/jobs/${id}`)).json()) as Job;
  assert.equal(job.state, "done");
  assert.equal(s.received.at(-1)!.text, "Shipped v2");
  assert.deepEqual(
    job.events.map((e) => e.kind),
    ["created", "started", "reply", "ask", "answer", "finished"],
  );

  const late = await s.cli(["reply", "too late"], env);
  assert.equal(late.code, 1);
  assert.match(late.err, /job is done/);
  const posting = await s.cli(["post", "--connector", "hook", "--address", "{}", "hi"], env);
  assert.match(posting.err, /job is done/);

  const outside = await s.cli(["reply", "x"], { REXBOT_JOB: "" });
  assert.equal(outside.code, 2);
  assert.match(outside.err, /inside a rexbot job/);
});

test("operator CLI: send --wait, jobs, job, cancel, open; admin auth enforced", async (t) => {
  const s = await daemon();
  t.after(() => s.close());
  assert.equal((await s.api("/api/jobs", {}, "nope")).status, 401);
  assert.equal((await fetch(`${s.d.url}/hooks/hook`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(`${s.d.url}/hooks/missing`, { method: "POST" })).status, 404);

  const sent = await s.cli(["send", "alice", "write", "docs"]);
  assert.equal(sent.code, 0);
  const id = sent.out.match(/^job (\S+) running/)![1];
  assert.equal(s.rex.windows.length, 1);

  const listing = await s.cli(["jobs"]);
  assert.match(listing.out, new RegExp(`${id}\\s+alice\\s+running\\s+write docs`));
  assert.match((await s.cli(["job", id])).out, /created\s+write docs/);
  assert.equal((await s.cli(["open", id], { REXBOT_REX_BIN: "true" })).code, 0);

  const waiting = s.cli(["send", "alice", "second", "--wait"]);
  for (let i = 0; i < 100 && s.rex.windows.length < 2; i++) await new Promise((r) => setTimeout(r, 20)); // the CLI is a separate process
  const second = s.d.hub.store.forBlock(s.rex.windows[1].block)!;
  await s.d.hub.reply(second, "progress");
  await s.d.hub.done(second, "all done", false);
  const waited = await waiting;
  assert.equal(waited.code, 0);
  assert.match(waited.out, /\[reply\] progress\n[\s\S]*\[finished\] done: all done/);

  assert.match((await s.cli(["cancel", id])).out, /canceled/);
  assert.deepEqual(s.rex.closed, ["w1"]);
  assert.equal((await s.cli(["jobs"])).out, "");
  assert.equal((await s.cli(["send", "nobody", "x"])).code, 1);
});

test("send --thread answers a question from an earlier send, and --wait shows the [needs you] hint", async (t) => {
  const s = await daemon();
  t.after(() => s.close());

  const waiting = s.cli(["send", "alice", "deploy", "--wait"]);
  for (let i = 0; i < 100 && s.rex.windows.length < 1; i++) await new Promise((r) => setTimeout(r, 20)); // the CLI is a separate process
  const job = s.d.hub.store.forBlock(s.rex.windows[0].block)!;
  const env = { REXBOT_JOB: job.id };

  // The agent asks; a CLI-sourced job has no reply channel, so the only answer path is `send --thread`.
  const asking = s.cli(["ask", "Deploy to prod?", "--option", "yes", "--option", "no"], env);
  for (let i = 0; i < 100 && job.state !== "needs_you"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(job.state, "needs_you", "hub.ask puts the job in needs_you, so the hint fires");
  // The `send --wait` CLI is a separate process polling on the real clock every 1s; its timer can't be faked from here, so hold needs_you past one poll (>1s) to deterministically catch the hint.
  await new Promise((r) => setTimeout(r, 1200));

  const answered = await s.cli(["send", "alice", "yes", "--thread", job.source.thread]);
  assert.equal(answered.code, 0);
  assert.deepEqual(await asking, { code: 0, out: "yes\n", err: "" }, "the ask resolves to the --thread answer");
  assert.equal(job.state, "running", "the --thread answer resumed the job");

  // An unknown thread is rejected, not silently turned into a brand-new job.
  const bogus = await s.cli(["send", "alice", "late", "--thread", "cli:nope:0"]);
  assert.equal(bogus.code, 1);
  assert.match(bogus.err, /no job in thread/);
  assert.equal(s.rex.windows.length, 1, "the rejected --thread spawned no job");

  assert.equal((await s.cli(["done", "shipped"], env)).code, 0);
  const waited = await waiting;
  assert.equal(waited.code, 0);
  assert.match(waited.out, /\[needs you\] answer with: rexbot send alice --thread /);
  assert.match(waited.out, /\[finished\] done: shipped/);
});

test("a paused bot still steers a live job through POST /api/messages, and refuses anything else", async (t) => {
  const s = await daemon();
  t.after(() => s.close());

  // The exemption matches `cli` threads only (src/http.ts), which is the thread a job started without one gets.
  const started = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ bot: "alice", text: "work" }) });
  assert.equal(started.status, 200);
  const job = s.d.hub.store.jobs.get(((await started.json()) as Job).id)!;
  assert.equal(job.state, "running");
  writeFileSync(join(s.home, "bots", "alice", "paused"), "");

  // The route is the only way to type into a job from outside, so a paused bot must not refuse its own live job.
  const steered = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ bot: "alice", text: "steer now", thread: job.source.thread }) });
  assert.equal(steered.status, 200, await steered.text());
  assert.equal(s.rex.sent.at(-1)?.text, "steer now", "the text reached the running agent's window");

  const refused = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ bot: "alice", text: "new work" }) });
  assert.equal(refused.status, 409, "no live job on that thread: the pause still refuses it");
});

test("a job the daemon died while starting is failed on the next start", async () => {
  const home = tempHome({ alice: {} }, { config: { http: { port: 0 } } });
  const store = new JobStore(home);
  const job = store.create({ bot: "alice", prompt: "x", source: { connector: "cli", thread: "t", replyTo: null, user: { id: "u" } } });
  job.state = "running";
  store.save(job);
  const d = await serve(home, { rex: new FakeRex(), port: 0, log: () => {} });
  assert.equal(d.hub.store.jobs.get(job.id)!.state, "failed");
  await d.stop();
});

test("an empty admin token is refused, so a request without auth cannot match it", () => {
  const home = tempHome();
  writeFileSync(join(home, "admin.token"), "\n");
  assert.throws(() => adminToken(home), /is empty/);
});

test("init and bot new create a working home", async () => {
  const home = join(mkdtempSync(join(tmpdir(), "rexbot-init-")), "h");
  const cli = (...args: string[]) => run(REXBOT_BIN, args, { env: { ...process.env, REXBOT_HOME: home } });
  await cli("init");
  assert.equal(statSync(join(home, "admin.token")).mode & 0o777, 0o600);
  assert.ok(existsSync(join(home, "config.json")));
  await cli("bot", "new", "fixer", "--purpose", "You fix flaky tests.");
  await cli("bot", "new", "scripted", "--", "my-agent", "--prompt-file", "{promptFile}");
  assert.equal(readFileSync(join(home, "bots", "fixer", "SOUL.md"), "utf8"), "You fix flaky tests.\n");
  assert.deepEqual(JSON.parse(readFileSync(join(home, "bots", "scripted", "bot.json"), "utf8")).agent, { command: ["my-agent", "--prompt-file", "{promptFile}"] });
  const { stdout } = await cli("bot", "ls");
  assert.match(stdout, /fixer {2}agent=claude/);
  assert.match(stdout, /scripted {2}agent=my-agent --prompt-file \{promptFile\}/);
  await assert.rejects(cli("bot", "new", "Bad Name"), /lowercase/);
  await assert.rejects(cli("bot", "new", "fixer"), /already exists/);
});
