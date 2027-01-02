# Salp Agent

Internals of Salp Agent. See the [user guide](../apps/site/content/docs/2.app/9.agent.md) for its use.

Salp starts the user's installed Claude Code or Codex and provides Salp's tools through MCP. It doesn't access the user's login. `packages/agent-host` communicates with both programs and runs in the user's Node.js.

## Drafts

Agents write to a draft in `salp/.local/drafts/<id>`, one per thread, which contains only the changed files. Other files are read from the project. `salp draft` and `salp mcp` use the same drafts.

- Keeping a draft merges its changes into the project by line. Files with conflicting lines stay in the draft until the user picks a side.
- The draft of an agent that was started by another agent is based on the draft of that agent and is kept into it.
- Checks report only problems that the draft adds.
- Claude's file tools and Codex's `apply_patch` are blocked, because they would bypass the draft.

## Tools

Define a tool in `packages/agent-host/src/tools.ts`. Put its requirements, effects, Desk access and initial loading policy with its schema. By default a tool requires an open project. Use `requires: []` for one that works without a project.

Implement the tool in `apps/ide/app/workbench/agent/tools/tools.ts`, or in `agentThreadTools.ts` for a tool marked `thread: true`. TypeScript checks both switches against the catalog. Keep tool implementations behind the dynamic import in `toolRunner.ts`.

- The list of tools is fixed per turn. Reject other tools, and explain which requirement is missing.
- `ok: true` means that the tool ran. Report separately what was checked and whether the project has errors.
- After a timeout, a write may have happened. Read the file before retrying.
- Return long results as their start and a handle for `ReadToolResult`, and say that they are truncated.
- Put all information for the model into the text result. Claude Code hides the text if a result has `structuredContent`.
- Read files including unsaved changes. Reject edits of a file that changed since the agent read it.
- Previews have their own camera and don't affect the undo history.

## Turns and replies

In `packages/agent-host/src`, `runners.ts` selects the program for warm starts and turns. `claude.ts` and `codex.ts` own their processes. Each emits `AgentEvent` values. A provider can return a function that reads a suggestion after the host emits `done`.

In `apps/ide/app/workbench/agent/threads`, `transcript.ts` applies events to the stored row format. `outcomes.ts` groups those rows into replies and folds repeated work. The Solid projection keeps finished replies stable while the last rows grow.

## Development

| Variable | Effect |
| --- | --- |
| `SALP_AGENT_CLAUDE`, `SALP_AGENT_CODEX`, `SALP_AGENT_NODE` | Program to use instead of the one on `PATH` |
| `SALP_AGENT_HOST=1` | Enables agents in the browser app of `pnpm dev` |

With `SALP_AGENT_HOST=1`, the local web server can start programs on your computer. Don't expose it to the network.

If you change the minimum Node.js version of the host, update `MIN_NODE_MAJOR` in `apps/desktop/src-tauri/src/agent_node.rs`.

```sh
pnpm -C packages/agent-host test
pnpm -C apps/ide test app/workbench/agent
node packages/agent-host/scripts/smoke-desktop.mjs    # uses your Codex or Claude quota
```
