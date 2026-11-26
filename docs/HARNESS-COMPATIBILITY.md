# Coding harness compatibility

`.claude/skills/`, `.claude/agents/`, `.claude/rules/` and `.claude/settings.json`
remain canonical. The same workflow catalog, engine table, helpers, project
settings, gates, and artifact locations apply in every profile. Claude Code
continues to use those files directly and does not need the installer.

## Install or update

From the repository root, use Node.js 22.18 or newer, Git, Bash (Git Bash on
Windows), and Python 3. Run the wizard, choose your host and confirm the
project-local plan. Then start or restart the host from the same directory.

```sh
node tools/harness/install.mjs
```

For scripts and CI, use the explicit profile commands instead:

```sh
node tools/harness/install.mjs doctor <host>
node tools/harness/install.mjs install <host>
```

`doctor` lists what would be generated and limitations; it does not run the
host. Rerun `install` after changing the canonical catalog or pulling an
update. The installer checks all projected paths before writing. It refuses
to replace unowned or edited files; keep your existing file and merge the
relevant settings yourself if there is a conflict. Ownership hashes are in
`.ccgs-harness/`; retain this directory for local updates. Do not hand-edit
profile output or commit it as a second source of truth. No global install,
authentication, package download, or trust changes are performed.

The `next-step` skill is generated from the canonical catalog like any other.
When upgrading a checkout with the old standalone `.agents/skills/next-step`
or `.kiro/skills/next-step` wrapper, update the checkout first. If a customized
copy remains at the same path, save it outside the discovery directory before
retrying; the installer will not overwrite it.

| Profile | Entry and installation | Specialists and rules |
|---------|------------------------|-----------------------|
| `claude-code` | `/start`; wizard makes no changes | Native `.claude/` catalog, settings and hooks |
| `omp` | `/start`, `/dev-story`, etc. through the project extension; `/skill:<name>` for a host command collision | `.omp/agents/`, `.omp/skills/`, `.omp/AGENTS.md`; delegate via `task` |
| `pi` | Trust the project to load the extension; `/start` or `/skill:start` | `.agents/skills/`, roster and rule index; `ccgs_delegate` runs independent reviewers and can hand off one approved new artifact per reviewer |
| `codex` | `$start` or `/skills`; trust repo hooks separately in `/hooks` | `.codex/agents/*.toml`, `.agents/skills/`, `AGENTS.md` |
| `cursor` | `/start` via `.agents/skills/`; trust the workspace | `.cursor/agents/`, `.cursor/rules/`; disable third-party imports for this workspace/profile if Claude hooks or skills are also being imported |
| `opencode` | `/start` via the OpenCode 2 project plugin, or select the shared skill. Native plugin not for OpenCode 1. | `.opencode/agents/`, `.agents/skills/`, `AGENTS.md` |
| `kiro` | `/start` in the current IDE or CLI V3 | `.kiro/skills/`, `.kiro/agents/`, `.kiro/steering/` |
| `antigravity` | `/start` via `.agents/skills/`; approve the specific bootstrap command if prompted | `.agents/agents/`, `.agents/rules/`; use the native subagent function |
| `portable` | Select `start` from `.agents/skills/` in any compatible client | Agent roster and rule index, not a native executor or sandbox |

Use the recommended command's equivalent invocation in your host. For example,
`/gate-check` means `$gate-check` in Codex. The three legacy aliases `help`,
`settings`, and `changelog` remain accessible as skills where host command names
are reserved; prefer the canonical `next-step`, `project-settings`, and
`write-changelog`. Native discovery does not imply successful execution when a
host, model, tool, or permission required by a workflow is unavailable.

## Bootstrap and workflow behavior

`tools/harness/catalog.mjs` resolves the canonical live input stanzas using
reviewed, read-only commands. User arguments never enter those commands. If an
unrecognized stanza appears, the bridge stops and names it. Installable skill
wrappers can read the canonical body and run `install.mjs inputs <skill>` under
normal host permissions, instead of expecting Claude's shell preprocessing.
`install.mjs print <host> <skill>` emits the rendered instructions for an
explicit manual invocation. Do not use it to work around a host permission
failure or run untrusted generated text as a shell script.

