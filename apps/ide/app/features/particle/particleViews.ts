import { PARTICLE_SECTIONS, type ParticleSectionId } from '@salpland/editor-particle'

/** What the right panel shows. The recipe is home; the others return to it. */
export type ParticleView = 'recipe' | 'scenario' | 'problems' | 'start'
const VIEWS: readonly string[] = ['recipe', 'scenario', 'problems', 'start']

export function isParticleView(value: unknown): value is ParticleView {
  return typeof value === 'string' && VIEWS.includes(value)
}

/** Motion and Look are what people change first; the rest reads as one line each. */
const DEFAULT_OPEN: readonly ParticleSectionId[] = ['motion', 'look']

export type ParticleOpenSections = Record<ParticleSectionId, boolean>

/** The open sections a tab saved, or the defaults for a file opened the first time. */
export function particleOpenSections(saved?: unknown): ParticleOpenSections {
  const stored = saved && typeof saved === 'object' ? (saved as Partial<ParticleOpenSections>) : {}
  return Object.fromEntries(
    PARTICLE_SECTIONS.map(({ id }) => [
      id,
      typeof stored[id] === 'boolean' ? stored[id] : DEFAULT_OPEN.includes(id)
    ])
  ) as ParticleOpenSections
}
