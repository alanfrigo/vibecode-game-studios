import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, glob, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { readCatalog, renderSkill } from "../../tools/harness/catalog.mjs";
import { runHooks } from "../../tools/harness/hooks.mjs";
import { installProfile } from "../../tools/harness/install.mjs";
import { profileFiles } from "../../tools/harness/profiles.mjs";
import { nativeDecision, nativeFiles } from "../../tools/harness/native-hooks.mjs";

const repository = resolve(import.meta.dirname, "../..");
const sprintSkill = ".claude/skills/sprint-status/SKILL.md";
const sprintDiscoveryFile = ".agents/skills/sprint-status/SKILL.md";

async function fixture(t: TestContext, files: string[]) {
  const root = await mkdtemp(join(tmpdir(), "ccgs migration "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(files.map(async path => {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repository, path), target);
  }));
  return root;
}

async function writeFixture(root: string, path: string, contents: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, contents);
}

test("the canonical sprint-status skill expands live inputs and preserves user notes as text", async t => {
  const root = await fixture(t, [sprintSkill, ".claude/hooks/yaml-helper.sh", ".claude/scripts/story-status.sh"]);
  await Promise.all([
    writeFixture(root, "project.yaml", "modes:\n  rigor: standard\n"),
    writeFixture(root, "production/epics/epic-042/story-007.md", "# Handoff\n\nStatus: In Review\n"),
  ]);

  const userNotes = `Review & handoff notes\nOwner's note: "ready for QA".`;
  const prompt = await renderSkill(root, "sprint-status", userNotes);
  assert.match(prompt, /^# Sprint Status\r?$/m);
  assert.match(prompt, /^workflow: standard\b/m);
  assert.match(prompt, /^story_granularity: balanced\b/m);
  assert.match(prompt, /^IN_REVIEW +production\/epics\/epic-042\/story-007\.md\r?$/m);
  assert.doesNotMatch(prompt, /^!`bash .*\/(?:yaml-helper|story-status)\.sh/m);
  assert.ok(prompt.includes(userNotes), "the original multiline notes should remain intact in the prompt");
});

async function canonicalNames(pattern: string, nameFromPath: (path: string) => string) {
  const names: string[] = [];
  for await (const path of glob(pattern, { cwd: repository })) names.push(nameFromPath(path));
  return names.sort();
}

test("native and portable profiles expose the complete canonical catalog", async () => {
  const [skills, agents, rules] = await Promise.all([
    canonicalNames(".claude/skills/*/SKILL.md", path => basename(dirname(path))),
    canonicalNames(".claude/agents/*.md", path => basename(path, ".md")),
    canonicalNames(".claude/rules/*.md", path => basename(path, ".md")),
  ]);
  const catalog = readCatalog(repository);
  assert.deepEqual(
    [catalog.skills, catalog.agents, catalog.rules].map(entries => entries.map(entry => entry.name).sort()),
    [skills, agents, rules],
  );

  const hosts = [
    ["omp", ".omp/skills", ".omp/agents/", ".md", ".omp/AGENTS.md"],
    ["pi", ".agents/skills", "", "", "AGENTS.md"],
    ["codex", ".agents/skills", ".codex/agents/", ".toml", "AGENTS.md"],
    ["cursor", ".agents/skills", ".cursor/agents/", ".md", ".cursor/rules/ccgs-studio.mdc"],
    ["opencode", ".agents/skills", ".opencode/agents/", ".md", "AGENTS.md"],
    ["kiro", ".kiro/skills", ".kiro/agents/", ".json", ".kiro/steering/ccgs-studio.md"],
    ["antigravity", ".agents/skills", ".agents/agents/", ".md", ".agents/rules/ccgs-studio.md"],
    ["portable", ".agents/skills", "", "", "AGENTS.md"],
  ];
  for (const [host, skillRoot, agentRoot, ext, context] of hosts) {
    const files = profileFiles(host, catalog);
    const paths = [...files.keys()];
    const skillNames = paths.filter(path => path.startsWith(`${skillRoot}/`) && path.endsWith("/SKILL.md"))
      .map(path => basename(dirname(path)));
    const nextStep = files.get(`${skillRoot}/next-step/SKILL.md`);
    assert.ok(nextStep, `${host} generated next-step wrapper is missing`);
    assert.match(nextStep, /node tools\/harness\/install\.mjs inputs next-step\b/);
    assert.match(nextStep, /node tools\/harness\/ccgs\.mjs artifact-check\b/);
    assert.deepEqual(skillNames.sort(), skills, `${host} skill discovery`);

    if (agentRoot) {
      const nativeAgentNames = paths.filter(path => path.startsWith(agentRoot) && path.endsWith(ext))
        .map(path => basename(path, ext));
      assert.deepEqual(nativeAgentNames.sort(), agents, `${host} native agent discovery`);
    } else {
      const roster = files.get(".agents/studio-roster.json");
      assert.ok(roster, `${host} agent roster is missing`);
      assert.deepEqual(JSON.parse(roster).agents.map(({ name }: { name: string }) => name).sort(), agents);
    }

    const instructions = files.get(context);
    assert.ok(instructions, `${host} instructions are missing`);
    assert.match(instructions, /node tools\/harness\/read-section\.mjs <path> --offset <line> --limit <lines>/);
    assert.match(instructions, /workspace-relative paths/);
    assert.match(instructions, /A ranged read requires a limit/);
    for (const rule of rules) {
      assert.ok(instructions.includes(`.claude/rules/${rule}.md`), `${host} rule ${rule} is missing`);
    }
    for (const configuration of nativeFiles(host).values()) JSON.parse(configuration);
  }
});

for (const previouslyInstalled of [false, true]) {
  const ownership = previouslyInstalled ? "user-edited generated" : "pre-existing user-owned";
  test(`profile install does not overwrite a ${ownership} discovery file`, async t => {
    const root = await fixture(t, [sprintSkill, ".claude/agents/creative-director.md", ".claude/rules/design-docs.md"]);
    const custom = "# My custom sprint instructions\n";
    if (previouslyInstalled) {
      await installProfile(root, "portable");
      const generated = await readFile(join(root, sprintDiscoveryFile), "utf8");
      assert.ok(generated.includes(sprintSkill));
    }
    await writeFixture(root, sprintDiscoveryFile, custom);

    await assert.rejects(() => installProfile(root, "portable"), /\.agents\/skills\/sprint-status\/SKILL\.md/);
    assert.equal(await readFile(join(root, sprintDiscoveryFile), "utf8"), custom);
  });
}

test("profile installation leaves saved hand-authored next-step wrappers untouched", async t => {
  const root = await fixture(t, [".claude/skills/next-step/SKILL.md"]);
  const legacy = "# Saved legacy next-step instructions with local changes\n";
  for (const [host, skillRoot] of [["portable", ".agents/skills"], ["kiro", ".kiro/skills"]]) {
    const path = `${skillRoot}/next-step/SKILL.md`;
    await writeFixture(root, path, legacy);
    await assert.rejects(() => installProfile(root, host), (error: unknown) => error instanceof Error && error.message.includes(path));
    assert.equal(await readFile(join(root, path), "utf8"), legacy);
  }
});

test("the canonical pre-read hook blocks a whole large design doc but allows a bounded read", async t => {
  const root = await fixture(t, [
    ".claude/settings.json",
    ".claude/hooks/validate-read.sh",
    ".claude/hooks/yaml-helper.sh",
    ".claude/scripts/hook-input.sh",
    ".claude/scripts/read-guard.sh",
    ".claude/scripts/yaml-get.awk",
  ]);
  const path = "design/mission rules.md";
  await Promise.all([
    writeFixture(root, "project.yaml", "features:\n  read_guard: on\n"),
    writeFixture(root, path, `# Mission Rules\n${"Read one section at a time.\n".repeat(2_000)}`),
  ]);
  const read = (range = {}) => runHooks(root, "PreToolUse", {
    tool_name: "Read",
    tool_input: { file_path: path, ...range },
  });

  const whole = await read();
  assert.ok(whole.block, "whole design document should be refused");
  assert.match(whole.reason ?? "", /Read refused: design\/mission rules\.md/);
  assert.match(whole.reason ?? "", /# Mission Rules/);
  const bounded = await read({ offset: 1, limit: 2 });
  assert.ok(!bounded.block, bounded.reason);
});

test("Codex receives a native deny when a git commit stages invalid game data", async t => {
  const root = await fixture(t, [
    ".claude/settings.json", ".claude/hooks/yaml-helper.sh",
    ".claude/hooks/validate-commit.sh", ".claude/hooks/validate-push.sh",
  ]);
  await writeFixture(root, "project.yaml", "schema_version: 1\n");
  await writeFixture(root, "assets/data/broken.json", "{\"broken\":");
  execFileSync("git", ["init", "--quiet", root]);
  execFileSync("git", ["-C", root, "add", "--", "assets/data/broken.json"]);
  const native = await nativeDecision(root, "codex", {
    cwd: root, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git commit -m fixture" },
  });
  assert.equal(native.code, 0);
  assert.equal(native.output?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(native.output?.hookSpecificOutput?.permissionDecisionReason ?? "", /assets\/data\/broken\.json/);
});
