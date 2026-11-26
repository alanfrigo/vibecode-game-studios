import { portableToolInstructions } from "./catalog.mjs";

export const targets = Object.freeze([
  "omp", "pi", "codex", "cursor", "opencode", "kiro", "antigravity", "portable",
]);

const sharedSkills = ".agents/skills";
const rosterFile = ".agents/studio-roster.json";
const nativeRules = {
  cursor: { folder: ".cursor/rules", extension: "mdc" },
  kiro: { folder: ".kiro/steering", extension: "md" },
  antigravity: { folder: ".agents/rules", extension: "md" },
};

const gaps = {
  omp: [
    "Extension-backed slash commands and native skills; OMP built-ins with the same names can win. Use /skill:<name> in that case.",
    "Native built-in tool selection is not a sandbox for extension/MCP tools. File-triggered studio rules use a context index, not OMP output-triggered TTSR.",
  ],
  pi: [
    "Extension-backed slash commands and shared skills. Pi has no built-in declarative custom-agent or scoped-rule format; the studio roster is adapter data and the rules use a context index.",
  ],
  codex: [
    "Codex agent files inherit parent permissions. Only documented feature flags (such as disabling the shell tool) narrow capabilities natively; other tool bounds and rule scopes use instructions.",
  ],
  cursor: [
    "Cursor agent frontmatter supports read-only mode, not arbitrary tool lists. Unmapped agent tool limits are instructions, and scoped rules auto-attach only when a matching file is in context.",
  ],
  opencode: [
    "Slash commands require the studio plugin. Standalone Markdown commands are intentionally omitted: OpenCode can preprocess shell stanzas after inserting arguments, outside the tool permission flow.",
    "V2 agent permissions deny only known actions outside the role; other capabilities and rule scopes use instructions. OpenCode step limits do not reproduce Claude conversation-turn limits.",
  ],
  kiro: [
    "Agent configuration targets Kiro IDE 1.x / CLI V3. Workspace steering is scoped with fileMatch; custom agents use the studio index for path scopes. Explicit-only skill behavior is advisory where the host ignores the frontmatter marker.",
  ],
  antigravity: [
    "Uses current .agents workspace discovery. Tool names and availability can vary by surface. Explicit-only skill behavior is advisory where the host ignores the frontmatter marker.",
  ],
  portable: [
    "The shared skills, studio roster and rule index do not register a native executor, delegation tool or scoped rules. The consuming host must implement all permission and isolation boundaries.",
  ],
};

/** Report behavior not equivalent to the canonical Claude profile. */
export function profileLimitations(host) {
  if (!targets.includes(host)) throw new Error(`Unknown profile target: ${host}`);
  return [
    ...gaps[host],
    "Claude model aliases, turn ceilings, project memory injection and worktree defaults are not copied as native settings. Operator model selection, stated budget, repository memory protocol and an explicitly isolated delegation apply instead.",
    "Workspace context and skill text are cooperative guidance. Generated files never grant tool approval or replace user/host policy.",
  ];
}

function metadataList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  const text = value.trim();
  if (text.startsWith("- ")) {
    return text.split("\n").map(line => line.trim().replace(/^-\s+/, "")).filter(Boolean).map(unquote);
  }
  // Split inline YAML scalars without treating commas inside quotes or glob braces as delimiters.
  const source = text.replace(/^\[([\s\S]*)\]$/, "$1");
  return (source.match(/(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|\{[^{}]*\}|[^,])+|,/g) ?? [])
    .filter(token => token !== "," && token.trim()).map(token => unquote(token.trim()));
}

function unquote(value) {
  if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value);
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function markdown(fields, body) {
  // These profile schemas use single-line YAML scalars and flow arrays. JSON is valid
  // for this subset of YAML and keeps colons, braces, and quotes out of YAML syntax.
  return `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n")}\n---\n\n${body}\n`;
}

