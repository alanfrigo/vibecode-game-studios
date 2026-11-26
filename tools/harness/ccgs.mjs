import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bashRun } from "./catalog.mjs";

const watchedPath = /^(?:design|docs\/architecture|production\/session-state)\//;

/** Normalize a local file path and fast-path paths outside the guard's scope. */
export function studioReadPath(cwd, path) {
  const localPath = relative(cwd, resolve(cwd, path)).split(sep).join("/");
  return watchedPath.test(localPath) ? localPath : undefined;
}

/** Evaluate an unbounded read of a path normalized by studioReadPath. */
export async function checkWholeRead(cwd, path, rangeHint) {
  const payload = JSON.stringify({ tool_name: "Read", tool_input: { file_path: path } });
  try {
    const { code, stdout, stderr } = await bashRun(cwd, [".claude/hooks/validate-read.sh"], payload);
    if (code === 2) {
      return {
        block: true,
        reason: stderr.trim()
          .replace("Read with offset at its line and a limit that stops at the next heading", rangeHint)
          .replace("Read that range with offset and limit", "read only that range"),
      };
    }
    if (code === 0 && !stdout.trim() && !stderr.trim()) return;
  } catch {
    // Keep the legacy guard's warning-only behavior when it cannot run.
  }
  return { additionalContext: "Studio read guard could not run. Check Bash and the files in .claude/hooks and .claude/scripts; read large design documents by section." };
}

/** A default offset of one, without a positive limit, is still a whole read. */
export async function checkOffsetRead(cwd, file, offset, limit) {
  if ((Number.isInteger(offset) && offset > 1) || (Number.isInteger(limit) && limit > 0)) return;
  const path = studioReadPath(cwd, file);
  if (path) return checkWholeRead(cwd, path, "set offset and limit to read only that section");
}

async function antigravityRead(cwd, { toolCall }) {
  const { AbsolutePath, Path, StartLine, EndLine } = toolCall?.args ?? {};
  const file = toolCall?.name === "read_file" ? Path : toolCall?.name === "view_file" ? AbsolutePath : undefined;
  if (typeof file !== "string"
    || (Number.isInteger(StartLine) && StartLine > 0)
    || (Number.isInteger(EndLine) && EndLine > 0)) return { decision: "allow" };
  const path = studioReadPath(cwd, file);
  if (!path) return { decision: "allow" };
  const result = await checkWholeRead(cwd, path, "set StartLine and EndLine to read only that section");
  if (result?.block) return { decision: "deny", reason: result.reason };
  return result?.additionalContext ? { decision: "allow", reason: result.additionalContext } : { decision: "allow" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const cwd = process.cwd();
    switch (process.argv[2]) {
      case "artifact-check": {
        const [, , , mode, id] = process.argv;
        if (process.argv.length !== 5 || !(mode === "--path" && id === "minimal"
          || mode === "--phase" && /^[a-z]+(?:-[a-z]+)*$/.test(id))) {
          throw new Error("Usage: node tools/harness/ccgs.mjs artifact-check --path minimal | --phase <phase>");
        }
        const { code, stdout, stderr } = await bashRun(cwd, [".claude/scripts/artifact-check.sh", mode, id]);
        if (code !== 0 || !stdout.trim()) {
          throw new Error(`Artifact check failed: ${stderr.trim() || `exit ${code}`}`);
        }
        console.log(stdout.trimEnd());
        break;
      }
      case "antigravity-read": {
        const hookRoot = fileURLToPath(new URL("../../", import.meta.url));
        console.log(JSON.stringify(await antigravityRead(hookRoot, JSON.parse(readFileSync(0, "utf8")))));
        break;
      }
      default:
        throw new Error("Usage: node tools/harness/ccgs.mjs artifact-check | antigravity-read");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
