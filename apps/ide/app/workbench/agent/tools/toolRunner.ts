import { errorMessage, type AgentEvent } from '@salplabs/agent-host/protocol'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { runThreadTool, type AgentThreadHost } from './agentThreadTools'
import type { Changes } from '../changes/changes'
import { submitAgentTool } from '../client'
import type { AgentThread } from '../threads/threads'
import type { AgentWorkspace } from '../changes/workspace'

let toolsModule: Promise<typeof import('./tools')> | undefined

/**
 * The tool dispatcher loads once, when the first turn starts, not with the IDE.
 * A failed load is forgotten so the next tool request tries again.
 */
export function loadTools() {
  return (toolsModule ??= import('./tools').catch(error => {
    toolsModule = undefined
    throw error
  }))
}

/**
 * Runs the tools one turn asks for. They run side by side, except that everything waits for the
 * changes requested before it: two edits of one file apply in order, and a read sees the edits it
 * follows.
 */
export function createToolRunner(options: {
  thread: AgentThread
  /** The files of the thread's draft. */
  tools: AgentWorkspace
  agents: AgentThreadHost
  changes: Changes
  current(): boolean
  failed(error: unknown): void
}) {
  const { thread, tools, agents, changes, current } = options
  let edits: Promise<unknown> = Promise.resolve()
  /** Tools at work since the last edit. */
  const earlier = new Set<Promise<void>>()
  /** All tools at work. */
  const answering = new Set<Promise<void>>()

  async function whenReady(execute: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
    if (changes.loading.now) await changes.whenLoaded()
    if (!current()) return { ok: false, output: 'The turn was stopped.' }
    if (changes.isPendingNow(thread.id))
      return {
        ok: false,
        output: 'Could not verify this draft. Retry loading changes before continuing.'
      }
    return execute()
  }

  async function run({ name, input }: Extract<AgentEvent, { type: 'toolRequest' }>) {
    const { findTool, executeIdeTool, unknownTool } = await loadTools()
    const spec = findTool(name)
    // Other agents work in their own drafts, so nothing here waits for them.
    if (spec && 'thread' in spec) return whenReady(() => runThreadTool(agents, spec.name, input))
    const mutating = spec?.mutating
    const ready = mutating ? Promise.all(earlier) : edits
    const result = ready.then(() =>
      whenReady(() => {
        if (mutating && thread.side)
          return {
            ok: false,
            output: 'A side chat changes nothing. Describe the change for the main thread instead.'
          }
        if (mutating && thread.desk)
          return { ok: false, output: 'The Desk changes nothing itself. Use StartAgent.' }
        return spec ? executeIdeTool(tools, spec, input) : unknownTool(name)
      })
    )
    const settled = () => void earlier.delete(done)
    const done: Promise<void> = result.then(settled, settled)
    if (mutating) {
      edits = done.then(() => void changes.refresh(thread.id).catch(() => {}))
      earlier.clear()
    }
    earlier.add(done)
    return result
  }

  return {
    answer(event: Extract<AgentEvent, { type: 'toolRequest' }>) {
      const task = run(event)
        .catch((error): ToolResult => ({ ok: false, output: errorMessage(error) }))
        .then(async ({ ok, output, images, data }) => {
          if (!current()) return
          await (data
            ? submitAgentTool(event.requestId, ok, output, images, data)
            : submitAgentTool(event.requestId, ok, output, images))
        })
        .catch(error => {
          if (current()) options.failed(error)
        })
        .finally(() => answering.delete(task))
      answering.add(task)
    },
    /** Resolves once every tool has ended. */
    idle: async () => void (await Promise.all(answering))
  }
}
