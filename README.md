# rexbot

Bots for Rex: message a coding agent from Slack, GitHub, Linear, a webhook or a
schedule, and it works in a Rex window you can open and take over at any time. Modeled on
[Orca Bots](https://orca.dev/bots). Design and contracts: [SPEC.md](SPEC.md).

- Any agent: `claude`, `codex`, or any command (`{prompt}`, `{promptFile}`, `{workdir}`, `{jobId}`, `{bot}` placeholders).
- Any tool: built-in `slack`, `github`, `linear`, `webhook` connectors, plus `exec` (a program in any
  language speaking JSON lines) and `module` (a JS/TS file) for everything else.
- One Rex session per bot (`rexbot:<name>`), one window per job, one git worktree per job when the bot has a repo.
- No runtime dependencies. Node 24+.

## Quick start

```sh
npm install -g @waldnzwrld/rex-bot   # puts `rexbot` on your PATH (or `npm link` from a checkout)
rexbot init                    # ~/.rexbot: config.json, admin.token, bots/
rexbot bot new fixer --repo ~/src/acme --purpose "You fix failing tests in acme."
rexbot serve &                 # daemon on 127.0.0.1:7717
rexbot send fixer "make the date parser tests pass" --wait
rexbot jobs                    # running jobs
rexbot open <job>              # show its window in Rex; type into it to steer
```

Both `npm install -g` and `npm link` need a user-writable npm prefix; otherwise symlink `rexbot` yourself: `ln -s "$PWD/bin/rexbot" ~/.local/bin/rexbot`.

Inside a job, the agent reports back with:

```sh
rexbot reply "Found it: timezone handling in parse.ts"
rexbot ask "Push the fix to main?" --option yes --option no   # blocks, prints the answer
rexbot done "Fixed in rexbot/fixer/<job>"                      # or --failed
```

A reply in the thread a job came from answers its pending `ask`, or is typed into its terminal
while the agent runs, or starts a follow-up job in the same worktree once it has exited. Agents
that report status through OSC 7501 (blocked, done, error) are tracked too: a blocked agent posts
"Needs you" to its thread.

> [!NOTE]
> Claude Code asks once per untrusted folder before it starts, and each job runs in a new worktree
> under `~/.rexbot`. Folders inherit trust from a trusted parent, so run `claude` once in `~/.rexbot`
> and choose "Yes, I trust this folder". Until then each job stops at that menu with "Needs you";
> step in at its Rex window (`rexbot open <job>`) to answer.

## Commands

`TEXT` of `-` reads stdin. State lives in `$REXBOT_HOME` (default `~/.rexbot`).

| Command | What it does |
| --- | --- |
| `rexbot init` | Create `~/.rexbot`: `config.json`, `admin.token`, `bots/` |
| `rexbot serve` | Run the daemon (default `127.0.0.1:7717`) |
| `rexbot bot new NAME [--preset claude\|codex] [--repo DIR] [--purpose TEXT] [-- COMMAND...]` | Create a bot |
| `rexbot bot ls` | List bots and whether each is on, paused or disabled |
| `rexbot pause BOT WEEKS [DAYS [HOURS [MINUTES]]]` | Pause a bot for a while, e.g. `pause pr-review 0 1 5 0` (29 hours) |
| `rexbot disable BOT` | Turn a bot off until enabled |
| `rexbot enable BOT` | End a pause or a disable |
| `rexbot skill setup\|status\|remove [--force]` | Install, inspect or remove the `rexbot` skill for Claude Code, Codex, opencode and pi |
| `rexbot skill show` | Print the guide that skill gives agents |
| `rexbot send BOT TEXT [--wait]` | Give a bot a task; `--wait` blocks until it finishes |
| `rexbot jobs [--all]` | Running jobs; `--all` includes finished ones |
| `rexbot job ID` | One job's details |
| `rexbot open ID [--client C]` | Show the job's window in Rex |
| `rexbot cancel ID` | Stop a job |
| `rexbot --version` (`version`, `-v`) | Print the version and commit |

Inside a job (uses `REXBOT_URL`, `REXBOT_JOB`):

| Command | What it does |
| --- | --- |
| `rexbot reply TEXT` | Post to the job's thread |
| `rexbot ask QUESTION [--option X]...` | Ask the thread and block until answered; prints the answer |
| `rexbot done [SUMMARY] [--failed]` | Finish the job |
| `rexbot post --connector C --address JSON TEXT` | Post outside the job's thread (connector must be in the bot's `postTo`) |

## Bots

`~/.rexbot/bots/<name>/`:

| File | Purpose |
| --- | --- |
| `bot.json` | Agent, repo or workdir, who may ask, concurrency, automations |
| `SOUL.md` | Who the bot is; included in every prompt |
| `MEMORY.md` | What it learned; the agent reads and appends to it |

