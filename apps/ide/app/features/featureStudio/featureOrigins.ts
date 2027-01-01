import { isProjectPathEqualOrUnder, normalizeProjectPath } from '@salplabs/ide-runtime/browser'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import {
  featureKinds,
  type FeatureGenerator,
  type FeatureKind,
  type FeatureSource
} from '~/project/featurePlanning'
import { isVanillaSourcePath } from '~/vanillaPacks/vanillaPackPaths'

/** The kinds that copy a base, then those that a generator writes. */
export function plannedKinds(generators: readonly FeatureGenerator[]): FeatureKind[] {
  const generated = generators.map(({ kind }) => ({ ...kind, sources: ['template' as const] }))
  return [
    ...featureKinds().filter(({ id }) => !generated.some(kind => kind.id === id)),
    ...generated
  ]
}

/** The project's behavior and resource pack roots; a pack it lacks is absent. */
export function featureRoots(packs: Readonly<Record<string, string | undefined>>) {
  const root = (value: string | undefined) =>
    value === undefined ? undefined : normalizeProjectPath(value)
  return { behaviorPack: root(packs.behaviorPack), resourcePack: root(packs.resourcePack) }
}
type FeatureRoots = ReturnType<typeof featureRoots>

/** Whether a project path is inside one of the project's packs. */
export const inPack = (roots: FeatureRoots, path: string) =>
  Object.values(roots).some(root => root !== undefined && isProjectPathEqualOrUnder(path, root))

/**
 * Where a base path belongs: a vanilla path outside the project's packs is vanilla, a path in
 * the packs the project's. Null when the path says neither.
 */
export function featureSourceOf(roots: () => FeatureRoots, path: string): FeatureSource | null {
  if (parseVanillaResourcePath(path)) return 'vanilla'
  const normalized = path.replace(/^\/+/, '')
  try {
    if (inPack(roots(), normalized)) return 'project'
  } catch {
    return null
  }
  return isVanillaSourcePath(normalized) ? 'vanilla' : null
}
