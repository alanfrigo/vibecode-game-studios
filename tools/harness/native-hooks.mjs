import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runHooks } from "./hooks.mjs";

const bridge = "tools/harness/native-hooks.mjs";
const codexTool = "^(Bash|apply_patch)$";
const kiroWrite = "^(fs_write|str_replace)$";
const registrations = {
  // https://developers.openai.com/codex/hooks
  codex: {
    path: ".codex/hooks.json",
    hooks: { SessionStart: null, PreToolUse: codexTool, PostToolUse: "^apply_patch$", PreCompact: null,
      SubagentStart: null, SubagentStop: null, Stop: null },
    gaps: ["Codex must trust the project and each hook; native hook coverage is not a sandbox.",
      "No direct ranged read; shell commands are not interpreted as reads.",
      "Canonical apply_patch adds have exact pre-write content. Updates are post-write only; delete and remote-environment patch operations are not checked as writes.",
      "The canonical Bash event does not identify the underlying shell; PowerShell-specific rules are not inferred.",
      "Subagent lifecycle logging is available; native transcripts do not support Claude artifact validation. No permission/idle notifications."],
  },
  // https://cursor.com/docs/hooks
  cursor: {
    path: ".cursor/hooks.json",
    hooks: { sessionStart: null, preToolUse: "^(Shell|Write)$", afterFileEdit: null, preCompact: null,
      subagentStart: null, subagentStop: null, stop: null },
    gaps: ["No direct ranged read guard; the file-read hook does not indicate a reliable requested range.",
      "Shell events do not identify the underlying shell. Pre-write checks require exact content or a literal replacement; afterFileEdit gives written paths but has no advisory response field.",
      "Pre-tool advisory messages are logged via stderr; Cursor does not enforce preToolUse 'ask' as an override of native permissions.",
      "Cursor may also import .claude hooks by default, which can duplicate hooks. Review Agents > Third-Party Imports if both are active.",
      "Subagent lifecycle logging is available; native transcripts do not support Claude artifact validation. No permission/idle notifications."],
  },
  // https://kiro.dev/docs/hooks/types/
  kiro: {
    path: ".kiro/hooks/ccgs.json",
    hooks: { SessionStart: null, PreToolUse: "^(execute_bash|execute_pwsh|fs_write|str_replace)$",
      PostToolUse: kiroWrite, PreCompact: null, SubagentStop: null, Stop: null },
    gaps: ["Standalone v1 hooks require a current IDE or CLI V3; compaction needs CLI 3.1+ and SubagentStop is CLI V3 only.",
      "No direct ranged read guard. Pre-write checks require populated fs_write or str_replace arguments; post-write checks require a structured path, which some IDE releases omit.",
      "Advisory stdout visibility varies by Kiro release and event. No subagent start or permission/idle notification bridge; native transcripts do not support Claude artifact validation."],
  },
  // https://antigravity.google/docs/hooks
  antigravity: {
    path: ".agents/hooks.json",
    hooks: { PreToolUse: null, PostToolUse: null },
    gaps: ["Ranged view_file/read_file guard retains its checked-in registration. The additional bridge checks shell, exact whole writes, and supported literal edits; ranged/multi-replace and append are post-write only.",
      "Post-write advisories go to stderr because PostToolUse has no advisory response field.",
      "SessionStart/Stop are not registered in the shared config: older Antigravity CLI releases can disable all hooks when either is configured. No compaction, notification or subagent lifecycle registrations."],
  },
};

/** Report which native hook file/events are used and what the bridge cannot cover. */
export function nativeCapabilities(host) {
  if (!Object.hasOwn(registrations, host)) return;
  const { path, hooks, gaps } = registrations[host];
  return { path, events: Object.keys(hooks), gaps: [...gaps] };
}