In local tests, Codex on native Windows discovered the catalog but its sandbox
prevented Git Bash from running. If that happens, run the [Linux Codex CLI
in WSL](https://learn.chatgpt.com/docs/windows/wsl) with the repo and Node.js,
Git, Bash and Python installed there. Verify that the required hooks and
bootstrap are available in that session before proceeding.
If a command is still denied, keep the gate blocked rather than raising sandbox
permissions. Antigravity headless mode needs session-specific approvals for
the fixed commands it actually needs; it does not prompt.

Where a decision widget is absent, ask in chat and wait. A missing independent
review, required build, approval, or evidence does not count as a pass.

In Pi, omitting `artifact` from a `ccgs_delegate` task keeps it read-only. To
delegate a new artifact, include its project-relative path in `artifact`. The
parent needs an active write tool and an interactive session to confirm the
exact path. The worker cannot overwrite an existing file, run shell commands,
edit, nest delegation, or supply an isolated worktree. Run gates that require
any of those capabilities in a host that supports them.

### Read design documents by section

Codex, Cursor, Kiro and portable clients can use the repository's bounded
reader when a direct range-aware read tool or hook is missing. Find the
heading's line using the host's search, then run from the project root:

```sh
node tools/harness/read-section.mjs design/gdd/combat.md --offset 31 --limit 55
```

This command needs Node.js, not Bash. It only reads regular workspace files
under `design/`, `docs/architecture/` and `production/session-state/`, respects
the supported studio read deny rules, and accepts at most 1,000 lines and
64 KiB per call. It does not intercept or block alternative read tools.

## Hook coverage and enforcement

The bridge dispatches existing `.claude/hooks/*.sh` scripts without evaluating
command strings from settings or granting permission to a call. It converts
supported direct shell and file deny rules; wrappers, alternate shell execution
surfaces and files changed outside an observed tool are not an enforcement
boundary. Keep the host's own policy active. When a write can be represented
only as a structured patch, post-write file checks may still run, but pre-write
content comparisons require exact content or a supported literal replacement.

| Profile | Hook mapping | Limits |
|---------|--------------|--------|
| OMP | Native shell, write/edit payloads and scoped read; startup/recovery, compaction, stop, permission notices and subagent-start logging | Hashline paths can be checked before edits, but not all post-edit content can be reconstructed. No Claude subagent artifact transcript. |
| Pi | Native shell, write/edit payloads and scoped read; startup/recovery, compaction, stop, reviewer start/stop audit | Multi-edit content comparison is incomplete; no Claude transcript-equivalent or permission notification. |
| OpenCode 2 | Native command and tool hooks, scoped read, startup context and compaction | Hook context is not a Claude Stop or subagent artifact event; some advisory output goes to the server log. |
| Codex, Cursor, Kiro | Project hook files map shell gates, supported write/edit events, and available lifecycle events | No equivalent direct ranged-read guard (Codex lacks a local read tool; Cursor/Kiro don't expose reliable range fields). Patch/IDE payload coverage varies. |
| Antigravity | Project hook file checks shell and supported writes; the scoped reader handles `read_file` and `view_file` | Shared project profile does not register lifecycle events on versions where those registrations can disable the file. |
| Portable | Canonical checks are available to the host | No native hook, permission or lifecycle integration. |

Claude's status-line payload, agent memory injection, model tiers, exact turn
limits, and default worktree policy are not universal APIs. Generated agents
retain the relevant requirements as instructions and native limits where
expressible. Configure models in the host, and explicitly request an isolated
worktree when the workflow requires it. None of these settings should be
represented as hard-enforced on a host that cannot enforce them.

The repository ships a Git template, not an installed external plugin or MCP
server that needs a vendor-specific port. Extensions and generated hook files
are part of the corresponding project profile; they are not marketplace packages.

## Local checks

```sh
node --test studio-tests/harness/*.test.ts
```

These tests cover deterministic bootstrap and hook contracts, installer
ownership and approval flow, and bounded reads. They are not evidence that
each vendor's UI, permission mode or model has executed each workflow end to end.
