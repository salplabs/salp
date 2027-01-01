import type { MinecraftEdition, WorldEntry } from '@salplabs/protocol'

/**
 * The installed worlds of `editions` by the names players see. What else tells
 * them apart, the edition or the folder, is added only where it's needed.
 */
export function playableWorlds(
  worlds: readonly WorldEntry[],
  editions: readonly MinecraftEdition[]
): { world: WorldEntry; title: string }[] {
  const named = worlds
    .filter(world => editions.includes(world.edition ?? 'stable'))
    .map(world => {
      const name = world.displayName ?? world.name
      const preview = editions.length > 1 && world.edition === 'preview'
      return { world, title: preview ? `${name} (Preview)` : name }
    })
  const uses = new Map<string, number>()
  for (const { title } of named) uses.set(title, (uses.get(title) ?? 0) + 1)
  return named
    .map(({ world, title }) => ({
      world,
      title: uses.get(title)! > 1 ? `${title} · ${world.name}` : title
    }))
    .sort(
      (left, right) =>
        projectWorldOrder(left.world, right.world) || left.title.localeCompare(right.title)
    )
}

export function projectWorldOrder(
  left: Pick<WorldEntry, 'belongsToProject'>,
  right: Pick<WorldEntry, 'belongsToProject'>
) {
  return Number(!!right.belongsToProject) - Number(!!left.belongsToProject)
}