/** Build project-local hook configuration; Antigravity's registration is checked in. */
export function nativeFiles(host) {
  const files = new Map();
  if (!Object.hasOwn(registrations, host) || host === "antigravity") return files;
  const { path, hooks } = registrations[host];
  const entries = Object.entries(hooks);
  const command = `node ${bridge} ${host}`;
  const match = matcher => matcher ? { matcher } : {};
  let config;
  if (host === "codex") {
    // Codex launches hook commands in the session cwd, which may be a subdirectory.
    const handler = { type: "command", command: `node "$(git rev-parse --show-toplevel)/${bridge}" codex`, timeout: 45 };
    config = { hooks: Object.fromEntries(entries.map(([event, matcher]) => [event, [{ ...match(matcher), hooks: [handler] }]])) };
  } else if (host === "cursor") {
    config = { version: 1, hooks: Object.fromEntries(entries.map(([event, matcher]) => [event, [{ command, ...match(matcher), timeout: 45 }]])) };
  } else {
    config = { version: "v1", hooks: entries.map(([trigger, matcher]) => ({
      name: `ccgs-${trigger}`, trigger, ...match(matcher), action: { type: "command", command }, timeout: 45,
    })) };
  }
  files.set(path, `${JSON.stringify(config, null, 2)}\n`);
  return files;
}

const lifecycle = new Map(["SessionStart", "PreCompact", "SubagentStart", "SubagentStop", "Stop"]
  .map(event => [event.toLowerCase(), event]));
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function filePath(root, cwd, path) {
  if (typeof path !== "string" || path.length === 0) return;
  // The legacy helper resolves from root. Rebase paths only when the native
  // call has a different working directory; retain native absolute paths.
  return !isAbsolute(path) && typeof cwd === "string" && isAbsolute(cwd) && resolve(cwd) !== resolve(root)
    ? `${cwd}/${path}` : path;
}

function tool(tool_name, tool_input) {
  return { tool_name, tool_input };
}

function shell(name, command) {
  return typeof command === "string" && tool(name, { command });
}

function write(file_path, content, post) {
  return file_path && (post || typeof content === "string") && tool("Write", post ? { file_path } : { file_path, content });
}

function edit(file_path, old_string, new_string, post, replace_all) {
  if (!file_path) return;
  if (post) return tool("Edit", { file_path });
  if (typeof old_string === "string" && old_string && typeof new_string === "string") {
    return tool("Edit", { file_path, old_string, new_string, ...(typeof replace_all === "boolean" ? { replace_all } : {}) });
  }
}

// Match the canonical local apply_patch wire format. Do not guess resulting
// content for Update: Codex resolves hunks with its own context/fuzzy matching.
function codexPatch(root, cwd, command, post) {
  if (typeof command !== "string") return [];
  const lines = command.trim().split(/\r?\n/);
  if (lines.shift()?.trim() !== "*** Begin Patch" || lines.pop()?.trim() !== "*** End Patch") return [];
  const edits = [];
  const skipped = new Set();
  const pathsSeen = new Set();
  for (let i = 0; i < lines.length;) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(lines[i++].trim());
    if (!header) return [];
    const [, kind, path] = header;
    let target = filePath(root, cwd, path);
    if (kind === "Add") {
      let content = "";
      while (lines[i]?.startsWith("+")) content += `${lines[i++].slice(1)}\n`;
      if (pathsSeen.has(target)) skipped.add(target);
      edits.push(write(target, content, post));
    } else if (kind === "Update") {
      const move = /^\*\*\* Move to: (.+)$/.exec(lines[i]?.trimEnd() ?? "");
      if (move) {
        skipped.add(target);
        target = filePath(root, cwd, move[1]);
        i++;
      }
      while (i < lines.length && /^(?:[ +\-]|@@(?: |$)|\*\*\* End of File$|$)/.test(lines[i])) i++;
      skipped.add(target);
      if (post) edits.push(edit(target, undefined, undefined, true));
    } else {
      skipped.add(target);
    }
    pathsSeen.add(target);
  }
  return post ? edits : edits.filter(call => !skipped.has(call.tool_input.file_path));
}

