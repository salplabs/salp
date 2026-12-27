import { readStructuredToolOutput, readToolImages, readableToolText } from './toolResults'
import { claudeBlockedUntil, claudeLimitUpdate } from './limits'
import type { AgentEvent } from './protocol'
import { createWritingReader } from './writing'

type Json = Record<string, unknown>

function record(value: unknown): Json | null {
  return value && typeof value === 'object' ? (value as Json) : null
}

export function summarizeToolInput(input: unknown): string {
  const body = record(input)
  if (!body) return ''
  // LookupSchema: the file and the JSON location it asks about.
  if (typeof body.path === 'string' && typeof body.pointer === 'string' && body.pointer.trim())
    return `${body.path} ${body.pointer}`
  // ApplyEdits and VerifyChanges: the files they touch.
  const paths = Array.isArray(body.edits)
    ? body.edits.map(edit => record(edit)?.path)
    : Array.isArray(body.paths)
      ? body.paths
      : null
  if (paths?.length && paths.every(path => typeof path === 'string'))
    return clip(paths.join(', '), 400)
  // Searches lead with what they look for, not where.
  for (const key of [
    'command',
    'cmd',
    'file_path',
    'filePath',
    'pattern',
    'identifier',
    'glob',
    'glob_pattern',
    'path',
    'query',
    'question',
    'description',
    'title',
    'skill',
    'url',
    'vanilla',
    'geometry',
    'folder',
    'plan_id'
  ]) {
    const value = body[key]
    if (typeof value === 'string' && value.trim())
      return value.length > 400 ? `${value.slice(0, 400)}…` : value
  }
  try {
    const json = JSON.stringify(body)
    return json.length > 400 ? `${json.slice(0, 400)}…` : json
  } catch {
    return ''
  }
}

function clip(value: string, max = 2_000): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

const EDIT_TOOLS = /(?:^|__)(?:Write|StrReplace|ApplyEdits)$/

/**
 * Map Claude Agent SDK messages onto sidebar events.
 * Partial stream deltas win over the completed text so a turn is not printed twice.
 */
