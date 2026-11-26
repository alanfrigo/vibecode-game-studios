import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../tools/harness/read-section.mjs", import.meta.url));

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "studio-read-section-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".claude"));
  mkdirSync(join(cwd, "design"));
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Read(**/.env*)"] } }));
  return {
    cwd,
    write: (name: string, content: string) => writeFileSync(join(cwd, name), content),
    run: (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" }),
  };
}

test("bounded reader returns exact UTF-8 lines across chunks and preserves original endings", t => {
  const { write, run } = fixture(t);
  write("design/encounter.md", `${"x".repeat(70_000)}\n## Départ\r\nRayon ☀\n## Fin`);
  const section = run("design/encounter.md", "--offset", "2", "--limit", "2");
  assert.equal(section.status, 0, section.stderr);
  assert.equal(section.stdout, "## Départ\r\nRayon ☀\n");
  const last = run("design/encounter.md", "--offset", "4", "--limit", "2");
  assert.equal(last.status, 0, last.stderr);
  assert.equal(last.stdout, "## Fin");
});

test("bounded reader rejects whole reads, oversized ranges and denied paths without exposing contents", t => {
  const { write, run } = fixture(t);
  const doc = "design/game.md";
  write(doc, "x".repeat(65_537));
  write("project.yaml", "sensitive");
  write("design/.env.local", "sensitive");
  for (const [args, message] of [
    [[doc, "--offset", "1"], /Usage/],
    [[doc, "--offset", "1", "--limit", "1"], /exceeds 64 KiB/],
    [["design/../project.yaml", "--offset", "1", "--limit", "1"], /project-relative path/],
    [["design/.env.local", "--offset", "1", "--limit", "1"], /Denied by .claude/],
  ] as const) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});

test("a link under design cannot read a file outside the bounded reader's scope", t => {
  const { cwd, write, run } = fixture(t);
  const outside = join(cwd, "outside");
  mkdirSync(outside);
  write("outside/report.md", "not a studio design document");
  symlinkSync(outside, join(cwd, "design", "link"), process.platform === "win32" ? "junction" : "dir");
  const result = run("design/link/report.md", "--offset", "1", "--limit", "1");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /within the studio read scope/);
});