function nativeEvent(host, input, explicitEvent) {
  const name = explicitEvent ?? input.hook_event_name ?? (host === "antigravity" && input.toolCall ? "PreToolUse" : "");
  switch (name.toLowerCase()) {
    case "pretooluse":
    case "beforeshellexecution": return "PreToolUse";
    case "posttooluse":
    case "afterfileedit": return "PostToolUse";
    case "agentspawn": return host === "kiro" ? "SessionStart" : undefined;
    default: return lifecycle.get(name.toLowerCase());
  }
}

function nativeTools(root, host, event, input) {
  const post = event === "PostToolUse";
  const { tool_name: name, tool_input: args = {}, cwd } = input;
  switch (host) {
    case "codex":
      return name === "apply_patch" ? codexPatch(root, cwd, args?.command, post)
        : [!post && name === "Bash" && shell("Bash", args?.command)];
    case "cursor": {
      if (input.hook_event_name === "beforeShellExecution") return [shell("Bash", input.command)];
      if (input.hook_event_name === "afterFileEdit") return [edit(filePath(root, cwd, input.file_path), undefined, undefined, true)];
      if (name === "Shell") return [!post && shell("Bash", args?.command)];
      if (name !== "Write") return [];
      const path = filePath(root, cwd, args?.file_path);
      return [post || typeof args?.old_string === "string"
        ? edit(path, args?.old_string, args?.new_string, post, args?.replace_all) : write(path, args?.content, post)];
    }
    case "kiro": {
      if (name === "execute_bash" || name === "execute_pwsh") {
        return [!post && shell(name === "execute_pwsh" ? "PowerShell" : "Bash", args?.command)];
      }
      const path = filePath(root, cwd, args?.path);
      if (name === "fs_write") return [write(path, args?.text, post)];
      if (name === "str_replace") return [edit(path, args?.oldStr, args?.newStr, post)];
      return [];
    }
    case "antigravity": {
      const { name: nativeName, args: a } = input.toolCall ?? {};
      if (!a || (post && input.error)) return [];
      const path = value => filePath(root, root, value);
      if (nativeName === "run_command") return [!post && shell("Bash", a.CommandLine)];
      if (!post && (nativeName === "view_file" || nativeName === "read_file")) {
        const file_path = path(nativeName === "view_file" ? a.AbsolutePath : a.Path);
        if (!file_path) return [];
        const { StartLine, EndLine } = a;
        const range = {
          ...(positiveInteger(StartLine) ? { offset: StartLine } : {}),
          ...(positiveInteger(EndLine) ? { limit: Math.max(1, EndLine - (positiveInteger(StartLine) ? StartLine : 1) + 1) } : {}),
        };
        return [tool("Read", { file_path, ...range })];
      }
      if (nativeName === "write_to_file" || nativeName === "write_file") {
        return [(!a.Append || post) && write(path(nativeName === "write_file" ? a.Path : a.TargetFile),
          nativeName === "write_file" ? a.Content : a.CodeContent, post)];
      }
      if (nativeName === "edit_file") return [edit(path(a.Path), a.Target, a.Replacement, post)];
      if (post && (nativeName === "replace_file_content" || nativeName === "multi_replace_file_content")) {
        return [edit(path(a.TargetFile), undefined, undefined, true)];
      }
      return [];
    }
  }
  return [];
}

