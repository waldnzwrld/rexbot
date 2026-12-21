import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MARKER = "rexbot-stub";

const STUB = `---
name: rexbot
description: Use the rexbot CLI to manage rexbot bots and jobs - create and list bots, send work, list, inspect, open or cancel jobs, pause, disable or enable bots.
metadata:
  ${MARKER}: "1"
---
<!-- Installed by "rexbot skill setup". Remove it with "rexbot skill remove". -->

Run \`rexbot skill show\` and follow the guide it prints. The guide comes from the installed rexbot,
so it describes the commands available in that version. If that fails, use \`rexbot --help\`.
`;

/** The operator guide; printed by `rexbot skill show` so it always matches this version. */
export const GUIDE = `# rexbot for operators

rexbot runs coding-agent bots in Rex windows and connects them to Slack, GitHub, Linear and webhooks.
State lives in $REXBOT_HOME (default ~/.rexbot): config.json (daemon, connectors), bots/<name>/
(bot.json, SOUL.md, MEMORY.md, paused), jobs/<id>/ (job.json, prompt.md).

Commands (\`rexbot --help\` is the full list):
- \`rexbot bot ls\`: bots, their agent, repo, automations and paused/disabled state.
- \`rexbot bot new NAME [--repo DIR] [--purpose TEXT]\`: create a bot; edit bots/NAME/bot.json for allow
  lists, maxConcurrent, cleanupDays and automations.
- \`rexbot pause BOT WEEKS [DAYS [HOURS [MINUTES]]]\`, \`rexbot disable BOT\`, \`rexbot enable BOT\`:
  stop or resume new jobs, follow-ups and automations; running jobs keep going. No daemon restart.
- \`rexbot send BOT TEXT [--wait]\`: start a job. Needs the daemon (\`rexbot serve\`); a paused bot refuses.
- \`rexbot jobs [--all]\`, \`rexbot job ID\`: list jobs, or show one with its event log.
- \`rexbot open ID\`: show the job's Rex window so a person can step in. \`rexbot cancel ID\`: stop it.

Rules:
- Config edits to bot.json or config.json take effect after restarting \`rexbot serve\`; pause state does not.
- Never put secrets in config.json; use "env:NAME" or "file:PATH" values.
- \`rexbot reply|ask|done|post\` are for agents inside a job (REXBOT_JOB set), not for operators.
`;

const targets = (): string[] => {
  // Same paths as `rex skill status`: Claude Code reads its config dir; Codex, opencode and pi share ~/.agents/skills.
  const claude = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const shared = join(homedir(), ".agents", "skills", "rexbot");
  return existsSync(claude) ? [join(claude, "skills", "rexbot"), shared] : [shared];
};

const ours = (dir: string) => {
  try {
    return readFileSync(join(dir, "SKILL.md"), "utf8").includes(MARKER);
  } catch {
    return false; // a folder or unreadable SKILL.md is not ours: left alone without --force
  }
};

export function skill(sub: string | undefined, force: boolean): number {
  if (sub === "show") {
    console.log(GUIDE);
    return 0;
  }
  if (sub !== "setup" && sub !== "status" && sub !== "remove") return -1;
  let code = 0;
  for (const dir of targets()) {
    const installed = existsSync(join(dir, "SKILL.md"));
    if (sub === "status") console.log(`${dir}: ${!installed ? "not installed" : ours(dir) ? "installed" : "conflict (not installed by rexbot)"}`);
    else if (installed && !ours(dir) && !force) {
      console.error(`${dir}: a rexbot skill exists that rexbot did not install; left alone (--force replaces${sub === "remove" ? "/removes" : ""} it)`);
      code = 1;
    } else if (sub === "setup") {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), STUB);
      console.log(`${dir}: installed`);
    } else {
      // Only the stub: never delete other files a user keeps in the directory.
      rmSync(join(dir, "SKILL.md"), { force: true });
      if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
      console.log(`${dir}: ${installed ? "removed" : "not installed"}`);
    }
  }
  return code;
}
