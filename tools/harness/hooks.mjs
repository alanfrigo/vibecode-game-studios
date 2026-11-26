import { lstat, readFile, realpath } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { bashRun } from "./catalog.mjs";

const matcherField = new Map([
  ["SessionStart", "source"],
  ["PreToolUse", "tool_name"],
  ["PostToolUse", "tool_name"],
  ["Notification", "notification_type"],
  ["PreCompact", "trigger"],
  ["SubagentStart", "agent_type"],
  ["SubagentStop", "agent_type"],
]);
const exitTwoBlocks = new Set(["PreToolUse", "PreCompact", "Stop", "SubagentStop"]);
const decisionBlocks = new Set(["PreToolUse", "Stop", "SubagentStop"]);
const fileDenyPatterns = new Set(["**/.env*", "**/*.uasset", "**/*.umap"]);
const hookInvocation = /^bash "\$CLAUDE_PROJECT_DIR\/\.claude\/hooks\/([a-zA-Z0-9][a-zA-Z0-9_-]*\.sh)"$/;
const polyglotPrefix = 'echo `# <#` >/dev/null; ';
const polyglotSuffix = /; exit \$\? #> ; (?:echo '[^'\r\n]*'; )?exit 0$/;

function registeredScript(hook) {
  if (hook?.type !== "command" || typeof hook.command !== "string") return undefined;
  let invocation = hook.command;
  if (invocation.startsWith(polyglotPrefix)) {
    invocation = invocation.slice(polyglotPrefix.length).replace(polyglotSuffix, "");
  }
  return hookInvocation.exec(invocation)?.[1];
}

// Match only the stock wildcard language: '*' spans any number of characters.
// A literal trailing ' *' also matches the command with no arguments at all.
function commandMatches(pattern, command) {
  const parts = pattern.split("*");
  if (parts.length === 1) return command === pattern;
  const prefix = parts[0];
  const suffix = parts.at(-1);
  if (pattern.endsWith(" *") && command === pattern.slice(0, -2)) return true;
  if (prefix.length + suffix.length > command.length ||
      !command.startsWith(prefix) || !command.endsWith(suffix)) return false;
  let index = prefix.length;
  const end = command.length - suffix.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i];
    index = command.indexOf(part, index);
    if (index === -1 || index + part.length > end) return false;
    index += part.length;
  }
  return true;
}

function shellFormUncertain(command) {
  // Deliberately not a shell parser: no expansion, quoting, alias resolution,
  // unwrapping interpreters/wrappers, or splitting compound commands.
  return /[\t\r\n;|&$`\\<>"'()[\]{}?!*#]| {2}/.test(command) ||
    /^(?:env|command|builtin|exec|xargs|time|nice|nohup|sh|bash|zsh|ksh|fish|pwsh|powershell)(?:\.exe)?(?:\s|$)|^[^\s]*[/.=]/i.test(command);
}

function fileMatch(pattern, path) {
  const windows = process.platform === "win32" || /^[a-z]:[/\\]|^\\\\/i.test(path);
  const normalized = (windows ? win32 : posix).normalize(path);
  const uncertain = /(?:^|[/\\])\.\.(?:[/\\]|$)|[\x00-\x1f]|^~(?:[/\\]|$)|[*?]/.test(path) ||
    (!windows && path.includes("\\")) ||
    (windows && /^(?:[a-z]:(?![/\\])|[/\\]{2}[?.][/\\])|(?<!^[a-z]):|[ .](?:[/\\]|$)/i.test(path));
  // The supported globs all describe a final component, at any depth.
  const leaf = (windows ? win32 : posix).basename(normalized);
  const name = windows ? leaf.toLowerCase() : leaf;
  return { matched: commandMatches(pattern.slice(3), name), uncertain };
}

function applyDenyRules(rules, payload, reasons, warnings) {
  if (!Array.isArray(rules)) {
    if (rules !== undefined) warnings.push("Portable permissions: invalid .claude/settings.json deny list.");
    return;
  }
  const { tool_name: tool, tool_input: input } = payload;
  const shell = tool === "Bash" || tool === "PowerShell";
  const file = tool === "Read" || tool === "Edit";
  let uncertain = false;
  for (const rule of rules) {
    if (rule === tool) {
      reasons.push(`Denied by .claude/settings.json: ${rule}`);
      continue;
    }
    if (typeof rule !== "string" || !rule.startsWith(`${tool}(`)) continue;
    const pattern = rule.slice(tool.length + 1, -1);
    if (!rule.endsWith(")") || (!shell && !file) ||
        (shell && (!pattern || /[?\[\]()\\]/.test(pattern))) ||
        (file && !fileDenyPatterns.has(pattern))) {
      warnings.push(`Portable permissions cannot evaluate the configured deny rule ${rule}. Retain the host's permission checks.`);
      continue;
    }
    let matched = false;
    if (shell && typeof input?.command === "string" && input.command.trim()) {
      const command = input.command.trim();
      matched = tool === "PowerShell"
        ? commandMatches(pattern.toLowerCase(), command.toLowerCase())
        : commandMatches(pattern, command);
      uncertain ||= shellFormUncertain(command);
    } else if (file && typeof input?.file_path === "string" && input.file_path) {
      const result = fileMatch(pattern, input.file_path);
      matched = result.matched;
      uncertain ||= result.uncertain;
    } else {
      uncertain = true;
    }
    if (matched) {
      reasons.push(`Denied by .claude/settings.json: ${rule}`);
      return;
    }
  }
  if (uncertain) warnings.push(`Portable permissions only match direct ${tool} deny rules; this input may need native permission checks.`);
}

