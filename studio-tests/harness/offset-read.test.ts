import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { guardOpenCodeRead } from "../../.opencode/plugins/ccgs.ts";
import { piReadDecision } from "../../.pi/extensions/ccgs.ts";

const helpers = [
  ".claude/hooks/validate-read.sh",
  ".claude/scripts/hook-input.sh",
  ".claude/scripts/read-guard.sh",
  ".claude/scripts/yaml-get.awk",
];
const relativeDoc = "design/game rules.md";

async function withLargeDoc(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "ccgs offset "));
  try {
    await Promise.all(helpers.map(async path => {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(import.meta.dirname, "../..", path), target);
    }));
    await mkdir(join(root, "design"));
    await writeFile(join(root, relativeDoc), `# Mission rules\n${"Read by section.\n".repeat(3_000)}`);
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("Pi rejects a whole read through its @ path alias but allows a limited read", () => withLargeDoc(async root => {
  const path = "@design/game\u00a0rules.md";
  const denied = await piReadDecision(root, { path });
  assert.ok(denied?.block);
  assert.match(denied.reason, /# Mission rules/);
  assert.equal(await piReadDecision(root, { path, offset: 1, limit: 3 }), undefined);
}));

test("OpenCode rejects a read from line one without a limit but allows a section", () => withLargeDoc(async root => {
  await assert.rejects(guardOpenCodeRead(root, {
    tool: "read", input: { path: relativeDoc, offset: 1 },
  }), /Read refused:.*[\s\S]*# Mission rules/);
  await guardOpenCodeRead(root, {
    tool: "read", input: { filePath: join(root, relativeDoc), offset: 2, limit: 3 },
  });
}));
