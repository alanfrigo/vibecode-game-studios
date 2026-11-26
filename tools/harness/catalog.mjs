import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const inlineShell = /^([ \t]*)!`([^`\r\n]+)`[ \t]*\r?$/gm;
const configCommand = /^bash "\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\/hooks\/yaml-helper\.sh" resolve_config --keys ([a-z0-9._]+(?:,[a-z0-9._]+)*)$/;
const fixedCommands = {
  'bash "${CLAUDE_SKILL_DIR}/../../scripts/story-status.sh"': [".claude/scripts/story-status.sh"],
  'ls production/sprints/ 2>/dev/null || echo "(no production/sprints/ directory yet)"':
    ["-c", 'ls production/sprints/ 2>/dev/null || echo "(no production/sprints/ directory yet)"'],
  "git log --oneline -30 2>/dev/null || true": ["-c", "git log --oneline -30 2>/dev/null || true"],
  "git tag --list --sort=-v:refname 2>/dev/null | head -5":
    ["-c", "git tag --list --sort=-v:refname 2>/dev/null | head -5"],
};

function readDefinition(root, file, name, requireDescription) {
  const source = readFileSync(resolve(root, file), "utf8").replace(/^\uFEFF/, "");
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (requireDescription && !front) throw new Error(`Missing frontmatter: ${file}`);
  const metadata = Object.fromEntries(Array.from(
    (front?.[1] ?? "").matchAll(/^([\w-]+):[ \t]*([^\r\n]*(?:\r?\n[ \t]+[^\r\n]+)*)/gm),
    ([, field, value]) => [field, value],
  ));
  const scalar = (value = "") => value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1).replace(/\\(["\\])/g, "$1")
    : value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1).replace(/''/g, "'") : value;
  const description = scalar(metadata.description);
  if (requireDescription && (!description || scalar(metadata.name) !== name)) {
    throw new Error(`Expected name ${name} and a description in ${file}`);
  }
  return { name, description, metadata, body: source.slice(front?.[0].length ?? 0).trim(), file };
}

/** Load the workflow, specialist and rule definitions from their canonical checkout. */
export function readCatalog(root) {
  const files = (folder) => {
    const directory = resolve(root, ".claude", folder);
    return existsSync(directory) ? readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name)) : [];
  };
  const skillFolder = ".claude/skills";
  const skills = files("skills").flatMap(entry => {
    const name = entry.name;
    const file = `${skillFolder}/${name}/SKILL.md`;
    return entry.isDirectory() && idPattern.test(name) && existsSync(resolve(root, file))
      ? [readDefinition(root, file, name, true)] : [];
  });
  const markdown = (folder, requireDescription) => files(folder).flatMap(entry => {
    const name = entry.name.slice(0, -3);
    return entry.isFile() && entry.name.endsWith(".md") && idPattern.test(name)
      ? [readDefinition(root, `.claude/${folder}/${entry.name}`, name, requireDescription)] : [];
  });
  return { skills, agents: markdown("agents", true), rules: markdown("rules", false) };
}

const gitBash = process.platform === "win32" && process.env.ProgramFiles
  ? resolve(process.env.ProgramFiles, "Git", "bin", "bash.exe")
  : undefined;
const bash = gitBash && existsSync(gitBash) ? gitBash : "bash";

/** Run canonical Bash helpers with argv and an optional JSON stdin stream. */
export function bashRun(root, args, input, timeout = 10_000) {
  const { promise, resolve: done, reject: fail } = Promise.withResolvers();
  const child = execFile(bash, args, { cwd: root, timeout, windowsHide: true }, (error, stdout, stderr) => {
    if (error && typeof error.code === "string") fail(error);
    else done({ code: error ? error.code ?? null : 0, stdout, stderr });
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  return promise;
}

function commandArgv(command) {
  const keys = configCommand.exec(command)?.[1];
  if (keys) return [".claude/hooks/yaml-helper.sh", "resolve_config", "--keys", keys];
  if (Object.hasOwn(fixedCommands, command)) return fixedCommands[command];
  throw new Error(`Unmapped skill bootstrap: ${command}`);
}

/** Load the source and resolve its reviewed dynamic directives in order. */
export async function loadSkill(root, name) {
  if (!idPattern.test(name)) throw new Error(`Invalid skill name: ${name}`);
  const definition = readDefinition(root, `.claude/skills/${name}/SKILL.md`, name, true);
  if (/^\s*```!\s*$/m.test(definition.body)) throw new Error(`Unmapped fenced bootstrap in ${definition.file}`);
  const commands = Array.from(definition.body.matchAll(inlineShell), ([, , command]) => command);
  // Validate every directive before executing the first process.
  const argvs = commands.map(commandArgv);
  const outputs = await Promise.all(argvs.map(async (argv, index) => {
    const { code, stdout, stderr } = await bashRun(root, argv);
    if (code !== 0) throw new Error(`Could not load ${name} input ${index + 1}: ${stderr.trim() || `exit ${code}`}`);
    return stdout.trimEnd();
  }));
  return { definition, outputs };
}

