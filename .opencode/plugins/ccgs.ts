import type { Plugin } from "@opencode/plugin";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { checkOffsetRead } from "../../tools/harness/ccgs.mjs";
import { readCatalog, renderSkill } from "../../tools/harness/catalog.mjs";
import { runHooks, toolHooks, toolPayloads } from "../../tools/harness/hooks.mjs";

/** Enforce the studio's scoped-read policy before OpenCode runs a read. */
export async function guardOpenCodeRead(
  cwd: string,
  event: { tool: string; input: unknown },
): Promise<void> {
  if (event.tool !== "read" || typeof event.input !== "object" || event.input === null) return;

  const input = event.input as Record<string, unknown>;
  // The native read schema uses path; the V2 migration example uses filePath.
  const path = typeof input.path === "string" ? input.path : input.filePath;
  if (typeof path !== "string" || !path) return;
  const offset = typeof input.offset === "number" ? input.offset : undefined;
  const limit = typeof input.limit === "number" ? input.limit : undefined;
  const result = await checkOffsetRead(cwd, path, offset, limit).catch((error: unknown) => {
    console.warn("[ccgs.studio] Studio read guard could not run:", error);
    return undefined;
  });

  if (!result) return;
  if ("block" in result) throw new Error(result.reason);
  if ("additionalContext" in result) console.warn(`[ccgs.studio] ${result.additionalContext}`);
}

export default {
  id: "ccgs.studio",
  async setup(ctx) {
    const root = ctx.location.directory;
    const { skills } = readCatalog(root);
    await ctx.command.transform((editor) => {
      for (const { name, description, metadata } of skills) {
        if (metadata["user-invocable"] === "false" || ["help", "settings", "changelog"].includes(name)) continue;
        editor.add({
          name, description,
          execute: async ({ sessionID, prompt, delivery }) => {
            const text = await renderSkill(root, name, prompt.text, "opencode");
            await ctx.session.prompt({ ...prompt, sessionID, text, delivery });
          },
        });
      }
    });
    const enabled = existsSync(resolve(root, ".claude/settings.json"));
    await ctx.tool.hook("execute.before", async (event) => {
      if (enabled && event.input && typeof event.input === "object") {
        const payloads = toolPayloads(event.tool, event.input, { sessionId: event.sessionID });
        const { denial, notes } = await toolHooks(root, "PreToolUse", payloads, { permissionsOnly: event.tool === "read" });
        if (denial) throw new Error(denial);
        if (notes) console.warn(`[ccgs.studio] ${notes}`);
      }
      await guardOpenCodeRead(root, event);
    });
    if (!enabled) return;
    await ctx.tool.hook("execute.after", async (event) => {
      if (event.status !== "completed" || !["edit", "write"].includes(event.tool)
        || !event.input || typeof event.input !== "object") return;
      const { notes } = await toolHooks(root, "PostToolUse", toolPayloads(event.tool, event.input, { sessionId: event.sessionID }));
      if (notes) console.warn(`[ccgs.studio] ${notes}`);
    });
    const startup = new Map<string, Promise<{ context?: string; warnings?: string[] }>>();
    await ctx.session.hook("context", async (event) => {
      const id = event.sessionID;
      let pending = startup.get(id);
      if (!pending) {
        pending = runHooks(root, "SessionStart", { session_id: id });
        startup.set(id, pending);
        if (startup.size > 64) startup.delete(startup.keys().next().value!);
      }
      const result = await pending;
      for (const warning of result.warnings ?? []) console.warn(`[ccgs.studio] ${warning}`);
      if (result.context) event.system.push({ type: "text", text: result.context });
    });
    await ctx.session.hook("compaction", async (event) => {
      const id = event.sessionID;
      await runHooks(root, "PreCompact", { session_id: id });
      startup.delete(id);
    });
  },
} satisfies Parameters<typeof Plugin.define>[0];