```json
{
  "agent": { "preset": "claude", "args": ["--model", "opus"] },
  "repo": "~/src/acme",
  "allow": ["slack:U024BE7LH", "github:octocat", "linear:*"],
  "postTo": ["slack"],
  "maxConcurrent": 2,
  "cleanupDays": 7,
  "automations": [
    { "name": "digest", "schedule": "0 9 * * 1-5", "prompt": "Summarize yesterday's merged PRs.",
      "reportTo": { "connector": "slack", "address": { "channel": "C0123" } } }
  ]
}
```

A message reaches a bot by, in order: its thread's existing job, the connector's `bot`, an explicit
`bot` field, an `@<name>` mention, a `bot:<name>` label, the connector's `defaultBot`. Senders must be
in the bot's or connector's `allow` (`<connector>:<user id>`, `<connector>:*`, `*`) unless the
connector is trusted (CLI, schedules, token-checked webhooks, `"trusted": true`). `rexbot post`
(posting outside the job's own thread) only reaches connectors in the bot's `postTo`. The `claude`
preset adds `--allowedTools=Bash(rexbot:*)` so callbacks never stop at a permission prompt.

`rexbot pause <bot> WEEKS [DAYS [HOURS [MINUTES]]]` (e.g. `rexbot pause pr-review 0 1 5 0` for 29 hours),
`rexbot disable <bot>` and `rexbot enable <bot>` turn a bot off and on without restarting the daemon.
While off, it starts no jobs, follow-up jobs or automations; running jobs keep going. `rexbot bot ls`
shows the state.

`rexbot skill setup` installs a small `rexbot` skill into Claude Code (`$CLAUDE_CONFIG_DIR`, default `~/.claude`)
and `~/.agents/skills` (Codex, opencode, pi) so a coding agent can manage bots for you; it loads its instructions from
`rexbot skill show`, so they follow the installed version. `rexbot skill status|remove` inspect or undo it.

## Connectors

`~/.rexbot/config.json`; `env:NAME` and `file:PATH` values are resolved at load.

```json
{
  "http": { "host": "127.0.0.1", "port": 7717 },
  "connectors": {
    "slack":  { "type": "slack", "appToken": "env:SLACK_APP_TOKEN", "botToken": "env:SLACK_BOT_TOKEN", "defaultBot": "fixer", "allow": ["slack:*"] },
    "github": { "type": "github", "secret": "env:GH_HOOK_SECRET", "token": "env:GH_TOKEN", "login": "acme-bot", "ciBot": "fixer" },
    "linear": { "type": "linear", "secret": "env:LINEAR_HOOK_SECRET", "apiKey": "env:LINEAR_API_KEY" },
    "hook":   { "type": "webhook", "token": "file:~/.rexbot/hook.token" },
    "gmail":  { "type": "exec", "command": ["./connectors/gmail.py"], "config": { "label": "bots" } },
    "custom": { "type": "module", "path": "./connectors/custom.ts" }
  }
}
```

| Type | Starts jobs on | Replies with |
| --- | --- | --- |
| `slack` | Mentions and DMs over Socket Mode (no open port); unmentioned thread replies steer the thread's unfinished job | Thread message |
| `github` | Comments mentioning a bot or `login`, `bot:<name>` labels, review requests to `login`, failed workflow runs (`ciBot`); unmentioned comments steer the thread's unfinished job | Issue / PR comment |
| `linear` | Comments mentioning a bot, newly added `bot:<name>` labels; unmentioned comments steer the thread's unfinished job | Threaded comment |
| `webhook` | `POST /hooks/<name>` with `Authorization: Bearer <token>` and `{text, bot?, thread?, user?, callbackUrl?}` | `POST {thread, text}` to `callbackUrl` |

Webhook-based connectors receive at `http://<host>:<port>/hooks/<connector name>`; expose the port
with a tunnel for GitHub and Linear.

Slack app scopes: app-level token with `connections:write`; bot token with `app_mentions:read`,
`chat:write`, `im:history`, `channels:history`; subscribe to `app_mention`, `message.im`, `message.channels`.

### Your own connector

An `exec` connector is any program that reads and writes JSON lines; rexbot restarts it if it exits.

```
rexbot → program  {"type":"start","name":"gmail","config":{...},"bots":["fixer"]}
                  {"type":"post","id":"7","address":{...},"text":"Done."}
program → rexbot  {"type":"message","text":"@fixer ...","user":{"id":"ann@acme.com"},"thread":"msg-123","replyTo":{"to":"ann@acme.com"}}
                  {"type":"posted","id":"7"}            (or "error": "...")
                  {"type":"log","message":"polling"}
```

A `module` connector default-exports `(config, baseDir) => Connector`, the interface the built-ins
implement (`src/types.ts`): `start(ctx)` with `ctx.emit(message)`, `ctx.route(httpHandler)` for
`/hooks/<name>`, `ctx.log`, `ctx.bots()`; `post(address, text)`; optional `stop()`.

## Development

```sh
npm install
npm run check    # tsc
npm test         # unit + daemon tests against a fake Rex
npm run e2e      # real Rex: scripted agent, callbacks, ask/answer, typed follow-up, exit tail
npm run e2e:claude  # real Rex + real Claude (haiku, uses tokens): prompt, callbacks, typed follow-up
```
