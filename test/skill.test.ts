import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { skill } from "../src/skill.ts";

test("skill setup and remove never touch a skill rexbot did not install unless forced", () => {
  const home = mkdtempSync(join(tmpdir(), "rexbot-skill-"));
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, "nonexistent");
  const log = console.error;
  console.error = () => {};
  try {
    const dir = join(home, ".agents", "skills", "rexbot");
    const file = join(dir, "SKILL.md");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "someone else's skill");
    assert.equal(skill("setup", false), 1);
    assert.equal(skill("remove", false), 1);
    assert.equal(readFileSync(file, "utf8"), "someone else's skill");
    assert.equal(skill("setup", true), 0);
    assert.match(readFileSync(file, "utf8"), /rexbot-stub/);
    writeFileSync(join(dir, "notes.md"), "mine");
    assert.equal(skill("remove", false), 0);
    assert.equal(existsSync(file), false);
    assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "mine", "user files in the directory stay");
    assert.equal(skill("remove", false), 0, "no SKILL.md: nothing to remove");
    assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "mine");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    console.error = log;
  }
});
