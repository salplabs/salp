import {
  readToolImages,
  sanitizeToolData,
  type ToolResultData,
  type ToolResultImage
} from '@salplabs/agent-host/toolResults'
import type { AgentEvent, AgentWriting } from '@salplabs/agent-host/protocol'
import { STEP_LIMIT, type AgentFileSummary, type AgentTranscriptMessage } from './threads'

function upsert(
  messages: AgentTranscriptMessage[],
  message: AgentTranscriptMessage
): AgentTranscriptMessage[] {
  const index = messages.findIndex(entry => entry.id === message.id)
  if (index < 0) return [...messages, message]
  const next = messages.slice()
  next[index] = { ...message, createdAt: messages[index]!.createdAt }
  return next
}

export type AgentUiPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool'
      name: string
      text: string
      data?: ToolResultData
      images?: ToolResultImage[]
      writing?: AgentWriting
      status: 'running' | 'done' | 'error'
      /** A subagent's own steps. */
      steps?: AgentUiPart[]
    }
  | { type: 'status'; text: string }
  | { type: 'error'; text: string; limit?: { resetsAt: number | null } }
  | { type: 'files'; changes: AgentFileSummary[] }

type AgentUiMessage = {
  id: string
  role: 'user' | 'assistant'
  parts: AgentUiPart[]
  /** How long a finished reply took, in milliseconds. */
  elapsed: number | null
}

function toolPart(message: AgentTranscriptMessage): AgentUiPart {
  return {
    type: 'tool',
    name: message.toolName ?? 'tool',
    text: message.text,
    status: message.status ?? 'done',
    ...(message.data ? { data: message.data } : {}),
    ...(message.images?.length ? { images: message.images } : {}),
    ...(message.writing ? { writing: message.writing } : {}),
    ...(message.steps ? { steps: message.steps.map(toolPart) } : {})
  }
}

/** Group transcript rows into presentation chat messages. User turns stay separate; everything after one folds into the assistant reply. */
export function toUiMessages(messages: readonly AgentTranscriptMessage[]): AgentUiMessage[] {
  const out: AgentUiMessage[] = []
  let elapsed: number | null = null
  for (const message of messages) {
    if (message.role === 'user') {
      elapsed = message.finishedAt ? message.finishedAt - message.createdAt : null
      out.push({
        id: message.id,
        role: 'user',
        parts: [{ type: 'text', text: message.text }],
        elapsed: null
      })
      continue
    }
    const last = out[out.length - 1]
    const target =
      last?.role === 'assistant'
        ? last
        : { id: message.id, role: 'assistant' as const, parts: [], elapsed }
    if (last?.role !== 'assistant') out.push(target)
    if (message.role === 'assistant') target.parts.push({ type: 'text', text: message.text })
    else if (message.role === 'thinking')
      target.parts.push({ type: 'reasoning', text: message.text })
    else if (message.role === 'tool') {
      target.parts.push(toolPart(message))
    } else if (message.role === 'status') target.parts.push({ type: 'status', text: message.text })
    else if (message.role === 'error')
      target.parts.push({
        type: 'error',
        text: message.text,
        ...(message.limit ? { limit: message.limit } : {})
      })
    else target.parts.push({ type: 'files', changes: message.changes ?? [] })
  }
  return out
}

/** Fold one host event into the visible transcript. Session and permission events are not rows. */
export function applyAgentEvent(
  messages: readonly AgentTranscriptMessage[],
  event: AgentEvent,
  now = Date.now()
): AgentTranscriptMessage[] {
  const current = [...messages]
  switch (event.type) {
    case 'text': {
      const existing = current.find(entry => entry.id === event.id)
      const text = event.mode === 'append' && existing ? existing.text + event.text : event.text
      return upsert(current, {
        id: event.id,
        role: 'assistant',
        text,
        createdAt: existing?.createdAt ?? now
      })
    }
    case 'thinking': {
      const known = event.mode === 'append' && current.find(entry => entry.id === event.id)
      const text = known ? known.text + event.text : event.text
      return upsert(current, { id: event.id, role: 'thinking', text, createdAt: now })
    }
    case 'tool': {
      if (event.parentId) {
        const { parentId, ...step } = event
        const parent = current.findIndex(entry => entry.id === parentId)
        if (parent < 0) return current
        const row = current[parent]!
        current[parent] = {
          ...row,
          steps: applyAgentEvent(row.steps ?? [], step, now).slice(-STEP_LIMIT)
        }
        return current
      }
      const steps = current.find(entry => entry.id === event.id)?.steps
      // Host events are untrusted: re-validate images in the shape the providers use.
      const images = Array.isArray(event.images)
        ? readToolImages(event.images.map(image => ({ ...image, type: 'image' })))
        : []
      return upsert(current, {
        id: event.id,
        role: 'tool',
        text: event.output ? `${event.summary}\n${event.output}`.trim() : event.summary,
        toolName: event.name,
        status: event.status,
        ...(sanitizeToolData(event.data) ? { data: sanitizeToolData(event.data) } : {}),
        ...(images.length ? { images, imageCount: images.length } : {}),
        ...(event.writing ? { writing: event.writing } : {}),
        ...(steps ? { steps } : {}),
        createdAt: now
      })
    }
    case 'status':
      return [
        ...current,
        { id: `status-${now}-${current.length}`, role: 'status', text: event.text, createdAt: now }
      ]
    case 'error':
      return [
        ...current,
        {
          id: `error-${now}-${current.length}`,
          role: 'error',
          text: event.message,
          ...(event.limit ? { limit: event.limit } : {}),
          createdAt: now
        }
      ]
    default:
      return current
  }
}

type StreamedEvent =
  | Extract<AgentEvent, { type: 'text' | 'thinking' }>
  | (Extract<AgentEvent, { type: 'tool' }> & { writing: AgentWriting })

/** Arrives many times a second while the model writes. */
export const isStreamed = (event: AgentEvent): event is StreamedEvent =>
  event.type === 'text' ||
  event.type === 'thinking' ||
  (event.type === 'tool' && event.writing !== undefined)

/** `messages` with the rows that are still being written, in their latest version. */
export function withGrowing(
  messages: readonly AgentTranscriptMessage[],
  growing: readonly AgentTranscriptMessage[]
): AgentTranscriptMessage[] {
  return growing.reduce<AgentTranscriptMessage[]>(upsert, [...messages])
}

/**
 * Apply a streamed piece to the rows being written. A row that is in `messages` already goes on from
 * there, so those are searched when a row begins to grow, and not again for its next pieces.
 */
export function growRows(
  messages: readonly AgentTranscriptMessage[],
  growing: readonly AgentTranscriptMessage[],
  event: StreamedEvent
): AgentTranscriptMessage[] {
  const id = ('parentId' in event && event.parentId) || event.id
  const known = growing.some(row => row.id === id) || messages.findLast(row => row.id === id)
  return applyAgentEvent(typeof known === 'object' ? [...growing, known] : growing, event)
}