/** List the evaluated directives in canonical textual order for native skill wrappers. */
export async function skillInputs(root, name) {
  const { outputs } = await loadSkill(root, name);
  if (!outputs.length) return "No live inputs; follow the canonical workflow as written.";
  return outputs.map((output, index) => `## Live input ${index + 1}\n${output || "(empty output)"}`).join("\n\n");
}

const hostTool = {
  omp: "Use `task` with the exact specialist's registered name. Use `ask` for decisions; a timed-out form is not consent.",
  pi: "Use `ccgs_delegate` with the exact specialist name and one `tasks` item per independent assignment. Delegation is read-only unless the task names one optional repository-relative `artifact`: a new file in an existing directory under `design/`, `docs/`, `production/`, `tests/`, or `prototypes/`. Artifact handoff requires an active parent `write` tool and interactive parent confirmation naming the paths. Children have no shell, edit, nested delegation, or isolated worktree. If required access, confirmation, or isolation is unavailable, report the delegation BLOCKED.",
  codex: "Use the registered agent definitions and the Codex subagent tool. If the current mode has no question tool, ask in plain text and wait.",
  cursor: "Use the registered Cursor subagent with the exact specialist name. Use the native question tool where available.",
  opencode: "Use OpenCode's task tool with the specialist name and the question tool for decisions.",
  kiro: "Use Kiro's invoke_sub_agent tool with the exact specialist name. Use the native question tool where available.",
  antigravity: "Use invoke_subagent and the exact specialist name. If the role is not defined natively, define it with the corresponding canonical agent instructions before spawning it, if supported. Use ask_question for decisions.",
  portable: "Use the host's native specialist delegation and question tools if available. Read the corresponding .claude/agents/<name>.md for the role contract.",
};

const readSectionInstructions = "Read long documents in `design/`, `docs/architecture/`, and `production/session-state/` by section. Locate heading lines with native search or `rg -n '^#' -- <path>`; use a bounded native read when available. If the host lacks a ranged native read or hook, use `node tools/harness/read-section.mjs <path> --offset <line> --limit <lines>` from the workspace root, quoting workspace-relative paths as needed. A ranged read requires a limit and starts at a one-based line number. Use normal tool authorization; the helper does not enforce reads through other host tools.";
const artifactCheckInstructions = "Map `bash .claude/scripts/artifact-check.sh` to `node tools/harness/ccgs.mjs artifact-check` with the same `--path` or `--phase` and value, from the workspace root. Use that helper's output as the canonical artifact check; do not infer its results by inspecting files instead.";

/** Portable equivalents for canonical reads and the artifact checker. */
export function portableToolInstructions() {
  return [readSectionInstructions, artifactCheckInstructions];
}

/** Host tool bindings; they do not replace artifact, approval or review rules. */
export function skillInstruction(_root, name, host = "portable") {
  return [
    `Run the studio workflow /${name} from the project root. Read the applicable root and path instructions in CLAUDE.md and .claude/rules; keep their constraints.`,
    Object.hasOwn(hostTool, host) ? hostTool[host] : hostTool.portable,
    "Map Read/Glob/Grep/Write/Edit/Bash to native tools. Skill means load the corresponding studio skill or use the bridge's `print` command for its instructions; keep user-only handoffs user-only. Arguments are text, never shell commands; when a shell tool is required, supply exact trusted commands and retain the host's approvals.",
    ...portableToolInstructions(),
    "Preserve the canonical phases, modes, outputs and gate criteria. Never decide in place of an independent reviewer, simulate a worker, declare a missing check passed, or treat a cancelled/unanswered prompt as approval. If no question widget exists, ask in plain text, end the turn and wait. If an applicable gate cannot run, report it as NOT ASSESSED/BLOCKED as defined by that workflow; do not advance the stage or write its acceptance record.",
  ].join("\n\n");
}

/** Load a canonical skill, replace only known bootstrap lines and append inert user arguments. */
export async function renderSkill(root, name, args = "", host = "portable") {
  const { definition, outputs } = await loadSkill(root, name);
  let index = 0;
  const body = definition.body.replace(inlineShell, () => outputs[index++]);
  const tools = definition.metadata["allowed-tools"];
  return [
    skillInstruction(root, name, host),
    ...(tools ? [`Canonical tool boundary: ${tools}. Use only available host equivalents; this is not a permission grant.`] : []),
    body,
    ...(args ? [`Arguments supplied by the user: ${args}`] : []),
  ].join("\n\n");
}
