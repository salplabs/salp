import { getOwner, runWithOwner } from '@solidjs/signals'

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
import type { AgentController } from '../../../app/workbench/agent/useAgentSidebar'
import type { AgentTranscriptMessage } from '../../../app/workbench/agent/threads'
import { toOutcomeParts } from '../../../app/workbench/agent/outcomes'
import { toUiMessages } from '../../../app/workbench/agent/transcript'
import type { AgentMessageView, AgentReview, AgentSettings } from '../../agent/contracts'
import type { AgentProviderId, AgentEffort } from '@salpland/agent-host/protocol'

export function projectSettings(
  agent: AgentController,
  settings: { provider: AgentProviderId; model: string; effort: AgentEffort }
): AgentSettings {
  return {
    provider: settings.provider,
    model: settings.model,
    effort: settings.effort,
    models: agent
      .modelChoices(settings.provider)
      .map(choice => ({ value: choice.id, label: choice.label })),
    efforts: [...agent.modelEfforts(settings.provider, settings.model)]
  }
}
/**
 * One thread's transcript for display. Rows are immutable, so turns whose rows are the same as
 * last time keep their view: while a reply streams, only its turn is projected again.
 */
export function createTranscript() {
  let rows: readonly AgentTranscriptMessage[] = []
  let view: AgentMessageView[] = []
  return (next: readonly AgentTranscriptMessage[]): AgentMessageView[] => {
    if (next === rows) return view
    let same = 0
    while (same < next.length && next[same] === rows[same]) same += 1
    // The turn the first difference belongs to starts at its prompt.
    let from = Math.min(same, next.length - 1)
    while (from > 0 && next[from]!.role !== 'user') from -= 1
    const start = view.findIndex(message => message.id === next[from]?.id)
    const kept = start > 0 ? view.slice(0, start) : []
    for (const message of toUiMessages(next.slice(kept.length ? from : 0)))
      kept.push({ ...message, parts: toOutcomeParts(message.parts) })
    rows = next
    view = kept
    return view
  }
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
