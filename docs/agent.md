# Salp Agent

How Salp Agent works inside. The [user guide](../apps/site/content/docs/2.app/9.agent.md) explains how to use it.

Salp doesn't include an agent. It starts the Claude Code or Codex that the user installed, and gives it Salp's tools through MCP. Salp never reads the user's login. `packages/agent-host` talks to both programs, and the desktop app runs it with the user's own Node.js.

## Drafts

An agent never changes project files directly. Each thread writes to a draft in `salp/.local/drafts/<id>`, which holds only the changed files. Everything else is read from the project. `salp draft` and `salp mcp` use the same drafts.

- **Keeping a draft** copies its changes into the project. If the project changed too, changes to different lines are combined. Files where both changed the same lines stay in the draft until the user picks a side.
- **Drafts can stack.** When an agent starts another agent, the second one's changes go into the first one's draft.
- **Checks show only new problems**, the ones the draft adds to the project.
- Claude's own file tools and Codex's `apply_patch` are blocked, because they would skip the draft.

## Rules for tools

- A turn starts with a fixed list of tools. Refuse any tool that isn't on it, and explain why if something it needs is missing.
- `ok: true` means the tool ran, not that the project has no errors. Say separately what was checked.
- After a timeout, nobody knows whether a write happened. Read the file again before trying again.
- When a result is too long, return the start and a handle for `ReadToolResult`. Never cut something off without saying so.
- Put everything the model needs in the text result. Claude Code hides the text when a result also has MCP's `structuredContent`.
- Read files the way the editor sees them, with unsaved changes. If a file changed since the agent read it, refuse the edit and ask it to read again.
- Previews run on their own. They must not move the user's camera or change the undo history.

## Develop

| Variable | Use |
| --- | --- |
| `SALP_AGENT_CLAUDE`, `SALP_AGENT_CODEX`, `SALP_AGENT_NODE` | Use this program instead of the one on `PATH` |
| `SALP_AGENT_HOST=1` | Allow agents in the browser app of `pnpm dev` |

With `SALP_AGENT_HOST=1`, the local web server can start programs on your computer. Never make it reachable from outside.

If you change the Node.js version that the host is built for, change `MIN_NODE_MAJOR` in `apps/desktop/src-tauri/src/agent_node.rs` too.

## Test

```sh
pnpm -C packages/agent-host test
pnpm -C apps/ide test app/workbench/agent
node packages/agent-host/scripts/smoke-desktop.mjs    # uses your Codex or Claude quota
```