export function createClaudeMapper() {
  let sawPartialText = false
  let sawPartialThinking = false
  let textOpen = false
  let textCount = 0
  let thinkingCount = 0
  /** The tool call whose arguments are streaming in. */
  let writing: {
    id: string
    name: string
    reader: ReturnType<typeof createWritingReader>
    shown: string
  } | null = null
  const tools = new Map<string, { name: string; summary: string }>()
  /** Why the plan refused to go on, by the allowance that ran out. */
  const blocked = new Map<string, number | null>()
  let limited = false

  /** All used-up allowances have to start over; an unknown one leaves the time unknown. */
  function limitReset(): number | null {
    const resets = [...blocked.values()]
    return resets.length && !resets.includes(null) ? Math.max(...(resets as number[])) : null
  }

  function textId(): string {
    if (!textOpen) {
      textOpen = true
      textCount += 1
    }
    return `assistant-${textCount}`
  }

  function pushText(events: AgentEvent[], text: string) {
    if (!text) return
    events.push({ type: 'text', id: textId(), text, mode: 'append' })
  }

  return {
    push(message: unknown): AgentEvent[] {
      const body = record(message)
      if (!body || typeof body.type !== 'string') return []
      const events: AgentEvent[] = []
      // A subagent's steps belong below its row; what it writes comes back as that row's result.
      const parent = typeof body.parent_tool_use_id === 'string' ? body.parent_tool_use_id : null
      const below = parent ? { parentId: parent } : {}
      if (parent && body.type === 'stream_event') return []
      if (body.type === 'rate_limit_event') {
        const info = record(body.rate_limit_info) ?? {}
        const window = claudeLimitUpdate(info)
        if (window) events.push({ type: 'limits', windows: [window] })
        const stop = claudeBlockedUntil(info)
        const allowance = String(info.rateLimitType)
        if (stop) blocked.set(allowance, stop.resetsAt)
        else blocked.delete(allowance)
        return events
      }
      if (
        typeof body.session_id === 'string' &&
        (body.type === 'system' || body.type === 'result')
      ) {
        events.push({ type: 'session', providerSessionId: body.session_id })
      }
      if (body.type === 'system' && body.subtype === 'permission_denied') {
        const id = typeof body.tool_use_id === 'string' ? body.tool_use_id : `denied-${tools.size}`
        events.push({
          type: 'tool',
          id,
          name: typeof body.tool_name === 'string' ? body.tool_name : 'tool',
          summary: typeof body.message === 'string' ? body.message : 'Permission denied',
          status: 'error'
        })
        return events
      }
      if (body.type === 'stream_event') {
        const event = record(body.event)
        if (event?.type === 'message_start') {
          sawPartialText = false
          sawPartialThinking = false
          textOpen = false
        }
        if (
          event?.type === 'content_block_start' &&
          record(event.content_block)?.type === 'thinking'
        ) {
          thinkingCount += 1
        }
        const started = record(event?.content_block)
        if (event?.type === 'content_block_start') {
          writing = null
          if (
            started?.type === 'tool_use' &&
            typeof started.id === 'string' &&
            typeof started.name === 'string'
          ) {
            // Show the step now; its arguments may take seconds to write.
            textOpen = false
            writing = {
              id: started.id,
              name: started.name,
              reader: createWritingReader(),
              shown: 'null:0'
            }
            events.push({
              type: 'tool',
              id: started.id,
              name: started.name,
              summary: '',
              status: 'running'
            })
          }
        }
        const delta = record(event?.delta)
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          sawPartialText = true
          pushText(events, delta.text)
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          sawPartialThinking = true
          if (thinkingCount === 0) thinkingCount = 1
          events.push({
            type: 'thinking',
            id: `thinking-${thinkingCount}`,
            text: delta.thinking,
            mode: 'append'
          })
        } else if (
          writing &&
          EDIT_TOOLS.test(writing.name) &&
          delta?.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string'
        ) {
          writing.reader.push(delta.partial_json)
          const now = writing.reader.read()
          // One update per line is as fast as anyone reads.
          const shown = `${now.path}:${now.lines}`
          if (shown !== writing.shown) {
            writing.shown = shown
            events.push({
              type: 'tool',
              id: writing.id,
              name: writing.name,
              summary: now.path ?? '',
              writing: now,
              status: 'running'
            })
          }
        }
        return events
      }
      if (body.type === 'assistant') {
        if (body.error === 'rate_limit') {
          // The result repeats this message; it becomes one error with the time of the reset.
          // A subagent's limit is no end: the agent that started it can still answer.
          if (!parent) limited = true
          return events
        }
        const reply = record(body.message)
        const content = reply?.content
        const used = record(reply?.usage)
        if (used && !parent) {
          const tokens = [
            'input_tokens',
            'cache_read_input_tokens',
            'cache_creation_input_tokens',
            'output_tokens'
          ].reduce((sum, key) => sum + (Number(used[key]) || 0), 0)
          if (tokens) events.push({ type: 'context', tokens, window: null })
        }
        const blocks = Array.isArray(content) ? content : []
        for (const block of blocks) {
          const item = record(block)
          if (!item || (parent && item.type !== 'tool_use')) continue
          if (item.type === 'text' && typeof item.text === 'string' && !sawPartialText)
            pushText(events, item.text)
          if (
            item.type === 'thinking' &&
            typeof item.thinking === 'string' &&
            !sawPartialThinking
          ) {
            thinkingCount += 1
            events.push({ type: 'thinking', id: `thinking-${thinkingCount}`, text: item.thinking })
          }
          if (
            item.type === 'tool_use' &&
            typeof item.id === 'string' &&
            typeof item.name === 'string'
          ) {
            if (!parent) textOpen = false
            const summary = summarizeToolInput(item.input)
            tools.set(item.id, { name: item.name, summary })
            events.push({
              type: 'tool',
              id: item.id,
              name: item.name,
              summary,
              status: 'running',
              ...below
            })
          }
        }
        if (typeof body.error === 'string' && !parent)
          events.push({
            type: 'error',
            message:
              body.error === 'authentication_failed'
                ? 'Claude Code is not signed in. Sign in from the thread, then retry.'
                : body.error
          })
        return events
      }
      if (body.type === 'user') {
        const content = record(body.message)?.content
        const blocks = Array.isArray(content) ? content : []
        for (const block of blocks) {
          const item = record(block)
          if (!item || item.type !== 'tool_result' || typeof item.tool_use_id !== 'string') continue
          const known = tools.get(item.tool_use_id)
          const native = record(body.tool_use_result)
          const structured = readStructuredToolOutput(
            native?.structuredContent ?? native,
            item.content
          )
          const output = clip(readableToolText(item.content), 8_000)
          // The SDK may keep MCP images only on the native result.
          const shown = readToolImages(item.content)
          const images = shown.length ? shown : readToolImages(native?.content)
          events.push({
            type: 'tool',
            id: item.tool_use_id,
            name: known?.name ?? 'tool',
            summary: known?.summary ?? '',
            output,
            ...(structured?.data ? { data: structured.data } : {}),
            ...(images.length ? { images } : {}),
            status: item.is_error === true || structured?.ok === false ? 'error' : 'done',
            ...below
          })
        }
        return events
      }
      if (body.type === 'result') {
        const failed =
          body.is_error === true ||
          (typeof body.subtype === 'string' && body.subtype.startsWith('error'))
        // Tokens add up over the turn's steps here; only the size of the window is news.
        const model = Object.values(record(body.modelUsage) ?? {}).map(record)
        const window = Math.max(0, ...model.map(entry => Number(entry?.contextWindow) || 0))
        if (window) events.push({ type: 'context', tokens: null, window })
        if (failed || limited) {
          const message =
            typeof body.result === 'string' && body.result.trim()
              ? body.result
              : typeof body.subtype === 'string'
                ? body.subtype.replaceAll('_', ' ')
                : 'Claude Code stopped with an error.'
          events.push({
            type: 'error',
            message,
            ...(limited || blocked.size ? { limit: { resetsAt: limitReset() } } : {})
          })
        }
      }
      return events
    }
  }
}
