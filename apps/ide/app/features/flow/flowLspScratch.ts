import { escapePointerSegment } from '@salpland/json-source'
import type { FlowDraftNode } from '@salpland/editor-flow'

/**
 * Flow asks the language server about values that are not in the entity yet:
 * unplaced drafts, and the filter tests the library offers. They live in a
 * hidden scratch copy of the entity (see `lspScratchUri`) so every schema,
 * option list and completion comes from the server, evaluated in the same
 * context as the real file.
 */
const FLOW_SCRATCH_EVENT = '__salp_flow_scratch__'
const SCRATCH_IDENTIFIER = 'salp_scratch:flow'

export type FlowScratchDocument = {
  text: string
  /** The scratch event definition; its model lists every event response. */
  eventPointer: string
  /** An empty filter object; its model lists every filter test. */
  filterProbePointer: string
  /** The entity's events object; its model lists the built-in events. */
  eventsPointer: string
  /** Scratch location of each draft's value, by draft id. */
  draftPointers: ReadonlyMap<string, string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function buildFlowScratchDocument(
  document: unknown,
  rootPointer: string,
  drafts: readonly FlowDraftNode[]
): FlowScratchDocument {
  const wrapped = rootPointer === '/minecraft:entity'
  const base = isRecord(document) ? document : {}
  const entity = wrapped
    ? isRecord(base['minecraft:entity'])
      ? base['minecraft:entity']
      : {}
    : base
  const description = isRecord(entity.description) ? entity.description : {}
  const events = isRecord(entity.events) ? entity.events : {}
  const steps: unknown[] = [
    { filters: {} },
    ...drafts.map(draft => ({ [draft.name]: draft.value }))
  ]
  // A distinct identifier keeps the copy out of the real entity's
  // cross-file identity checks.
  const scratchEntity = {
    ...entity,
    description: { ...description, identifier: SCRATCH_IDENTIFIER },
    events: { ...events, [FLOW_SCRATCH_EVENT]: { sequence: steps } }
  }
  const scratch = wrapped ? { ...base, 'minecraft:entity': scratchEntity } : scratchEntity
  const eventsPointer = `${rootPointer}/events`
  const eventPointer = `${eventsPointer}/${escapePointerSegment(FLOW_SCRATCH_EVENT)}`
  return {
    text: `${JSON.stringify(scratch, null, 2)}\n`,
    eventPointer,
    filterProbePointer: `${eventPointer}/sequence/0/filters`,
    eventsPointer,
    draftPointers: new Map(
      drafts.map((draft, index) => [
        draft.id,
        `${eventPointer}/sequence/${index + 1}/${escapePointerSegment(draft.name)}`
      ])
    )
  }
}

/** Translate a draft node pointer (`draft:<id>/…`) to its scratch location. */
export function flowScratchPointer(
  scratch: FlowScratchDocument,
  nodePointer: string
): string | null {
  if (!nodePointer.startsWith('draft:')) return null
  const rest = nodePointer.slice('draft:'.length)
  const slash = rest.indexOf('/')
  const id = slash < 0 ? rest : rest.slice(0, slash)
  const base = scratch.draftPointers.get(id)
  return base ? `${base}${slash < 0 ? '' : rest.slice(slash)}` : null
}
