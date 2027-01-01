import { captureProjectOperation } from '~/utils/projectOperation'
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
  function target() {
    const operation = captureProjectOperation(options.project, options.documents)
    if (!operation) throw new Error('Open a project before creating a feature.')
    return { operation, packs: featureRoots(options.packRoots()), namespace: options.namespace() }
  }
  return {
    kinds: () => plannedKinds(options.generators ?? []),
    sourceOf: path => featureSourceOf(() => featureRoots(options.packRoots()), path),
    async list(...request) {
      const project = options.project()
      const loaded = await part.load()
      if (options.project() !== project)
        throw new Error('The project changed while Create Feature was loading. Try again.')
      return loaded.list(...request)
    },
    async inspect(...request) {
      const current = target()
      return (await part.load()).inspect(current, ...request)
    },
    async plan(...request) {
      const current = target()
      return (await part.load()).plan(current, ...request)
    },
    vanillaAvailable: async () => !!(await options.vanilla.version().catch(() => null))
  }
}
