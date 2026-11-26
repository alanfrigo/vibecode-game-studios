import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { existsSync, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkOffsetRead } from "../../tools/harness/ccgs.mjs";
import { readCatalog, renderSkill } from "../../tools/harness/catalog.mjs";
import { runHooks, toolHooks, toolPayloads } from "../../tools/harness/hooks.mjs";

function piLocalPath(input: string) {
  let file = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32" && !file.includes("\\")) {
    file = file.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/i, "$1:");
  }
  if (file === "~") file = homedir();
  else if (file.startsWith("~/") || (process.platform === "win32" && file.startsWith("~\\"))) {
    file = resolve(homedir(), file.slice(2));
  }
  if (file.startsWith("file://")) {
    try { file = fileURLToPath(file); } catch { return; }
  }
  return file;
}

/** Apply the studio's size gate using Pi's own path and range syntax. */
export async function piReadDecision(cwd: string, input: { path: string; offset?: number; limit?: number }) {
  const file = piLocalPath(input.path);
  if (file) return checkOffsetRead(cwd, file, input.offset, input.limit);
}

const artifactRoots = ["design", "docs", "production", "tests", "prototypes"];
const artifactControls = [
  "session-state", "session-logs", "control-manifest.md",
  "agents.override.md", "agents.md", "claude.md", "gemini.md", "project.yaml", "project.local.yaml",
];
const deviceName = /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:[ .]|$)/i;

type Identity = Pick<BigIntStats, "dev" | "ino">;

type PiArtifact = {
  root: string;
  absolute: string;
  relative: string;
  key: string;
  directories: { path: string; identity: Identity }[];
};

const sameFile = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
const pathKey = (path: string) => path.normalize("NFC").toLowerCase();
const samePath = (a: string, b: string) => process.platform === "win32"
  ? a.toLowerCase() === b.toLowerCase()
  : a === b;

async function artifactDirectory(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory() || !samePath(path, await realpath(path))) {
    throw new Error("Artifact directories must be real directories, not links or junctions.");
  }
  return entry;
}