function hookResult(host, event, { reason, context, warnings }) {
  const advisory = [...context, ...warnings].join("\n\n");
  if (host === "codex") {
    const inner = {};
    const output = warnings.length ? { systemMessage: warnings.join("\n\n") } : {};
    if (context.length && ["SessionStart", "PreToolUse", "PostToolUse", "SubagentStart"].includes(event)) {
      inner.additionalContext = context.join("\n\n");
    } else if (advisory) output.systemMessage = advisory;
    if (reason && event === "PreToolUse") Object.assign(inner, { permissionDecision: "deny", permissionDecisionReason: reason });
    if (reason && ["PreCompact", "SessionStart"].includes(event)) Object.assign(output, { continue: false, stopReason: reason });
    if (reason && ["Stop", "SubagentStop"].includes(event)) Object.assign(output, { decision: "block", reason });
    if (Object.keys(inner).length) output.hookSpecificOutput = { hookEventName: event, ...inner };
    return { output, code: 0 };
  }
  if (host === "cursor") {
    if (["PreToolUse", "SubagentStart"].includes(event)) {
      if (reason) return { output: { permission: "deny", user_message: reason, ...(event === "PreToolUse" ? { agent_message: reason } : {}) }, code: 0, stderr: advisory };
      // preToolUse accepts ask without granting any approval. subagentStart
      // treats ask as deny; allow is only this hook's vote not to veto a spawn.
      return { output: { permission: event === "PreToolUse" ? "ask" : "allow" }, code: 0, stderr: advisory };
    }
    if (reason && ["Stop", "SubagentStop"].includes(event)) return { output: { followup_message: reason }, code: 0, stderr: advisory };
    if (event === "SessionStart" && advisory) return { output: { additional_context: advisory }, code: 0 };
    if (event === "PreCompact" && (reason || advisory)) return { output: { user_message: [reason, advisory].filter(Boolean).join("\n\n") }, code: 0 };
    return { output: {}, code: 0, stderr: advisory };
  }
  if (host === "kiro") {
    if (reason && ["PreToolUse", "PreCompact"].includes(event)) return { code: 2, stderr: reason };
    if (reason && ["Stop", "SubagentStop"].includes(event)) return { output: { decision: "block", reason }, code: 0, stderr: advisory };
    return { output: advisory || undefined, code: 0, stderr: reason };
  }
  if (event === "PreToolUse") return { output: reason ? { decision: "deny", reason }
    : { decision: "allow", ...(advisory ? { reason: advisory } : {}) }, code: 0 };
  if (event === "Stop") return { output: reason ? { decision: "continue", reason } : { decision: "stop" }, code: 0, stderr: advisory };
  if (event === "SessionStart" && advisory) return { output: { injectSteps: [{ systemMessage: { systemMessage: advisory } }] }, code: 0, stderr: reason };
  return { output: {}, code: 0, stderr: advisory || reason };
}

/** Translate a native hook payload into the shared runner and return its native process response. */
export async function nativeDecision(root, host, input, explicitEvent) {
  if (!Object.hasOwn(registrations, host)) throw new Error(`Unknown native hook host: ${host}`);
  const event = nativeEvent(host, input, explicitEvent);
  const { session_id, agent_id, agent_type, source, trigger, stop_hook_active } = input;
  // Transcript parsers are host-specific; do not pass native transcript paths
  // as Claude subagent transcripts or invent a subagent identity to log.
  const payload = {
    session_id: host === "antigravity" ? input.conversationId : session_id ?? (host === "cursor" ? input.conversation_id : undefined),
    agent_id: host === "cursor" ? input.subagent_id : agent_id,
    agent_type: host === "cursor" ? input.subagent_type : host === "kiro" ? input.agent_name : agent_type,
    source, trigger, stop_hook_active,
  };
  const calls = event === "PreToolUse" || event === "PostToolUse" ? nativeTools(root, host, event, input) : event ? [{}] : [];
  const reasons = [];
  const context = [];
  const warnings = [];
  for (const call of calls) {
    if (!call) continue;
    const result = await runHooks(root, event, { ...payload, ...call });
    if (result.block) reasons.push(result.reason);
    if (result.context) context.push(result.context);
    if (result.warnings) warnings.push(...result.warnings);
  }
  return hookResult(host, event, { reason: reasons.join("\n\n"), context, warnings });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const input = JSON.parse(readFileSync(0, "utf8").replace(/^\uFEFF/, ""));
    const { output, code, stderr } = await nativeDecision(root, process.argv[2], input, process.argv[3]);
    if (output !== undefined) console.log(typeof output === "string" ? output : JSON.stringify(output));
    if (stderr) console.error(stderr);
    process.exitCode = code;
  } catch (error) {
    console.error(`CCGS native hook: ${error.message}`);
    process.exitCode = 1;
  }
}