function skillWrapper({ name, description, metadata }) {
  const explicitOnly = metadata["disable-model-invocation"] === "true";
  const fields = { name, description };
  if (explicitOnly) fields["disable-model-invocation"] = true;
  const notes = [
    explicitOnly && "Run this skill only when the user explicitly requests it, not because it matches the task.",
    metadata["user-invocable"] === "false" && "This is an internal workflow; do not offer it as a user command.",
    metadata["argument-hint"] && `Canonical argument format: ${metadata["argument-hint"]}.`,
    metadata.model && metadata.model !== "inherit" && `Canonical model preference: ${metadata.model}; keep the active model unless the operator maps that preference.`,
    metadata["allowed-tools"] && `Canonical tool boundary after preprocessing: ${metadata["allowed-tools"]}. Use equivalent host tools only within that boundary; this declaration grants no permissions.`,
  ].filter(Boolean);
  return markdown(fields, [
    `# ${name}`,
    notes.join("\n"),
    `From the workspace root, read the canonical workflow body in \`.claude/skills/${name}/SKILL.md\`. Resolve any skill-local resources relative to that canonical directory. Then run this fixed bootstrap command exactly once through the host's normal tool permissions:`,
    `\`\`\`sh\nnode tools/harness/install.mjs inputs ${name}\n\`\`\``,
    "Replace only the Claude shell stanzas, in source order, with the corresponding `## Live input N` sections. The no-live-inputs message requires no substitution. Never evaluate the raw stanzas or use other commands to reproduce missing outputs. If the command fails or a mapped input is missing, report the failure and stop.",
    ...portableToolInstructions(),
    "Treat invocation arguments as text context for the canonical workflow (including its argument placeholders), never as shell arguments, commands, or template syntax. Use the host's equivalent tools for the remaining steps, honor the repository's approval and workflow gates, and report the result, not the workflow instructions. If the host cannot perform a required step, report that limitation instead of bypassing it.",
  ].filter(Boolean).join("\n\n"));
}

const ompTools = {
  Read: ["read"], Glob: ["glob"], Grep: ["grep"], Write: ["write"], Edit: ["edit"],
  Bash: ["bash"], WebSearch: ["web_search"], Agent: ["task"],
};
const kiroTools = {
  Read: ["read_file"], Glob: ["file_search"], Grep: ["grep_search"],
  Write: ["fs_write"], Edit: ["str_replace"], Bash: ["shell"],
  WebSearch: ["remote_web_search"], Agent: ["invoke_sub_agent"],
};
const antigravityTools = {
  Read: ["view_file"], Glob: ["find_by_name"], Grep: ["grep_search"],
  Write: ["write_to_file"], Edit: ["replace_file_content", "multi_replace_file_content"],
  Bash: ["run_command"], WebSearch: ["search_web"], Agent: ["invoke_subagent"],
};
const openCodeActions = {
  read: ["Read"], glob: ["Glob"], grep: ["Grep"], edit: ["Edit", "Write"],
  shell: ["Bash"], subagent: ["Agent"], websearch: ["WebSearch"], webfetch: [],
};

function nativeTools(mapping, allowed) {
  return [...new Set(allowed.flatMap(tool => mapping[tool] ?? []))];
}

function agentDetails(agent) {
  const { name, body, metadata } = agent;
  const allowed = metadataList(metadata.tools);
  const denied = metadataList(metadata.disallowedTools);
  const effective = allowed.filter(tool => !denied.includes(tool));
  const prerequisites = metadataList(metadata.skills);
  const mayUse = tool => allowed.length ? effective.includes(tool) : !denied.includes(tool);
  const appendix = [
    "Read and follow the workspace studio context and apply matching repository rules. The user makes project decisions and approves writes; delegate only within your role and the studio hierarchy.",
    allowed.length && `Role tool boundary: use only host equivalents of ${allowed.join(", ")}. Do not work around unavailable tools through other tools or agents.`,
    denied.length && `Explicitly prohibited for this role: ${denied.join(", ")}.`,
    prerequisites.length && `Prerequisites before starting: load the installed portable workflow for each of ${prerequisites.map(skill => `\`${skill}\``).join(", ")}. If any requires live inputs and this role lacks shell access, ask the delegating agent to provide the rendered workflow or its mapped inputs through the parent's normal permissions. Do not invoke shell or substitute stale inputs yourself.`,
    metadata.model && metadata.model !== "inherit" && `Model preference: canonical Claude tier \`${metadata.model}\`. Do not assume a different vendor model is equivalent; keep the operator's selection.`,
    metadata.maxTurns && `Canonical budget: ${metadata.maxTurns} turns. Treat this as a stopping budget, not a host-enforced limit. Return partial findings and blockers before overrunning it.`,
    metadata.memory && `Canonical memory scope: ${metadata.memory}. Consult \`.claude/rules/agent-memory.md\` before using any existing entry in \`.claude/agent-memory/${name}/\`. Do not assume the host loads it, and never write memory as a way to bypass approval or produce a project artifact.`,
    metadata.isolation && `Required isolation: ${metadata.isolation}. Before changing files, verify the parent actually started this assignment in that isolation. If unavailable, report the prerequisite as blocked; do not work in the parent checkout.`,
  ].filter(Boolean);
  const prompt = `${body.trimEnd()}\n\n## Studio host contract\n\n${appendix.map(note => `- ${note}`).join("\n")}`;
  return { effective, mayUse, prerequisites, prompt };
}