async function artifactEntry(artifact: PiArtifact) {
  for (const { path, identity } of artifact.directories) {
    if (!sameFile(identity, await artifactDirectory(path))) {
      throw new Error("An artifact directory changed after the path was selected.");
    }
  }
  let entry;
  try {
    entry = await lstat(artifact.absolute, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isFile() || entry.nlink !== 1n || !samePath(artifact.absolute, await realpath(artifact.absolute))) {
    throw new Error("The artifact must be a regular file with one filesystem link.");
  }
  return entry;
}

/** Resolve one new studio artifact; never create directories or follow links within the project. */
export async function planPiArtifact(cwd: string, input: string): Promise<PiArtifact> {
  const parts = input.split(/[/\\]/);
  if (parts.length < 2 || !artifactRoots.includes(parts[0]) || parts.some(part =>
    !part || part !== part.trim() || part.startsWith(".") || part.endsWith(".") ||
    /[<>:"|?*~\p{Cc}\p{Cf}\p{Cs}]/u.test(part) || deviceName.test(part) || artifactControls.includes(pathKey(part))
  )) {
    throw new Error("Use a visible project-relative file under design/, docs/, production/, tests/, or prototypes/, not a studio control path.");
  }
  if (!(await lstat(cwd)).isDirectory()) throw new Error("The project root must be a real directory.");
  const root = await realpath(cwd);
  const relative = parts.join("/");
  const directories: PiArtifact["directories"] = [];
  let path = root;
  for (const part of ["", ...parts.slice(0, -1)]) {
    path = join(path, part);
    directories.push({ path, identity: await artifactDirectory(path) });
  }
  const artifact = { root, absolute: join(root, ...parts), relative, key: pathKey(relative), directories };
  if (await artifactEntry(artifact)) throw new Error("The artifact already exists; only new files are allowed.");
  return artifact;
}

/** Exclusively create the selected file, checking the opened inode against its approved path. */
export async function writePiArtifact(artifact: PiArtifact, content: string, checkPermission?: () => void): Promise<Identity> {
  if (await artifactEntry(artifact)) throw new Error("The artifact already exists; only new files are allowed.");
  checkPermission?.();
  // The exclusive open protects even a file created between the path check and open.
  const file = await open(artifact.absolute, "wx");
  try {
    const identity = await file.stat({ bigint: true });
    const verify = async () => {
      const entry = await artifactEntry(artifact);
      if (!entry || !sameFile(entry, identity)) throw new Error("The opened file no longer matches the approved artifact path.");
    };
    await verify();
    checkPermission?.();
    await file.writeFile(content, "utf8");
    await verify();
    return identity;
  } finally {
    await file.close();
  }
}

async function piArtifactStatus(artifact: PiArtifact, written?: Identity) {
  const entry = await artifactEntry(artifact);
  const replaced = entry && written && !sameFile(entry, written);
  return `Artifact ${artifact.relative}: exists=${entry ? "yes" : "no"}, written=${written ? "yes" : "no"}${replaced ? " (current file is not the file written)" : ""}.`;
}

/** Register the studio workflows, independent reviewers and lifecycle hooks. */
export default async function ccgs(pi: ExtensionAPI) {
  const { skills, agents } = readCatalog(fileURLToPath(new URL("../../", import.meta.url)));
  for (const { name, description, metadata } of skills) {
    if (metadata["user-invocable"] === "false" || ["help", "settings", "changelog"].includes(name)) continue;
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        const content = await renderSkill(ctx.cwd, name, args, "pi");
        pi.sendMessage({ customType: "ccgs-skill", content, display: false }, { triggerTurn: true });
      },
    });
  }
  const enabled = (cwd: string) => existsSync(resolve(cwd, ".claude/settings.json"));
  const lifecycle = async (cwd: string, event: string, session_id: string, extra = {}) => {
    if (!enabled(cwd)) return;
    const result = await runHooks(cwd, event, { session_id, ...extra });
    for (const warning of result.warnings ?? []) console.warn(`[ccgs] ${warning}`);
    if (result.context) pi.sendMessage({ customType: "ccgs-session", content: result.context, display: false });
  };
  pi.on("session_start", (_event, ctx) => lifecycle(ctx.cwd, "SessionStart", ctx.sessionManager.getSessionId()));
  pi.on("session_before_compact", (_event, ctx) => lifecycle(ctx.cwd, "PreCompact", ctx.sessionManager.getSessionId()));
  pi.on("session_compact", (_event, ctx) => lifecycle(ctx.cwd, "SessionStart", ctx.sessionManager.getSessionId(), { source: "compact" }));
  pi.on("agent_end", (_event, ctx) => lifecycle(ctx.cwd, "Stop", ctx.sessionManager.getSessionId()));
  pi.on("tool_call", async (event, ctx) => {
    const path = typeof event.input.path === "string" ? piLocalPath(event.input.path) : undefined;
    const input = path === undefined ? event.input : { ...event.input, path };
    const payloads = toolPayloads(event.toolName, input, { sessionId: ctx.sessionManager.getSessionId() });
    if (enabled(ctx.cwd)) {
      const { denial, notes } = await toolHooks(ctx.cwd, "PreToolUse", payloads, { permissionsOnly: event.toolName === "read" });
      if (denial) return { block: true, reason: denial };
      if (notes) ctx.hasUI ? ctx.ui.notify(notes, "warning") : console.warn(notes);
    }
    if (event.toolName !== "read" || typeof event.input.path !== "string") return;
    const result = await piReadDecision(ctx.cwd, {
      path: event.input.path,
      offset: typeof event.input.offset === "number" ? event.input.offset : undefined,
      limit: typeof event.input.limit === "number" ? event.input.limit : undefined,
    });
    if (result?.block) return { block: true, reason: result.reason };
    if (result?.additionalContext) {
      ctx.hasUI ? ctx.ui.notify(result.additionalContext, "warning") : console.warn(result.additionalContext);
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || !enabled(ctx.cwd) || !["edit", "write"].includes(event.toolName)) return;
    const payloads = toolPayloads(event.toolName, event.input, { sessionId: ctx.sessionManager.getSessionId() });
    const { notes } = await toolHooks(ctx.cwd, "PostToolUse", payloads);
    if (notes) return { content: [...event.content, { type: "text", text: notes }] };
  });

  if (!agents.length) return;
  // Resolve Pi-bundled packages only inside Pi; portable Node guard tests do not install the host SDK.
  const { Type } = await import("typebox");
  const { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager } = await import("@earendil-works/pi-coding-agent");
  const artifactToolName = "ccgs_write_artifact";
  const artifactParameters = Type.Object({ content: Type.String({ minLength: 1 }) }, { additionalProperties: false });
  pi.registerTool({
    name: "ccgs_delegate",
    label: "Studio specialists",
    executionMode: "sequential",
    description: "Run independent CCGS specialists in parallel. Read-only by default; each task may name one new studio artifact for interactive approval. No edit, shell, nested delegation, or worktree isolation.",
    parameters: Type.Object({
      tasks: Type.Array(Type.Object({
        agent: Type.String(),
        assignment: Type.String(),
        artifact: Type.Optional(Type.String({ description: "One new project-relative artifact file in an existing studio directory. Omit for a read-only task." })),
      }, { additionalProperties: false }), { minItems: 1, maxItems: 4 }),
    }),
    async execute(_id, { tasks }, signal, _update, ctx) {
      const roster = readCatalog(ctx.cwd).agents;
      const model = ctx.model;
      const blocked = (agent: string, reason: string) => `${agent}: BLOCKED — ${reason}`;
      const plans = await Promise.all(tasks.map(async task => {
        const { agent, artifact } = task;
        const specialist = roster.find(candidate => candidate.name === agent);
        if (!specialist) return { ...task, error: "no such studio specialist." };
        if (specialist.metadata.isolation) return { ...task, error: "required isolation is unavailable; Pi delegation cannot create a worktree." };
        if (!model || signal?.aborted) return { ...task, error: "no active model or delegation cancelled." };
        if (artifact === undefined) return { ...task, specialist };
        if (!pi.getActiveTools().includes("write") || !ctx.hasUI) {
          return { ...task, error: "artifact writes require an active parent write tool and interactive approval." };
        }
        if (!enabled(ctx.cwd)) return { ...task, error: "studio write checks are not configured." };
        if ((specialist.metadata.tools && !/\bWrite\b/.test(specialist.metadata.tools)) ||
            /\bWrite\b/.test(specialist.metadata.disallowedTools ?? "")) {
          return { ...task, error: "the specialist is not allowed to write." };
        }
        try {
          return { ...task, specialist, target: await planPiArtifact(ctx.cwd, artifact) };
        } catch (error) {
          return { ...task, error: String(error) };
        }
      }));
      const pathCounts = new Map<string, number>();
      for (const { target } of plans) {
        if (target) pathCounts.set(target.key, (pathCounts.get(target.key) ?? 0) + 1);
      }
      const requested = plans.flatMap(({ agent, target }) => target && pathCounts.get(target.key) === 1
        ? [`${target.absolute} (${agent})`]
        : []);
      let confirmed = false;
      if (requested.length && !signal?.aborted) {
        try {
          confirmed = await ctx.ui.confirm(
            "Allow specialist artifact creation?",
            `Create only these new files (no edits to existing files):\n${requested.join("\n")}`,
            { signal },
          ) === true;
        } catch { /* An unavailable or cancelled dialog is not approval. */ }
      }

      const agentDir = getAgentDir();
      const session_id = ctx.sessionManager.getSessionId();
      const responses = await Promise.all(plans.map(async ({ agent, assignment, artifact, error, specialist, target }) => {
        if (error || !model || !specialist) {
          const result = blocked(agent, error ?? "no active model.");
          return artifact === undefined ? result : `${result}\nArtifact request ${JSON.stringify(artifact)}: not written.`;
        }
        if (target) {
          let reason: string | undefined;
          if (pathCounts.get(target.key) !== 1) reason = "each task must have a distinct artifact path.";
          else if (!confirmed) reason = "artifact creation was not approved.";
          else if (!pi.getActiveTools().includes("write")) reason = "parent write tool is no longer active.";
          else if (signal?.aborted) reason = "delegation cancelled.";
          if (reason) {
            const status = await piArtifactStatus(target).catch(() => `Artifact ${target.relative}: exists=unverified, written=no.`);
            return `${blocked(agent, reason)}\n${status}`;
          }
        }
        if (signal?.aborted) return blocked(agent, "delegation cancelled.");

        let written: Identity | undefined;
        const writeNotes: string[] = [];
        const artifactTool: ToolDefinition<typeof artifactParameters> | undefined = target && {
          name: artifactToolName,
          label: "Create approved artifact",
          description: `Create ${target.relative} once with the supplied complete content. No other path can be written.`,
          parameters: artifactParameters,
          executionMode: "sequential",
          async execute(_id, { content }, toolSignal) {
            const checkPermission = () => {
              signal?.throwIfAborted();
              toolSignal?.throwIfAborted();
              if (!pi.getActiveTools().includes("write")) throw new Error("Parent write tool is no longer active.");
              if (!enabled(target.root)) throw new Error("Studio write checks are no longer configured.");
            };
            checkPermission();
            if (written) throw new Error("The approved artifact was already written.");
            const payloads = toolPayloads("write", { path: target.absolute, content }, { sessionId: session_id, agentName: agent });
            const pre = await toolHooks(target.root, "PreToolUse", payloads);
            if (pre.notes) writeNotes.push(pre.notes);
            if (pre.denial) {
              writeNotes.push(pre.denial);
              throw new Error(pre.denial);
            }
            written = await writePiArtifact(target, content, checkPermission);
            const post = await toolHooks(target.root, "PostToolUse", payloads);
            if (post.notes) writeNotes.push(post.notes);
            const text = [`Created ${target.relative}.`, pre.notes, post.notes].filter(Boolean).join("\n\n");
            return { content: [{ type: "text", text }], details: {} };
          },
        };

        const run = async () => {
          const audit = enabled(ctx.cwd);
          if (audit) await runHooks(ctx.cwd, "SubagentStart", { session_id, agent_type: agent });
          try {
            const scope = target
              ? `The parent approved creating only ${target.relative}. Use ${artifactToolName} with complete content when ready.`
              : "This is an independent read-only assignment.";
            const resourceLoader = new DefaultResourceLoader({
              cwd: ctx.cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true,
              appendSystemPromptOverride: base => [...base, specialist.body, scope,
                "Do not claim to have written files or run unavailable tools. Return a blocked verdict when the task requires unavailable capabilities."],
              extensionFactories: [extension => {
                extension.on("tool_call", async (event, child) => {
                  if (event.toolName !== "read" || typeof event.input.path !== "string") return;
                  const path = piLocalPath(event.input.path);
                  if (path && enabled(child.cwd)) {
                    const check = await toolHooks(child.cwd, "PreToolUse", toolPayloads("read", { path }), { permissionsOnly: true });
                    if (check.denial) return { block: true, reason: check.denial };
                  }
                  const check = await piReadDecision(child.cwd, { path: event.input.path, offset: Number(event.input.offset), limit: Number(event.input.limit) });
                  if (check?.block) return { block: true, reason: check.reason };
                });
              }],
            });
            await resourceLoader.reload();
            if (signal?.aborted) return blocked(agent, "delegation cancelled.");
            const active = pi.getActiveTools();
            const tools = ["read", "grep", "find", "ls"].filter(tool => active.includes(tool));
            if (artifactTool) tools.push(artifactToolName);
            const { session } = await createAgentSession({
              cwd: ctx.cwd, agentDir, model, resourceLoader, sessionManager: SessionManager.inMemory(ctx.cwd),
              tools, customTools: artifactTool ? [artifactTool] : [],
            });
            const abort = () => { void session.abort(); };
            signal?.addEventListener("abort", abort, { once: true });
            try {
              if (signal?.aborted) return blocked(agent, "delegation cancelled.");
              if (!session.modelRuntime.hasConfiguredAuth(model.provider)) {
                return blocked(agent, "the child has no configured credentials for the active model; parent-only authentication is not inherited.");
              }
              await session.bindExtensions({});
              if (signal?.aborted) return blocked(agent, "delegation cancelled.");
              await session.prompt(`Handle this assignment independently. Assignment:\n\n${assignment}`, { expandPromptTemplates: false });
              const answer = session.messages.findLast(message => message.role === "assistant");
              if (!answer || answer.role !== "assistant" || answer.stopReason === "error" || answer.stopReason === "aborted") {
                return blocked(agent, "specialist produced no usable result.");
              }
              const text = answer.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
              return text ? `## ${agent}\n${text}` : blocked(agent, "empty specialist response.");
            } finally {
              signal?.removeEventListener("abort", abort);
              session.dispose();
            }
          } finally {
            if (audit) await runHooks(ctx.cwd, "SubagentStop", { session_id, agent_type: agent });
          }
        };
        const result = await run().catch(error => blocked(agent, `specialist session failed: ${String(error)}`));
        if (!target) return result;
        const status = await piArtifactStatus(target, written).catch(error =>
          `Artifact ${target.relative}: exists=unverified, written=${written ? "yes" : "no"} (${String(error)}).`);
        return [status, ...writeNotes, result].join("\n\n");
      }));
      return { content: [{ type: "text", text: responses.join("\n\n") }], details: {} };
    },
  });
}
