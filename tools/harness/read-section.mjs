import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { studioReadPath } from "./ccgs.mjs";
import { runHooks } from "./hooks.mjs";

const usage = "Usage: node tools/harness/read-section.mjs <path> --offset <line> --limit <lines>";
const maxLines = 1_000;
const maxBytes = 64 * 1024;

function positiveInteger(value) {
  const result = /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(result) ? result : 0;
}

async function readSection(root, path, offset, limit) {
  root = await realpath(root);
  if (isAbsolute(path) || /[:\\\x00-\x1f]|(?:^|\/)\.\.(?:\/|$)/.test(path) || !studioReadPath(root, path)) {
    throw new Error("Use a project-relative path under design/, docs/architecture/ or production/session-state/.");
  }
  const file = await realpath(resolve(root, path));
  if (!studioReadPath(root, file) || !(await stat(file)).isFile()) {
    throw new Error("The path must resolve to a regular file within the studio read scope.");
  }
  for (const name of new Set([resolve(root, path), file])) {
    const review = await runHooks(root, "PreToolUse", {
      tool_name: "Read", tool_input: { file_path: name, offset, limit },
    }, { permissionsOnly: true });
    if (review.block || review.warnings) throw new Error(review.reason ?? review.warnings.join("\n"));
  }

  let line = 1;
  let bytes = 0;
  const end = offset + limit - 1;
  const output = [];
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    let start = 0;
    while (line < offset && start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      if (newline === -1) break;
      start = newline + 1;
      line++;
    }
    if (line < offset || start === chunk.length) continue;
    let cursor = start;
    while (cursor < chunk.length && line <= end) {
      const newline = chunk.indexOf("\n", cursor);
      if (newline === -1) {
        cursor = chunk.length;
      } else {
        cursor = newline + 1;
        line++;
      }
    }
    const part = chunk.slice(start, cursor);
    bytes += Buffer.byteLength(part);
    if (bytes > maxBytes) throw new Error("Section exceeds 64 KiB; request a smaller range.");
    output.push(part);
    if (line > end) break;
  }
  return output.join("");
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
  } else {
    const [path, offsetFlag, start, limitFlag, count] = args;
    const offset = positiveInteger(start);
    const limit = positiveInteger(count);
    if (args.length !== 5 || offsetFlag !== "--offset" || limitFlag !== "--limit" || !offset || !limit ||
        limit > maxLines || offset > Number.MAX_SAFE_INTEGER - limit) {
      throw new Error(`${usage}\nOffset starts at 1; limit must be between 1 and ${maxLines}.`);
    }
    process.stdout.write(await readSection(process.cwd(), path, offset, limit));
  }
} catch (error) {
  console.error(`read-section: ${error.message}`);
  process.exitCode = 1;
}
