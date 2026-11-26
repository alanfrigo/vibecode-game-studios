import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { installProfile } from "../../tools/harness/install.mjs";
import { targets } from "../../tools/harness/profiles.mjs";

const installer = resolve(import.meta.dirname, "../../tools/harness/install.mjs");
const roster = ".agents/studio-roster.json";
const state = ".ccgs-harness/portable.json";

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vibecode wizard "));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function invoke(root: string, args: string[], input = "") {
  const result = spawnSync(process.execPath, [installer, ...args], { cwd: root, encoding: "utf8", input, timeout: 5_000 });
  if (result.error) throw result.error;
  return result;
}

function wizard(root: string, input: string) {
  const result = invoke(root, ["wizard"], input);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("the wizard lists all targets and Claude Code is a no-op", async t => {
  const root = await project(t);
  const output = wizard(root, "1\nyes\n");
  for (const target of targets) assert.ok(output.split(/\r?\n/).some(line => line.endsWith(`. ${target}`)), target);
  assert.match(output, /Claude Code already uses .* native \.claude configuration/);
  assert.doesNotMatch(output, /Apply this plan/);
  assert.deepEqual(await readdir(root), []);
});

test("confirmation previews the real project-local plan and installs the adapter", async t => {
  const root = await project(t);
  const output = wizard(root, "portable\r\nyes\r\n");
  const preview = output.slice(0, output.indexOf("Apply this plan?"));
  assert.ok(preview.includes(roster));
  assert.ok(preview.includes(state));
  assert.match(preview, /not an OS sandbox/);
  assert.match(preview, /No native hook registration/);
  assert.match(output, /portable: \d+ written/);
  assert.deepEqual(JSON.parse(await readFile(join(root, roster), "utf8")).agents, []);
  assert.equal(JSON.parse(await readFile(join(root, state), "utf8")).host, "portable");

  assert.match(wizard(root, "portable\ny\n"), /portable: 0 written, \d+ unchanged, 0 removed/);
});

test("a native adapter advertises its hook registration before confirmation", async t => {
  const root = await project(t);
  const preview = wizard(root, "codex\nno\n").split("Apply this plan?")[0];
  assert.match(preview, /Native hook registration: \.codex\/hooks\.json \([^\n]*PreToolUse/);
  assert.deepEqual(await readdir(root), []);
});

test("cancel, decline, blank, invalid confirmation, and EOF never mutate the project", async t => {
  const root = await project(t);
  for (const input of ["", "cancel\n", "portable\n", "portable\nno\nyes\n", "portable\n\n", "portable\nmaybe\n"]) {
    assert.match(wizard(root, input), /Cancelled\. No files changed/);
    assert.deepEqual(await readdir(root), [], JSON.stringify(input));
  }
  const result = invoke(root, [], "portable\nyes\n");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:.*wizard/);
  assert.deepEqual(await readdir(root), []);
});

test("manual and guided installs reject the same collision before any write", async t => {
  const root = await project(t);
  // Portable always tries to generate the project-root AGENTS.md profile.
  await writeFile(join(root, "AGENTS.md"), "user-owned instructions\n");
  const guided = invoke(root, ["wizard"], "portable\nyes\n");
  const manual = invoke(root, ["install", "portable"]);
  assert.equal(guided.status, 1);
  assert.equal(manual.status, 1);
  assert.equal(guided.stderr, manual.stderr);
  assert.match(guided.stderr, /Install collision at AGENTS\.md/);
  assert.doesNotMatch(guided.stdout, /Apply this plan/);
  assert.deepEqual(await readdir(root), ["AGENTS.md"]);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), "user-owned instructions\n");
});

test("approval does not authorize an unexpectedly different plan", async t => {
  const root = await project(t);
  const approved = installProfile(root, "portable", {
    confirm: async plan => {
      assert.ok(plan.written.includes("AGENTS.md"));
      await installProfile(root, "portable");
      return true;
    },
  });
  await assert.rejects(approved, /install plan changed during confirmation/);
});
