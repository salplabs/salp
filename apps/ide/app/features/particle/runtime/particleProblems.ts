import { createMemo } from '@solidjs/signals'
import { particleSectionOfPointer, type ParticleSectionId } from '@salplabs/editor-particle'
import { assetPathsMatch } from '~/workbench/preview/assetStore'
import type { ParticleDocument } from './particleDocument'
import type { ParticleTransport } from './particleTransport'

type ParticleProblem = {
  id: string
  severity: 'error' | 'warning' | 'info'
  message: string
  location?: string
  /** Where to fix it; the Recipe marks this section. */
  section?: ParticleSectionId
  /** The event it is about, for problems inside Events. */
  event?: string
}

export function createParticleProblems(
  document: Pick<ParticleDocument, 'sourceError' | 'editError' | 'errors' | 'effect'>,
  diagnostics: ParticleTransport['diagnostics'],
  partPath: () => string
) {
  /** Every problem in one list: source, fields, events and the renderer. */
  const problems = createMemo<ParticleProblem[]>(() => {
    const list: ParticleProblem[] = []
    const sourceError = document.sourceError()
    if (sourceError) list.push({ id: 'source', severity: 'error', message: sourceError })
    const editError = document.editError()
    if (editError) list.push({ id: 'edit', severity: 'error', message: editError })
    for (const [pointer, message] of Object.entries(document.errors))
      list.push({
        id: `field:${pointer}`,
        severity: 'error',
        message,
        location: pointer,
        section: particleSectionOfPointer(pointer) ?? undefined
      })
    for (const event of document.effect()?.events ?? [])
      if (!event.defined)
        list.push({
          id: `event:${event.name}`,
          severity: 'warning',
          message: `“${event.name}” is triggered but never defined.`,
          section: 'events',
          event: event.name
        })
    for (const [index, entry] of diagnostics().entries()) {
      // The other effects' problems show on their parts.
      if (entry.path && !assetPathsMatch(entry.path, partPath())) continue
      list.push({
        id: `runtime:${index}:${entry.code}`,
        severity:
          entry.severity === 'error' ? 'error' : entry.severity === 'warning' ? 'warning' : 'info',
        message: entry.message,
        location: entry.component,
        section: entry.code.startsWith('texture')
          ? 'look'
          : (particleSectionOfPointer(`/particle_effect/components/${entry.component ?? ''}`) ??
            undefined)
      })
    }
    return list
  })
  const summary = createMemo(() => {
    const sections = new Map<ParticleSectionId, ParticleProblem[]>()
    let count = 0
    let errors = false
    for (const problem of problems()) {
      if (problem.severity === 'info') continue
      count++
      if (problem.severity === 'error') errors = true
      if (!problem.section) continue
      const group = sections.get(problem.section)
      if (group) group.push(problem)
      else sections.set(problem.section, [problem])
    }
    return { count, errors, sections }
  })
  const empty: readonly ParticleProblem[] = []

  /** Whether a part has something wrong, wherever its recipe is. */
  const partProblem = (path: string | null) =>
    path === null ||
    diagnostics().some(
      entry => entry.severity !== 'info' && !!entry.path && assetPathsMatch(entry.path, path)
    )
  return {
    all: problems,
    count: createMemo(() => summary().count),
    hasErrors: () => summary().errors,
    section: (id: ParticleSectionId) => summary().sections.get(id) ?? empty,
    part: partProblem
  }
}
