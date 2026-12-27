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
 * A thread's transcript for display. Rows are immutable, so replies whose rows are the same as
 * last time keep their view: while one reply streams, only that one is projected again.
 */
export function createTranscripts() {
  type Known = { rows: readonly AgentTranscriptMessage[]; view: AgentMessageView[] }
  let known = new Map<string, Known>()
  return (threads: readonly { id: string; messages: readonly AgentTranscriptMessage[] }[]) => {
    const next = new Map<string, Known>()
    for (const thread of threads) {
      const last = known.get(thread.id)
      next.set(
        thread.id,
        last?.rows === thread.messages
          ? last
          : { rows: thread.messages, view: project(thread.messages, last) }
      )
    }
    known = next
    return (id: string) => known.get(id)?.view ?? []
  }

  function project(rows: readonly AgentTranscriptMessage[], last?: Known): AgentMessageView[] {
    let same = 0
    while (last && same < rows.length && rows[same] === last.rows[same]) same += 1
    // The turn the first difference belongs to starts at its prompt.
    let from = Math.min(same, rows.length - 1)
    while (from > 0 && rows[from]!.role !== 'user') from -= 1
    const start = last?.view.findIndex(message => message.id === rows[from]?.id) ?? -1
    const kept = start > 0 ? last!.view.slice(0, start) : []
    return [
      ...kept,
      ...toUiMessages(rows.slice(kept.length ? from : 0)).map(message => ({
        ...message,
        parts: toOutcomeParts(message.parts)
      }))
    ]
  }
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