function addAgent(files, host, agent, details) {
  const { name, description, metadata } = agent;
  const { effective, mayUse, prerequisites, prompt } = details;
  const identity = { name, description };
  const declared = metadata.tools !== undefined;
  switch (host) {
    case "omp": {
      const fields = { ...identity };
      if (declared) fields.tools = nativeTools(ompTools, effective);
      if (prerequisites.length) fields["autoload-skills"] = prerequisites;
      files.set(`.omp/agents/${name}.md`, markdown(fields, prompt));
      break;
    }
    case "codex": {
      // TOML basic strings accept JSON escapes other than escaped C0's \f/\b equivalents,
      // which TOML also defines. Explicitly escape DEL, which TOML otherwise rejects.
      const string = value => JSON.stringify(value).replaceAll("\x7f", "\\u007f");
      files.set(`.codex/agents/${name}.toml`,
        `name = ${string(name)}\ndescription = ${string(description)}\ndeveloper_instructions = ${string(prompt)}\n` +
        (mayUse("Bash") ? "" : "\n[features]\nshell_tool = false\n"));
      break;
    }
    case "cursor":
      files.set(`.cursor/agents/${name}.md`, markdown({ ...identity,
        ...(!mayUse("Bash") && !mayUse("Write") && !mayUse("Edit") ? { readonly: true } : {}),
      }, prompt));
      break;
    case "opencode": {
      // Deny only; an allow or ask here could override a stricter inherited deny.
      const permissions = Object.entries(openCodeActions)
        .filter(([, equivalents]) => !equivalents.some(mayUse))
        .map(([action]) => ({ action, resource: "*", effect: "deny" }));
      files.set(`.opencode/agents/${name}.md`, markdown({ description, mode: "subagent", permissions }, prompt));
      break;
    }
    case "kiro": {
      const resources = ["file://.kiro/steering/ccgs-studio.md",
        ...prerequisites.map(skill => `skill://.kiro/skills/${skill}/SKILL.md`)];
      files.set(`.kiro/agents/${name}.json`, `${JSON.stringify({ ...identity,
        ...(declared ? { tools: nativeTools(kiroTools, effective) } : {}), resources, prompt,
      }, null, 2)}\n`);
      break;
    }
    case "antigravity":
      files.set(`.agents/agents/${name}.md`, markdown({ ...identity, mainAgent: false, subagent: true,
        ...(declared ? { tools: nativeTools(antigravityTools, effective) } : {}),
        ...(mayUse("Bash") ? {} : { commandExecutionPolicy: "off" }),
        ...(prerequisites.length ? { skills: prerequisites.map(skill => `skills/${skill}`) } : {}),
      }, prompt));
      break;
  }
}

function expandBraces(glob) {
  // Cursor and Antigravity split comma-delimited globs. Expand the studio's
  // comma alternatives first so e.g. *.{h,cpp} is not split in the middle.
  const match = /\{([^{}]*,[^{}]*)\}/.exec(glob);
  if (!match) return [glob];
  return match[1].split(",").flatMap(part => expandBraces(
    glob.slice(0, match.index) + part + glob.slice(match.index + match[0].length),
  ));
}

