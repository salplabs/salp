/** Names that stand for another pool, as one structure's `pool_aliases` list has them. */
export type PoolAlias = {
  kind: 'alias'
  alias: string
  /** One is always used; of several, one is drawn by weight. */
  targets: readonly { pool: string; weight: number }[]
}
/** Several aliases that change together: one option is drawn, and all of its aliases apply. */
export type AliasGroup = {
  kind: 'group'
  options: readonly { weight: number; aliases: readonly AliasEntry[] }[]
}
/** An entry the game would ignore, kept as it is. */
type UnknownAlias = { kind: 'unknown'; raw: unknown }
export type AliasEntry = PoolAlias | AliasGroup | UnknownAlias

type Json = Record<string, unknown>
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}
const weightOf = (value: unknown) =>
  typeof value === 'number' && value >= 0 ? Math.trunc(value) : 1

export function parseAliases(value: unknown): AliasEntry[] {
  if (!Array.isArray(value)) return []
  return value.map((raw): AliasEntry => {
    const { alias, target, targets, groups } = object(raw)
    if (typeof alias === 'string') {
      if (typeof target === 'string')
        return { kind: 'alias', alias, targets: [{ pool: target, weight: 1 }] }
      if (Array.isArray(targets))
        return {
          kind: 'alias',
          alias,
          targets: targets.map(object).map(item => ({
            pool: typeof item.data === 'string' ? item.data : '',
            weight: weightOf(item.weight)
          }))
        }
    }
    if (Array.isArray(groups))
      return {
        kind: 'group',
        options: groups
          .map(object)
          .map(option => ({ weight: weightOf(option.weight), aliases: parseAliases(option.data) }))
      }
    return { kind: 'unknown', raw }
  })
}

function writeAlias(entry: AliasEntry): unknown {
  if (entry.kind === 'unknown') return entry.raw
  if (entry.kind === 'group')
    return {
      groups: entry.options.map(option => ({
        weight: option.weight,
        data: option.aliases.map(writeAlias)
      }))
    }
  return entry.targets.length === 1
    ? { alias: entry.alias, target: entry.targets[0]!.pool }
    : {
        alias: entry.alias,
        targets: entry.targets.map(item => ({ weight: item.weight, data: item.pool }))
      }
}

/** The value for the file; undefined when nothing is swapped. */
export const writeAliases = (entries: readonly AliasEntry[]): unknown[] | undefined =>
  entries.length ? entries.map(writeAlias) : undefined

/** Every name the entries define. */
export const aliasNames = (entries: readonly AliasEntry[]): string[] => [
  ...new Set(
    entries.flatMap(entry =>
      entry.kind === 'alias'
        ? [entry.alias]
        : entry.kind === 'group'
          ? entry.options.flatMap(option => aliasNames(option.aliases))
          : []
    )
  )
]

export const share = (weight: number, all: readonly { weight: number }[]) => {
  const total = all.reduce((sum, item) => sum + item.weight, 0)
  return total ? Math.round((weight / total) * 100) : 0
}
