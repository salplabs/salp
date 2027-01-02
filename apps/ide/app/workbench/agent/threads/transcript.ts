import { readToolImages, sanitizeToolData } from '@salplabs/agent-host/toolResults'
import type { AgentEvent, AgentWriting } from '@salplabs/agent-host/protocol'
import { STEP_LIMIT, type AgentTranscriptMessage } from './threads'

export type TranscriptEvent = Extract<
  AgentEvent,
  { type: 'text' | 'thinking' | 'tool' | 'status' | 'error' }
>

/** Fold one provider update into the visible transcript. */
export function applyAgentEvent(
  messages: readonly AgentTranscriptMessage[],
  event: TranscriptEvent,
  now = Date.now()
): AgentTranscriptMessage[] {
  const current = messages.slice()
  switch (event.type) {
    case 'text':
    case 'thinking': {
      const index = current.findIndex(entry => entry.id === event.id)
      const existing = current[index]
      current[index < 0 ? current.length : index] = {
        id: event.id,
        role: event.type === 'text' ? 'assistant' : 'thinking',
        text: event.mode === 'append' && existing ? existing.text + event.text : event.text,
        createdAt: existing?.createdAt ?? now
      }
      return current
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
      const index = current.findIndex(entry => entry.id === event.id)
      const existing = current[index]
      const steps = existing?.steps
      const data = sanitizeToolData(event.data)
      // Host events are untrusted: re-validate images in the shape the providers use.
      const images = Array.isArray(event.images)
        ? readToolImages(event.images.map(image => ({ ...image, type: 'image' })))
        : []
      current[index < 0 ? current.length : index] = {
        id: event.id,
        role: 'tool',
        text: event.output ? `${event.summary}\n${event.output}`.trim() : event.summary,
        toolName: event.name,
        status: event.status,
        ...(data ? { data } : {}),
        ...(images.length ? { images, imageCount: images.length } : {}),
        ...(event.writing ? { writing: event.writing } : {}),
        ...(steps ? { steps } : {}),
        createdAt: existing?.createdAt ?? now
      }
      return current
    }
    case 'status':
    case 'error':
      current.push({
        id: `${event.type}-${now}-${current.length}`,
        role: event.type,
        text: event.type === 'status' ? event.text : event.message,
        ...(event.type === 'error' && event.limit ? { limit: event.limit } : {}),
        createdAt: now
      })
      return current
    default:
      // Ignore unknown events from the local host.
      event satisfies never
      return current
  }
}

type StreamedEvent =
  | Extract<AgentEvent, { type: 'text' | 'thinking' }>
  | (Extract<AgentEvent, { type: 'tool' }> & { writing: AgentWriting })

/** Arrives many times a second while the model writes. */
export const isStreamed = (event: TranscriptEvent): event is StreamedEvent =>
  event.type === 'text' ||
  event.type === 'thinking' ||
  (event.type === 'tool' && event.writing !== undefined)

/** `messages` with the rows that are still being written, in their latest version. */
export function withGrowing(
  messages: readonly AgentTranscriptMessage[],
  growing: readonly AgentTranscriptMessage[]
): AgentTranscriptMessage[] {
  const current = messages.slice()
  for (const row of growing) {
    const index = current.findIndex(entry => entry.id === row.id)
    if (index < 0) current.push(row)
    else current[index] = { ...row, createdAt: current[index]!.createdAt }
  }
  return current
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
