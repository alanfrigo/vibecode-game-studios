import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readGuardDecision } from "../../.omp/extensions/ccgs.ts";
import { renderSkill } from "../../tools/harness/catalog.mjs";

const fixtures = [
  ".claude/skills/next-step/SKILL.md",
  ".claude/hooks/yaml-helper.sh",
  ".claude/hooks/validate-read.sh",
  ".claude/scripts/story-status.sh",
  ".claude/scripts/hook-input.sh",
  ".claude/scripts/read-guard.sh",
  ".claude/scripts/yaml-get.awk",
];

async function withProject(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "ccgs omp "));
  try {
    await Promise.all(fixtures.map(async path => {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await copyFile(join(import.meta.dirname, "../..", path), file);
    }));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("minimal /next-step gets review-before-ready order from the project", () => withProject(async root => {
  const epic = "production/epics/epic-001";
  await mkdir(join(root, epic), { recursive: true });
  await Promise.all([
    writeFile(join(root, "project.yaml"), "schema_version: 1\n"),
    writeFile(join(root, epic, "story-001.md"), "Status: Ready\n"),
    writeFile(join(root, epic, "story-002.md"), "Status: In Review\n"),
  ]);

  const prompt = await renderSkill(root, "next-step", "just finished implementation", "omp");
  assert.match(prompt, /^workflow: minimal\b/m);
  assert.match(prompt, /IN_REVIEW +production\/epics\/epic-001\/story-002\.md\r?\nTODO +production\/epics\/epic-001\/story-001\.md/);
  assert.doesNotMatch(prompt, /^!`bash/m);
  assert.match(prompt, /Arguments supplied by the user: just finished implementation$/);
}));

test("studio /next-step receives the configured stage and rigor-derived workflow", () => withProject(async root => {
  await writeFile(join(root, "project.yaml"), "project:\n  stage: Systems Design\nmodes:\n  rigor: standard\n");

  const prompt = await renderSkill(root, "next-step", "", "omp");
  assert.match(prompt, /^project\.stage: Systems Design\b/m);
  assert.match(prompt, /^workflow: standard\b/m);
}));

test("the read gate refuses a whole large design doc, not a section", () => withProject(async root => {
  const path = "design/long doc.md";
  await mkdir(join(root, "design"));
  await writeFile(join(root, path), `# Economy\n${"Design rule.\n".repeat(4_000)}`);

  const decision = await readGuardDecision(root, path);
  assert.ok(decision?.block);
  assert.match(decision.reason, /# Economy/);
  assert.match(decision.reason, /OMP path range/);
  assert.equal(await readGuardDecision(root, `${path}:1-2`), undefined);
  assert.equal(await readGuardDecision(root, `${path}:raw:1-2`), undefined);
  assert.ok((await readGuardDecision(root, `${path}:raw`))?.block);
}));

test("the read gate respects the configured opt-out", () => withProject(async root => {
  await mkdir(join(root, "docs/architecture"), { recursive: true });
  await writeFile(join(root, "docs/architecture/decision.md"), "Decision\n".repeat(5_000));
  await writeFile(join(root, "project.yaml"), "features:\n  read_guard: off\n");

  assert.equal(await readGuardDecision(root, "docs/architecture/decision.md"), undefined);
}));
