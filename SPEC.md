# Rex-Bot spec

Rex-Bot (`rexbot`) is a local daemon that turns coding agents into bots you can reach
from Slack, GitHub, Linear, webhooks, schedules, or any tool you write a connector for.
It is the Rex counterpart of [Orca Bots](https://orca.dev/bots): every job runs as a
real terminal in a Rex session, so you can step in at any point from any Rex client
(Mac, iOS, a remote host).

## Goals

- **Bring your own agent.** A bot runs any CLI agent (Claude Code, Codex, or any
  command) from a command template. Nothing is tied to one vendor.
- **Bring your own tools.** Inbound and outbound integrations are connectors behind one
  small interface. Built-ins cover Slack, GitHub, Linear, webhooks and schedules; any
  other tool plugs in as an `exec` connector (a program in any language speaking JSON
  lines) or a `module` connector (a JS/TS module).
- **Step in anytime.** Each job is a Rex window running the agent, in its own git
  worktree when the bot has a repo. Replies in the originating thread are typed into that
  terminal while it runs.
- **Plain files.** Bots are folders: `bot.json`, `SOUL.md` (who it is), `MEMORY.md`
  (what it learned). State is JSON on disk. No database, no runtime dependencies.

## Non-goals (v1)

- A GUI. Rex is the UI; `rexbot` is a CLI plus daemon.
- Hosted relay. Webhook connectors need the daemon's port reachable (e.g. a tunnel);
  Slack uses Socket Mode and needs no open port.
- Running bots on remote Rex hosts (`rex -S`).

## Concepts

| Term | Meaning |
| --- | --- |
| Bot | A folder under `$REXBOT_HOME/bots/<name>/` with config, soul and memory. |
| Connector | A named instance of a connector type in `config.json`. Emits inbound messages, posts replies. |
| Message | Normalized inbound request: connector, user, text, thread key, reply address, optional bot/labels. |
| Job | One unit of work for one bot, started by a message or automation. Runs in one Rex window. |
| Thread | Connector-scoped conversation key. Later messages in a thread go to the thread's latest job, as long as that job's record lives (see `cleanupDays`). |
| Automation | A cron schedule in `bot.json` that starts a job and reports to a connector address. A slot missed in the last 5 hours (daemon down, machine asleep) runs once when the daemon next ticks; the daemon records its last tick in `last-tick` in the rexbot home, and a first start with no record looks back the full 5 hours. |

## Layout

```
$REXBOT_HOME (default ~/.rexbot)
  config.json              daemon + connector instances
  admin.token              bearer token for the local admin API (0600)
  bots/<name>/bot.json     agent, repo/workdir, allow list, automations
  bots/<name>/SOUL.md      purpose and personality, prepended to every job prompt
  bots/<name>/MEMORY.md    notes the agent keeps between jobs
  jobs/<id>/job.json       job state and event log
  jobs/<id>/prompt.md      the composed prompt given to the agent
  jobs/<id>/token          per-job bearer token for agent callbacks (0600)
  worktrees/<bot>/<id>/    git worktree per job (when the bot has a repo)
```

### config.json

```json
{
  "http": { "host": "127.0.0.1", "port": 7717 },
  "connectors": {
    "slack": { "type": "slack", "appToken": "env:SLACK_APP_TOKEN", "botToken": "env:SLACK_BOT_TOKEN", "bot": "scout" },
    "github": { "type": "github", "secret": "env:GITHUB_WEBHOOK_SECRET", "token": "env:GITHUB_TOKEN", "login": "scout-bot" },
    "linear": { "type": "linear", "secret": "env:LINEAR_WEBHOOK_SECRET", "apiKey": "env:LINEAR_API_KEY" },
    "hooks": { "type": "webhook", "token": "file:~/.secrets/rexbot-hook" },
    "gmail": { "type": "exec", "command": ["./connectors/gmail.py"], "config": {} },
    "custom": { "type": "module", "path": "./connectors/custom.ts" }
  }
}
```

String values `env:NAME` and `file:PATH` are resolved at load; secrets never live in
the file itself. Every connector instance accepts `bot` (route everything to one bot),
`defaultBot` (fallback when nothing else matches) and `allow` (identities allowed for
every bot).

### bot.json

```json
{
  "agent": { "preset": "claude", "args": ["--permission-mode", "acceptEdits"] },
  "repo": "~/src/acme-web",
  "allow": ["slack:U024BE7LH", "github:octocat"],
  "maxConcurrent": 2,
  "automations": [
    { "name": "digest", "schedule": "0 9 * * 1-5",
      "prompt": "Summarize what changed in acme/web overnight.",
      "reportTo": { "connector": "slack", "address": { "channel": "C0123" } } }
  ]
}
```

- `agent.preset`: `claude` or `codex` (argv `[preset, ...args, "--", "{prompt}"]`; `claude` also gets
  `--allowedTools=Bash(rexbot:*)` so callbacks never wait on a permission prompt; Claude's folder
  trust menu is inherited from a trusted parent, so `$REXBOT_HOME` is trusted once by hand), or
  `agent.command`: any non-empty argv whose program does not start with `-` or contain `=` (it
  runs behind `env K=V`). Placeholders: `{prompt}`, `{promptFile}`, `{workdir}`,
  `{jobId}`, `{bot}`.
- `repo`: each job gets `git worktree add -b rexbot/<bot>/<job>`. Worktrees whose jobs all
  finished over `cleanupDays` (default 7) days ago are removed (only if clean, checked hourly); the branch stays in the repo,
  and a follow-up typed before that job's record is pruned restores the worktree from it. Without `repo`, jobs run
  in `workdir` (default: the bot folder).
- `cleanupDays`: after this many days without activity (counted from the job finishing, or from the
  last status change a person's work in its window causes) a finished job's Rex window is closed (an
  interactive agent waits at its prompt for follow-ups until then), its worktree removed, and its
  `jobs/<id>` folder deleted — never inside the 5-hour catch-up window (see Automation), and only
  once the worktree is really gone (a dirty one is left for a person, which keeps its record). The
  thread forgets the job with it: a later reply there is routed like any other message — the bot must
  be named, unless the connector has a default — and starts a fresh job on a fresh branch, not a
  follow-up.
- `allow` and `postTo` must be lists of strings.
- Schedules are 5-field cron (`* , - /`), local time.

## Message flow

```mermaid
flowchart LR
  C[Connector] -->|message| R[Router]
  R -->|thread has job| F[Follow-up]
  R -->|new| A{Authorized?}
  A -->|no| D[Polite refusal]
  A -->|yes| Q[Queue per bot]
  Q --> S[Start job in Rex window]
  S --> E[Rex events]
  E -->|blocked| N[Post 'needs you']
  E -->|exit / done| P[Post result]
  G[Agent: rexbot reply/ask/done] --> P
```

1. **Routing.** In order: thread already owned by a job, connector `bot`, explicit
   `bot` on the message, an `@<bot>` mention in the text, a `bot:<name>` label,
   connector `defaultBot`. No match: ignored.
2. **Authorization.** Allowed when the connector is trusted (schedule, CLI, token-checked
   webhook, `trusted: true` on an exec/module instance), or `<connector>:<user id>`,
   `<connector>:*` or `*` is in the bot's or connector's `allow`. Refused requests get
   one reply naming the identity to add.
3. **Follow-ups** to a thread's job: answer a pending `rexbot ask`; else type the text into
   the job's terminal if its program is alive (job goes back to `running`); else start a
   new job that reuses the parent's worktree.
4. **Queueing.** At most `maxConcurrent` (default 2) running or needs-you jobs per bot.

## Running a job

- One Rex session per bot, labelled `rexbot:<bot>`, created on demand.
- One window per job, titled from the request, `--keep-open`, cwd = worktree.
- The prompt (`prompt.md`) contains SOUL.md, the memory file path, the source (who asked,
  where, link), callback instructions, and the request.
- The agent's environment carries `REXBOT_URL`, `REXBOT_JOB`, `REXBOT_HOME`, and a `PATH` led by
  rexbot's `bin/`, so agents call plain `rexbot`; the job token
  is read from `jobs/<id>/token`, never passed through Rex's saved environment.

### Job states

`queued → running ⇄ needs_you → done | failed | canceled`. A finished job whose program is
still alive (an interactive agent) returns to `running` on a follow-up.

| Signal | Effect |
| --- | --- |
| OSC 7501 root record `blocked` | `needs_you`, post its message |
| OSC 7501 root record `working` | `running` |
| OSC 7501 root record `done` / `error` | `done` / `failed`, post its message |
| `rexbot ask` | `needs_you`, post the question; the command blocks until a thread reply answers it |
| `rexbot done [--failed]` | `done` / `failed`, post the summary |
| Program exits | `done` if exit 0 else `failed`; the window is closed (it is `--keep-open`, so it would otherwise stay as a dead shell) |
| Window closed by a person | `canceled` (a finished job just forgets its window) |
| Missed event (stream gap, daemon restart) | Every 30 s, active jobs whose program exited or whose window vanished are settled, and any exited program's window is closed |

When a job finishes and the agent never replied, the tail of the terminal is posted.

## Agent callbacks (`rexbot` inside a job)

| Command | Does |
| --- | --- |
| `rexbot reply TEXT` | Post to the job's thread. |
| `rexbot ask QUESTION [--option X]...` | Post a question, wait, print the answer. |
| `rexbot done [SUMMARY] [--failed]` | Finish the job and post the summary. |
| `rexbot post --connector C --address JSON TEXT` | Post through a connector listed in the bot's `postTo`. |

Callbacks other than `done` are refused (409) once the job is finished.

`TEXT` of `-` reads stdin.

## Operator CLI

| Command | Does |
| --- | --- |
| `rexbot init` | Create `$REXBOT_HOME`, `config.json`, `admin.token`. |
| `rexbot serve` | Run the daemon. |
| `rexbot bot new NAME [--preset P] [--repo DIR] [--purpose TEXT] [-- COMMAND...]` | Create a bot. |
| `rexbot bot ls` | List bots. |
| `rexbot send BOT TEXT [--wait]` | Give a bot a job from the terminal; `--wait` streams its replies. |
| `rexbot jobs [--all]` / `rexbot job ID` | List jobs / show one with its event log. |
| `rexbot open ID [--client C]` | Show the job's Rex window in a Rex app. |
| `rexbot cancel ID` | Close the job's window and mark it canceled. |

## HTTP surface (one port, `127.0.0.1:7717` by default)

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /hooks/<connector>` | Connector-specific (HMAC / token) | Inbound webhooks |
| `GET /api/jobs` (active jobs, no event logs; `?all=1` includes finished ones), `GET /api/jobs/<id>`, `POST /api/messages`, `POST /api/jobs/<id>/cancel` | admin token | Operator CLI |
| `POST /api/jobs/<id>/{reply,ask,done,post}`, `GET /api/jobs/<id>/asks/<ask>` | job token | Agent callbacks |

## Connector interface

```ts
interface Connector {
  start(ctx: ConnectorContext): Promise<void>; // ctx.emit(message), ctx.route(httpHandler), ctx.log
  post(address: Address, text: string): Promise<void>;
  stop?(): Promise<void>;
}
```

### Built-in connectors

| Type | Inbound | Outbound |
| --- | --- | --- |
| `slack` | Socket Mode: `app_mention`, DMs; thread = channel + thread ts | `chat.postMessage` in thread |
| `github` | Webhook (HMAC `X-Hub-Signature-256`): issue/PR comments mentioning the bot (unmentioned ones steer the thread's unfinished job), `bot:<name>` labels, review requests to `login`, failed workflow runs (`ciBot`) | Issue/PR comment |
| `linear` | Webhook (HMAC `Linear-Signature`): comments mentioning the bot (unmentioned ones steer the thread's unfinished job), `bot:<name>` labels | `commentCreate` |
| `webhook` | `POST /hooks/<name>` `{text, bot?, user?, thread?, callbackUrl?}` with `Authorization: Bearer` | POST `{thread, text}` to `callbackUrl` |
| `exec` | JSON lines on the program's stdout | JSON lines on its stdin |
| `module` | The module's own `start` | The module's own `post` |

Connectors drop redelivered events (GitHub `X-GitHub-Delivery`, Linear `Linear-Delivery`, Slack
`event_id`) and their own posts (Slack `bot_id`/bot user; GitHub and Linear by the ids of comments
they created), so a bot never answers itself.

### exec protocol (JSON lines)

rexbot → program: `{"type":"start","name":N,"config":{...},"bots":[...]}`,
`{"type":"post","id":K,"address":{...},"text":T}`.

program → rexbot: `{"type":"message","text":T,"user":{"id":U},"thread":K,"replyTo":{...},"bot"?,"labels"?,"title"?,"url"?}`,
`{"type":"posted","id":K,"error"?:E}`, `{"type":"log","message":M}`.

The program is restarted with backoff if it exits.

### module protocol

`export default function create(config): Connector` — the same interface as built-ins.

## Verification

- Unit tests (`npm test`): cron, routing/authorization, follow-up delivery, job lifecycle
  against a fake Rex, each connector's mapping and signature checks, exec protocol.
- Type check (`npm run check`).
- End-to-end (`npm run e2e`, needs a running Rex server): starts the daemon in a temp
  home, sends a job through the webhook connector to a scripted agent running in a real Rex
  window, and checks the reply, ask/answer round trip and completion.
- Live Claude (`npm run e2e:claude`, uses the model): a `preset: "claude"` job gets its prompt,
  calls `rexbot reply`/`done` without a permission prompt, and receives a thread follow-up typed
  into its running session.