/**
 * Run the repository's registered hooks without taking over host permissions.
 * Pass native absolute paths or paths relative to root (not a tool-specific
 * cwd). Git Bash resolves paths from root, including Windows drive paths.
 * Supply real session_id and agent_type for logging, and a Claude JSONL
 * agent_transcript_path for the artifact validator. A native transcript in a
 * different format is not equivalent and must be omitted, not fabricated.
 */
export async function runHooks(root, event, payload = {}, { permissionsOnly = false } = {}) {
  const reasons = [];
  const context = [];
  const warnings = [];
  let settings;
  let projectPath;
  try {
    projectPath = await realpath(root);
    settings = JSON.parse((await readFile(join(root, ".claude", "settings.json"), "utf8")).replace(/^\uFEFF/, ""));
    if (settings === null || typeof settings !== "object" || Array.isArray(settings)) throw new Error("expected a JSON object");
  } catch (error) {
    return { warnings: [`Could not load .claude/settings.json for ${event}: ${error.message}`] };
  }

  if (event === "PreToolUse") applyDenyRules(settings.permissions?.deny, payload, reasons, warnings);
  const hookGroups = !permissionsOnly && settings.hooks && Object.hasOwn(settings.hooks, event)
    ? settings.hooks[event] : [];
  const matchValue = payload[matcherField.get(event)];
  const input = JSON.stringify({ ...payload, cwd: root, hook_event_name: event });
  if (!Array.isArray(hookGroups)) warnings.push(`Invalid hook groups in .claude/settings.json for ${event}.`);
  for (const group of Array.isArray(hookGroups) ? hookGroups : []) {
    try {
      const matcher = group?.matcher;
      if (matcher != null && typeof matcher !== "string") throw new Error("expected a regex string");
      if (matcher && matcher !== "*" && !new RegExp(matcher).test(matchValue ?? "")) continue;
      if (!Array.isArray(group?.hooks)) throw new Error("expected a hooks list");
    } catch (error) {
      warnings.push(`Invalid hook group in .claude/settings.json for ${event}: ${error.message}`);
      continue;
    }
    for (const hook of group.hooks) {
      const name = registeredScript(hook);
      if (!name) {
        warnings.push(`Skipped unsupported ${event} hook: portable hooks only run registered .claude/hooks/*.sh scripts.`);
        continue;
      }
      if (name === "validate-agent-artifact.sh" && payload.agent_type && !payload.agent_transcript_path) {
        warnings.push("Subagent artifact validation requires a Claude-format agent transcript; no transcript path was supplied.");
      }
      const script = `.claude/hooks/${name}`;
      try {
        const path = join(projectPath, script);
        if (await realpath(path) !== path || !(await lstat(path)).isFile()) {
          throw new Error("expected a regular script inside the repository's .claude/hooks directory");
        }
        if (hook.timeout != null && !(Number.isFinite(hook.timeout) && hook.timeout > 0)) throw new Error("invalid timeout");
        const timeout = hook.timeout == null ? undefined : hook.timeout * 1_000;
        // Await async registrations to collect errors without a background
        // transport; they still have no power to block the host action.
        const { code, stdout, stderr } = await bashRun(root, [script], input, timeout);
        const text = stdout.trim();
        const diagnostic = stderr.trim();
        if (code === 2) {
          const message = diagnostic || `${name} exited with code 2.`;
          if (!hook.async && exitTwoBlocks.has(event)) reasons.push(message);
          else if (event === "PostToolUse") context.push(message);
          else warnings.push(message);
        } else if (code !== 0) {
          warnings.push(`${name} failed (exit ${code})${diagnostic || text ? `: ${diagnostic || text}` : "."}`);
        } else if (text) {
          let output;
          try { output = JSON.parse(text); } catch { /* SessionStart also accepts plain text. */ }
          if (!output || typeof output !== "object" || Array.isArray(output)) {
            if (event === "SessionStart") context.push(text);
            continue;
          }
          const specific = output.hookSpecificOutput;
          if (typeof output.systemMessage === "string" && output.systemMessage) warnings.push(output.systemMessage);
          if (typeof specific?.additionalContext === "string" && specific.additionalContext) context.push(specific.additionalContext);
          if (!hook.async) {
            if (event === "PreToolUse" && specific?.permissionDecision === "deny") {
              reasons.push(specific.permissionDecisionReason || `${name} denied the tool call.`);
            } else if (decisionBlocks.has(event) && output.decision === "block") {
              reasons.push(output.reason || `${name} blocked ${event}.`);
            } else if (event === "Stop" && output.continue === false) {
              reasons.push(output.stopReason || `${name} stopped processing.`);
            }
          }
        }
      } catch (error) {
        warnings.push(`${name} could not run for ${event}: ${error.message}`);
      }
    }
  }
  return {
    ...(reasons.length ? { block: true, reason: reasons.join("\n\n") } : {}),
    ...(context.length ? { context: context.join("\n\n") } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** Adapt tool calls whose path/content or shell argv is actually available. */
export function toolPayloads(name, input, { sessionId, agentName } = {}) {
  const base = { session_id: sessionId, agent_type: agentName };
  if (name === "bash" && typeof input.command === "string") {
    return [{ ...base, tool_name: "Bash", tool_input: { command: input.command } }];
  }
  const path = input.path ?? input.filePath ?? input.file_path;
  if (name === "read" && typeof path === "string") {
    return [{ ...base, tool_name: "Read", tool_input: { file_path: path, offset: input.offset, limit: input.limit } }];
  }
  if (name === "write" && typeof path === "string" && typeof input.content === "string") {
    return [{ ...base, tool_name: "Write", tool_input: { file_path: path, content: input.content } }];
  }
  if (name !== "edit") return [];
  if (typeof path === "string") {
    const edit = Array.isArray(input.edits) && input.edits.length === 1 ? input.edits[0] : input;
    return [{ ...base, tool_name: "Edit", tool_input: {
      file_path: path, old_string: edit?.oldText ?? edit?.oldString, new_string: edit?.newText ?? edit?.newString,
      replace_all: input.replaceAll,
    } }];
  }
  if (typeof input.input === "string") {
    // OMP hashline patches expose the target path but not a single old/new replacement.
    return Array.from(input.input.matchAll(/^\[(.+)#[0-9A-F]{4}\]\r?$/gm), ([, file_path]) =>
      ({ ...base, tool_name: "Edit", tool_input: { file_path } }));
  }
  return [];
}

/** Collect advisory and blocking decisions for one host tool invocation. */
export async function toolHooks(root, event, payloads, options) {
  const results = await Promise.all(payloads.map(payload => runHooks(root, event, payload, options)));
  return {
    denial: results.flatMap(result => result.block ? [result.reason] : []).join("\n\n"),
    notes: results.flatMap(result => [...(result.warnings ?? []), ...(result.context ? [result.context] : [])]).join("\n\n"),
  };
}
