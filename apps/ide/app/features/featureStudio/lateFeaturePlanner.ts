import { createLatePart } from '~/runtime/latePart'
import type { FeaturePlanner } from '~/shared/featurePlanning'
import { featureRoots, featureSourceOf, plannedKinds } from './featureOrigins'
import type { FeaturePlannerOptions } from './featurePlanner'

/**
 * Create Feature's planner. Naming kinds and sources works at once; what lists, reads and
 * copies features loads with the first request.
 */
export function createLateFeaturePlanner(options: FeaturePlannerOptions): FeaturePlanner {
  const part = createLatePart(async () => {
    const { createFeaturePlanner } = await import('./featurePlanner')
    return () => createFeaturePlanner(options)
  })
  const planner = async () => {
    const project = options.project()
    const loaded = await part.load()
    if (options.project() !== project)
      throw new Error('The project changed while Create Feature was loading. Try again.')
    return loaded
  }
  return {
    kinds: () => plannedKinds(options.generators ?? []),
    sourceOf: path => featureSourceOf(() => featureRoots(options.packRoots()), path),
    list: async (...request) => (await planner()).list(...request),
    inspect: async (...request) => (await planner()).inspect(...request),
    plan: async (...request) => (await planner()).plan(...request),
    vanillaAvailable: async () => !!(await options.vanilla.version().catch(() => null))
  }
}
