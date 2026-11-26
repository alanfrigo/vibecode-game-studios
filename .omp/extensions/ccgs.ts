import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkWholeRead, studioReadPath } from "../../tools/harness/ccgs.mjs";
import { readCatalog, renderSkill } from "../../tools/harness/catalog.mjs";
import { runHooks, toolHooks, toolPayloads } from "../../tools/harness/hooks.mjs";

const lineChunk = "(?:[Ll]?[1-9]\\d*(?:(?:-|\\.\\.)(?:[Ll]?[1-9]\\d*)?|\\+[1-9]\\d*)?|-[1-9]\\d*)";
const rangeSuffix = new RegExp(`(?::raw)?:${lineChunk}(?:,:?${lineChunk})*(?::raw)?$`);

/** Run the existing read hook for an OMP direct local file read. */
export async function readGuardDecision(cwd: string, input: string) {
  let path = input.trim();
  if (path.startsWith("file://")) {
    try { path = fileURLToPath(path); } catch { return; }
  } else if (/^[a-z][a-z\d+.-]*:\/\//i.test(path)) {
    return;
  }
  if (/^~[/\\]/.test(path)) path = resolve(homedir(), path.slice(2));
  const scopedPath = studioReadPath(cwd, path);
  if (!scopedPath) return;
  path = scopedPath;

  const ranged = rangeSuffix.test(path);
  const raw = path.endsWith(":raw");
  // OMP gives a literal existing filename priority over interpreting any selector.
  if ((ranged || raw) && !existsSync(resolve(cwd, path))) {
    if (ranged) return;
    path = path.slice(0, -":raw".length);
  }

  return checkWholeRead(cwd, path, "use an OMP path range such as :20-39 that stops before the next heading");
}

/** Register the full studio catalog and bridge OMP's native tool and lifecycle events. */
export default function ccgs(pi: ExtensionAPI) {
  for (const { name, description, metadata } of readCatalog(fileURLToPath(new URL("../../", import.meta.url))).skills) {
    // Legacy aliases collide with built-in commands. They remain loadable as skills.
    if (metadata["user-invocable"] === "false" || ["help", "settings", "changelog"].includes(name)) continue;
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        const content = await renderSkill(ctx.cwd, name, args, "omp");
        pi.sendMessage({ customType: "ccgs-skill", content, display: false }, { triggerTurn: true });
      },
    });
  }
  const enabled = (cwd: string) => existsSync(resolve(cwd, ".claude/settings.json"));
  const lifecycle = async (cwd: string, event: string, session_id: string, extra = {}) => {
    if (!enabled(cwd)) return;
    const result = await runHooks(cwd, event, { session_id, ...extra });
    for (const warning of result.warnings ?? []) console.warn(`[ccgs] ${warning}`);
    if (result.context) {
      pi.sendMessage({ customType: "ccgs-session", content: result.context, display: false });
    }
  };
  pi.on("session_start", (_event, ctx) => lifecycle(ctx.cwd, "SessionStart", ctx.sessionManager.getSessionId()));
  pi.on("session_before_compact", (_event, ctx) => lifecycle(ctx.cwd, "PreCompact", ctx.sessionManager.getSessionId()));
  pi.on("session_compact", (_event, ctx) => lifecycle(ctx.cwd, "SessionStart", ctx.sessionManager.getSessionId(), { source: "compact" }));
  pi.on("session_stop", (_event, ctx) => lifecycle(ctx.cwd, "Stop", ctx.sessionManager.getSessionId()));
  pi.on("tool_approval_requested", (_event, ctx) =>
    lifecycle(ctx.cwd, "Notification", ctx.sessionManager.getSessionId(), { notification_type: "permission_prompt" }));
  pi.on("before_subagent_spawn", (event, ctx) =>
    lifecycle(ctx.cwd, "SubagentStart", ctx.sessionManager.getSessionId(), { agent_type: event.agent }));

  pi.on("tool_call", async (event, ctx) => {
    const read = event.toolName === "read" && typeof event.input.path === "string" ? event.input.path : undefined;
    const payloads = toolPayloads(event.toolName, event.input, {
      sessionId: ctx.sessionManager.getSessionId(), agentName: ctx.agent.kind === "sub" ? ctx.agent.name : undefined,
    });
    const result = enabled(ctx.cwd) ? await toolHooks(ctx.cwd, "PreToolUse", payloads, { permissionsOnly: read !== undefined }) : undefined;
    if (result?.denial) return { block: true, reason: result.denial };
    const decision = read === undefined ? undefined : await readGuardDecision(ctx.cwd, read);
    if (decision) return decision;
    if (result?.notes) return { additionalContext: result.notes };
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || !enabled(ctx.cwd) || !["edit", "write"].includes(event.toolName)) return;
    const payloads = toolPayloads(event.toolName, event.input, {
      sessionId: ctx.sessionManager.getSessionId(), agentName: ctx.agent.kind === "sub" ? ctx.agent.name : undefined,
    });
    const { notes } = await toolHooks(ctx.cwd, "PostToolUse", payloads);
    if (notes) return { additionalContext: notes };
  });
}
