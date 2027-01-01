import { createMemo, createProjection, getOwner, runWithOwner, untrack } from '@solidjs/signals'

import {
  changeAction,
  reviewGroups,
  type TurnChangeset
} from '../../../app/workbench/agent/changeset'
import { conceptLabel } from '../../../app/workbench/agent/concepts'
import {
  textReview,
  textureReview,
  binaryReviewSize
} from '../../../app/workbench/agent/changeReview'
import { verificationPresentation } from '../../../app/workbench/agent/verificationPresentation'
import type { AgentController } from '../../../app/workbench/agent/agentController'
import type { AgentTranscriptMessage } from '../../../app/workbench/agent/threads'
import { activityLine, toOutcomeParts } from '../../../app/workbench/agent/outcomes'
import { toUiMessages, withGrowing } from '../../../app/workbench/agent/transcript'
import { sameContents } from '~/utils/publication'
import type { AgentMessageView, AgentReview, AgentSettings } from '../../agent/contracts'
import type { AgentProviderId, AgentEffort } from '@salplabs/agent-host/protocol'

export function projectSettings(
  agent: AgentController,
  settings: { provider: AgentProviderId; model: string; effort: AgentEffort }
): AgentSettings {
  return {
    provider: settings.provider,
    model: settings.model,
    effort: settings.effort,
    models: agent.providers
      .modelChoicesNow(settings.provider)
      .map(choice => ({ value: choice.id, label: choice.label })),
    efforts: [...agent.providers.modelEffortsNow(settings.provider, settings.model)]
  }
}
type Rows = readonly AgentTranscriptMessage[]

const toMessageViews = (rows: Rows): AgentMessageView[] =>
  toUiMessages(rows).map(message => ({ ...message, parts: toOutcomeParts(message.parts) }))

/**
 * The display of rows without those that grow. Rows are immutable, so turns whose rows are the same
 * as last time keep their view.
 */
function createSettledTranscript() {
  let rows: Rows = []
  let view: AgentMessageView[] = []
  return (next: Rows): AgentMessageView[] => {
    let same = 0
    while (same < next.length && next[same] === rows[same]) same += 1
    if (same === next.length && same === rows.length) return view
    // The turn the first difference belongs to starts at its prompt.
    let from = Math.min(same, next.length - 1)
    while (from > 0 && next[from]!.role !== 'user') from -= 1
    const start = view.findIndex(message => message.id === next[from]?.id)
    const kept = start > 0 ? view.slice(0, start) : []
    kept.push(...toMessageViews(next.slice(kept.length ? from : 0)))
    rows = next
    view = kept
    return view
  }
}

/**
 * A transcript in two pieces: `settled`, and the `end` that a streamed piece can still change. Work
 * folds into shared rows until the agent says something, so the end starts at the last thing it
 * said before the rows that grow. However long the thread is, a piece costs only its end.
 */
function splitTranscript(rows: () => Rows, growing: () => Rows) {
  const ids = createMemo(() => growing().map(row => row.id), { equals: sameContents })
  const from = createMemo(() => {
    const grows = new Set(ids())
    let at = rows().length
    if (!grows.size) return at
    const first = rows().findIndex(row => grows.has(row.id))
    if (first >= 0) at = first
    while (at > 0 && ['tool', 'thinking'].includes(rows()[at - 1]!.role)) at -= 1
    return at
  })
  const transcript = createSettledTranscript()
  return {
    settled: createMemo(() => transcript(rows().slice(0, from()))),
    end: createMemo(() => toMessageViews(withGrowing(rows().slice(from()), growing())))
  }
}

/** One thread's transcript for display. What a projection returns is merged, so rows on screen update in place. */
export function createTranscript(rows: () => Rows, growing: () => Rows): () => AgentMessageView[] {
  const { settled, end } = splitTranscript(rows, growing)
  const before = createProjection<{ list: AgentMessageView[] }>(() => ({ list: settled() }), {
    list: []
  })
  const added = createProjection<{ list: AgentMessageView[] }>(() => ({ list: end() }), {
    list: []
  })
  return createMemo(() => {
    // One dependency for the whole list, which can be thousands of messages long.
    settled()
    const messages = untrack(() => [...before.list])
    const [first, ...later] = added.list
    const reply = messages.at(-1)
    if (!first || reply?.role !== 'assistant') return [...messages, ...added.list]
    // The end goes on with this reply.
    const parts = createMemo(() => [...reply.parts, ...first.parts])
    const whole: AgentMessageView = {
      id: reply.id,
      role: 'assistant',
      elapsed: reply.elapsed,
      get parts() {
        return parts()
      }
    }
    return [...messages.slice(0, -1), whole, ...later]
  })
}

/** What a running thread does right now, in one short line. */
export function createActivityLine(rows: () => Rows, growing: () => Rows): () => string | null {
  // Only the last turn can say it.
  const turn = createMemo(() => rows().slice(rows().findLastIndex(row => row.role === 'user') + 1))
  const { settled, end } = splitTranscript(turn, growing)
  const before = createMemo(() => settled().at(-1)?.parts ?? [])
  const running = createMemo(() =>
    before().filter(part => 'status' in part && part.status === 'running')
  )
  return createMemo(() => {
    const now = end().at(-1)
    return activityLine(now ? [...running(), ...now.parts] : before())
  })
}

/** Makes something when it is first read, and keeps it as long as the owner calling this. */
export function onFirstRead<T>(make: () => () => T): () => T {
  const owner = getOwner()
  let read: (() => T) | undefined
  return () => (read ??= runWithOwner(owner, make))()
}

const reviews = new WeakMap<TurnChangeset, AgentReview>()

/**
 * A changeset for display. It scans whole files, so it is made once per changeset: they are replaced
 * when they change, never mutated.
 */
export function projectReview(change: TurnChangeset): AgentReview {
  let review = reviews.get(change)
  if (!review) reviews.set(change, (review = createReview(change)))
  return review
}

/** What a changeset is about: its feature, or how many there are. */
function reviewTitle(groups: ReturnType<typeof reviewGroups>): string {
  const features = groups.filter(group => group.key !== '__project__')
  if (features.length > 1) return `${features.length} features`
  return features[0]?.title ?? 'Project files'
}

function createReview(change: TurnChangeset): AgentReview {
  const groups = reviewGroups(change)
  return {
    id: change.id,
    title: reviewTitle(groups),
    groups: groups.map(group => ({
      id: group.key,
      title: group.title,
      kind: conceptLabel(group.kind),
      files: group.items.map(entry => ({
        path: entry.path,
        action: changeAction(entry),
        concept: conceptLabel(entry.concept.kind),
        added: entry.added,
        removed: entry.removed,
        error: entry.conflict ?? null,
        text: textReview(entry),
        texture: textureReview(entry),
        beforeSize: binaryReviewSize(entry, 'before'),
        afterSize: binaryReviewSize(entry, 'after')
      }))
    })),
    verification: verificationPresentation(change.verification),
    verificationRunning: change.verification.state === 'running',
    issues: change.verification.state === 'issues' ? [...change.verification.lines] : []
  }
}