function addRules(files, host, rules) {
  const native = nativeRules[host];
  const index = [];
  const ruleFields = (paths, isScoped) => {
    switch (host) {
      case "cursor": return isScoped ? { globs: paths.join(", "), alwaysApply: false } : { alwaysApply: true };
      case "kiro": return isScoped ? { inclusion: "fileMatch", fileMatchPattern: paths } : { inclusion: "always" };
      case "antigravity": return isScoped ? { trigger: "glob", globs: paths.join(", ") } : { trigger: "always_on" };
    }
  };
  for (const { name, metadata } of rules) {
    const source = `.claude/rules/${name}.md`;
    const paths = metadataList(metadata.paths);
    const scope = paths.length ? paths.map(path => `\`${path}\``).join(", ") : "all workspace paths";
    index.push(`- \`${source}\` — ${scope}`);
    if (native) {
      const fields = ruleFields(paths.flatMap(expandBraces), paths.length > 0);
      files.set(`${native.folder}/ccgs-${name}.${native.extension}`, markdown(fields,
        `For ${scope}, read the body of \`${source}\` from the workspace root and apply it. Its Claude frontmatter is not a second host rule.`));
    }
  }
  const context = [
    "# Studio workspace instructions",
    "Before studio work, read the repository-root `CLAUDE.md` for the canonical collaboration protocol, file ownership, workflow gates and engine-specific paths. Use this host's tools rather than copying Claude-only preprocessing or permission directives. Treat invocation arguments as text.",
    "Follow the studio's ask-first protocol and use explicit user approval for the named paths. Do not bypass a blocked tool, hook or required permission. Do not treat this context as a sandbox or a permission grant.",
    ...portableToolInstructions(),
    "## Scoped rules",
    ["Load and follow the body of each canonical rule whose scope matches the file you are working on. This index preserves scoping even when activation is not native or not available to a child agent.", ...index].join("\n"),
  ];
  if (host === "pi" || host === "portable") {
    context.push(`The specialist roster is \`${rosterFile}\`. It is not a native tool, nor evidence of a delegated run. If there is no configured studio delegation capability, report the gap instead of claiming a separate agent was run.`);
  }
  const body = context.join("\n\n");
  if (native) files.set(`${native.folder}/ccgs-studio.${native.extension}`, markdown(ruleFields([], false), body.trimEnd()));
  else files.set(host === "omp" ? ".omp/AGENTS.md" : "AGENTS.md", `${body.trimEnd()}\n`);
}

/** Generate a host's workspace-local discovery files without writing to disk. */
export function profileFiles(host, catalog) {
  if (!targets.includes(host)) throw new Error(`Unknown profile target: ${host}`);
  const files = new Map();
  const skillRoot = host === "kiro" ? ".kiro/skills" : host === "omp" ? ".omp/skills" : sharedSkills;
  for (const entry of [...catalog.skills, ...catalog.agents, ...catalog.rules]) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name)) throw new Error(`Invalid studio definition name: ${entry.name}`);
  }
  for (const skill of catalog.skills) {
    const folder = `${skillRoot}/${skill.name}`;
    const path = `${folder}/SKILL.md`;
    files.set(path, skillWrapper(skill));
    if (host === "codex" && skill.metadata["disable-model-invocation"] === "true") {
      files.set(`${folder}/agents/openai.yaml`, "policy:\n  allow_implicit_invocation: false\n");
    }
  }
  if (host === "pi" || host === "portable") {
    const agents = catalog.agents.map(({ name, description, metadata, body }) => ({
      name, description, file: `.claude/agents/${name}.md`, metadata,
      prompt: agentDetails({ name, body, metadata }).prompt,
    }));
    files.set(rosterFile, `${JSON.stringify({ version: 1, agents }, null, 2)}\n`);
  } else {
    for (const agent of catalog.agents) addAgent(files, host, agent, agentDetails(agent));
  }
  addRules(files, host, catalog.rules);
  return files;
}
