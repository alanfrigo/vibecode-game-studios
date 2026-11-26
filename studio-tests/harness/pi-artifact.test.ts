import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planPiArtifact, writePiArtifact } from "../../.pi/extensions/ccgs.ts";

const reportPath = "docs/reviews/Team report.md";
const reportContent = "# Independent review\n";
const userContent = "User-owned contents\n";

async function withWorkspace(check: (root: string, outside: string) => Promise<void>) {
  const workspace = await mkdtemp(join(tmpdir(), "ccgs pi artifact "));
  try {
    const root = join(workspace, "project");
    const outside = join(workspace, "outside");
    await mkdir(join(root, "docs", "reviews"), { recursive: true });
    await mkdir(outside);
    await check(root, outside);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

test("Pi plans a visible artifact with normalized separators and a case-insensitive collision key", () => withWorkspace(async root => {
  const artifact = await planPiArtifact(root, "docs\\reviews\\Team report.md");
  const alias = await planPiArtifact(root, "docs/reviews/team report.md");
  assert.equal(artifact.relative, reportPath);
  assert.equal(artifact.absolute, join(await realpath(root), reportPath));
  assert.equal(alias.key, artifact.key);
  await writePiArtifact(artifact, reportContent);
  assert.equal(await readFile(artifact.absolute, "utf8"), reportContent);
  await assert.rejects(writePiArtifact(artifact, userContent), /already exists/);
  assert.equal(await readFile(artifact.absolute, "utf8"), reportContent);
}));

test("Pi refuses escaped, hidden, control, invalid Windows, and non-new artifact paths", () => withWorkspace(async root => {
  for (const path of [
    "/docs/reviews/report.md", "C:\\docs\\report.md", "\\\\host\\docs\\report.md",
    "src/report.md", "docs//report.md", "docs/../tests/report.md", "docs/./report.md", "docs/",
    "docs/.hidden/report.md", "docs/reviews/.env", "docs/AGENTS.override.md", "docs/architecture/control-manifest.md",
    "production/SESSION-STATE/active.md", "production/session-logs/report.md",
    "docs/report.md:stream", "docs/report.md. ", "docs/NUL.txt", "docs/'\nreport.md",
  ]) {
    await assert.rejects(planPiArtifact(root, path), /visible project-relative file/, path);
  }
  await assert.rejects(planPiArtifact(root, "docs/missing/report.md"), { code: "ENOENT" });
  await writeFile(join(root, reportPath), "");
  await assert.rejects(planPiArtifact(root, reportPath), /already exists/);
}));

test("Pi rejects aliases at both directory and leaf positions and rechecks approved parents", () => withWorkspace(async (root, outside) => {
  const target = await planPiArtifact(root, reportPath);
  const parent = join(root, "docs", "reviews");
  const outsideFile = join(outside, "Team report.md");
  await writeFile(outsideFile, userContent);
  await rename(parent, join(root, "docs", "original"));
  await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(planPiArtifact(root, reportPath), /not links or junctions/);
  await assert.rejects(writePiArtifact(target, reportContent), /not links or junctions/);
  assert.equal(await readFile(outsideFile, "utf8"), userContent);
  await symlink(outside, join(root, "docs", "leaf.md"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(planPiArtifact(root, "docs/leaf.md"), /regular file/);
}));

test("Pi cannot overwrite a file created between the last path check and exclusive open", () => withWorkspace(async root => {
  const artifact = await planPiArtifact(root, reportPath);
  await assert.rejects(writePiArtifact(artifact, reportContent, () => {
    writeFileSync(artifact.absolute, userContent, { flag: "wx" });
  }), { code: "EEXIST" });
  assert.equal(await readFile(artifact.absolute, "utf8"), userContent);
}));
