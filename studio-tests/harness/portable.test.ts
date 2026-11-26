import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const bridge = "tools/harness/ccgs.mjs";
const installer = "tools/harness/install.mjs";
const installerFiles = [
  installer,
  "tools/harness/catalog.mjs",
  "tools/harness/hooks.mjs",
  "tools/harness/native-hooks.mjs",
  "tools/harness/profiles.mjs",
  "tools/harness/wizard.mjs",
];

async function withProject(files: string[], run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "ccgs portable "));
  try {
    await Promise.all([bridge, ...files].map(async path => {
      const destination = join(root, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(import.meta.dirname, "../..", path), destination);
    }));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function runBridge(root: string, ...args: string[]) {
  return execFileSync(process.execPath, [bridge, ...args], { cwd: root, encoding: "utf8" });
}

test("portable next-step uses the generic inputs and render commands", () => withProject([
  ...installerFiles,
  ".claude/skills/next-step/SKILL.md",
  ".claude/hooks/yaml-helper.sh",
  ".claude/scripts/story-status.sh",
  ".claude/scripts/artifact-check.sh",
  ".claude/docs/workflow-catalog.yaml",
], async root => {
  const story = "production/epics/epic-042/story-007.md";
  await mkdir(dirname(join(root, story)), { recursive: true });
  await Promise.all([
    writeFile(join(root, "project.yaml"), "project:\n  stage: Systems Design\nmodes:\n  rigor: standard\n"),
    writeFile(join(root, story), "# Portable fixture story\n\n> **Status**: In Review\n"),
  ]);

  const inputs = execFileSync(process.execPath, [installer, "inputs", "next-step"], { cwd: root, encoding: "utf8" });
  assert.match(inputs, /^## Live input 1\r?\n(?:(?!## Live input 2)[^\r\n]*\r?\n)*project\.stage: Systems Design\b/m);
  assert.match(inputs, /^workflow: standard\b/m);
  assert.match(inputs, /^## Live input 2\r?\nIN_REVIEW +production\/epics\/epic-042\/story-007\.md\r?\nCOMPLETE +0 of 1$/m);
  const prompt = execFileSync(process.execPath, [installer, "print", "portable", "next-step", "--", "just finished design-review"], {
    cwd: root, encoding: "utf8",
  });
  assert.match(prompt, /^## Live Project State\r?$/m);
  assert.match(prompt, /^project\.stage: Systems Design\b/m);
  assert.match(prompt, /^IN_REVIEW +production\/epics\/epic-042\/story-007\.md\b/m);
  assert.match(prompt, /node tools\/harness\/ccgs\.mjs artifact-check\b/);
  assert.doesNotMatch(prompt, /^\s*!`bash/m);
  assert.match(prompt, /Arguments supplied by the user: just finished design-review$/);
  const artifacts = runBridge(root, "artifact-check", "--phase", "systems-design");
  assert.match(artifacts, /STEP:\s+design-system\b[^\n]*status=NO_CHECK/);
  const minimalArtifacts = runBridge(root, "artifact-check", "--path", "minimal");
  assert.match(minimalArtifacts, /STEP:\s+game-brief\b[^\n]*status=ABSENT/);
}));

test("Antigravity denies a whole large design read but allows bounded and opted-out reads", () => withProject([
  "tools/harness/catalog.mjs",
  ".agents/hooks.json",
  ".claude/hooks/validate-read.sh",
  ".claude/scripts/hook-input.sh",
  ".claude/scripts/read-guard.sh",
  ".claude/scripts/yaml-get.awk",
], async root => {
  const AbsolutePath = join(root, "design/long doc.md");
  await mkdir(dirname(AbsolutePath), { recursive: true });
  await writeFile(AbsolutePath, `# Economy\n${"Design rule.\n".repeat(4_000)}`);

  const hookDir = join(root, ".agents");
  const config = JSON.parse(await readFile(join(hookDir, "hooks.json"), "utf8"));
  const hook = config["ccgs-read-guard"].PreToolUse[0];
  const [, ...hookArgs] = hook.hooks[0].command.split(" ");
  for (const [name, pathArgument] of [["read_file", "Path"], ["view_file", "AbsolutePath"]]) {
    assert.match(name, new RegExp(hook.matcher));
    const read = (range?: { StartLine: number; EndLine: number }) => JSON.parse(execFileSync(process.execPath, hookArgs, {
      cwd: hookDir,
      encoding: "utf8",
      input: JSON.stringify({ toolCall: { name, args: { [pathArgument]: AbsolutePath, ...range } } }),
    }));

    await writeFile(join(root, "project.yaml"), "features:\n  read_guard: on\n");
    const denied = read();
    assert.equal(denied.decision, "deny", name);
    assert.match(denied.reason, /# Economy/);
    assert.equal(read({ StartLine: 1, EndLine: 2 }).decision, "allow", name);

    await writeFile(join(root, "project.yaml"), "features:\n  read_guard: off\n");
    assert.equal(read().decision, "allow", name);
  }
}));
