import {
  parseStructuredCommand,
  updateStructuredCommandTarget,
  type DialogueButton,
  type DialogueScene
} from '../model'

// Object identities live only for this editing session. History retains the
// ordered lists before and after each operation, never IDs in the user's file.
const keys = (commands?: string[]) => commands?.map(() => ({})) ?? []
export const buttonRows = (button: DialogueButton) => ({ id: {}, commands: keys(button.commands) })
export const sceneRows = (scene: DialogueScene) => ({
  id: {},
  // Local renames share a scope. A raw source replacement starts another one.
  tag: { name: scene.scene_tag, scope: {} },
  lists: { open: {}, close: {} },
  buttons: scene.buttons?.map(buttonRows) ?? [],
  open: keys(scene.on_open_commands),
  close: keys(scene.on_close_commands)
})
export type SceneRows = ReturnType<typeof sceneRows>
export function editRows<T>(rows: T[], from: number | null, to?: number, insert?: T) {
  const next = rows.slice()
  const row = from === null ? insert : next.splice(from, 1)[0]
  if (to !== undefined && row !== undefined) next.splice(to, 0, row)
  return next
}
export function positions(before: readonly object[], after: readonly object[]) {
  const at = new Map(before.map((key, i) => [key, i]))
  return after.map(key => at.get(key) ?? null)
}

/** External edits keep positions. After an insertion or deletion only
 * identical runs at the two ends can keep their previous owners. */
function rowPositions(before: unknown[], after: unknown[]) {
  const result = after.map((_, i): number | undefined => i)
  if (before.length === after.length) return result
  result.fill(undefined)
  const equal = (i: number, j: number) => JSON.stringify(before[i]) === JSON.stringify(after[j])
  const limit = Math.min(before.length, after.length)
  let start = 0
  while (start < limit && equal(start, start)) {
    result[start] = start
    start++
  }
  for (let n = 1; n <= limit - start && equal(before.length - n, after.length - n); n++)
    result[after.length - n] = before.length - n
  return result
}
function uniqueTags(scenes: DialogueScene[]) {
  const index = new Map<string, number | undefined>()
  scenes.forEach(({ scene_tag: tag }, i) => index.set(tag, index.has(tag) ? undefined : i))
  return index
}
function scenePositions(before: DialogueScene[], after: DialogueScene[]) {
  const old = uniqueTags(before),
    next = uniqueTags(after)
  const moved = after.map(({ scene_tag: tag }) =>
    next.get(tag) === undefined ? undefined : old.get(tag)
  )
  const used = new Set(moved)
  const remaining = before.map((_, i) => i).filter(i => !used.has(i))
  let cursor = 0
  const edges = rowPositions(before, after)
  return moved.map((at, i) => {
    if (at !== undefined) return at
    if (before.length === after.length) return remaining[cursor++]
    return used.has(edges[i]) ? undefined : edges[i]
  })
}
function commandKeys(old: string[] = [], next: string[] = [], ids: object[]) {
  return rowPositions(old, next).map(at => ids[at ?? -1] ?? {})
}
export function reconcileScenes(before: DialogueScene[], ids: SceneRows[], after: DialogueScene[]) {
  const positions = scenePositions(before, after)
  return after.map((scene, i) => {
    const at = positions[i]
    if (at === undefined || !ids[at]) return sceneRows(scene)
    const row = ids[at]
    const old = before[at]!
    if (JSON.stringify(old) === JSON.stringify(scene)) return row
    const buttons = scene.buttons ?? [],
      prior = old.buttons ?? []
    if (old.scene_tag !== scene.scene_tag && prior.length !== buttons.length)
      return sceneRows(scene)
    const next = sceneRows(scene)
    next.id = row.id
    rowPositions(prior, buttons).forEach((from, j) => {
      if (from === undefined) return
      const previous = row.buttons[from]!
      next.buttons[j] = {
        id: previous.id,
        commands: commandKeys(prior[from]?.commands, buttons[j]?.commands, previous.commands)
      }
    })
    for (const kind of ['open', 'close'] as const) {
      const field = `on_${kind}_commands` as const
      next[kind] = commandKeys(old[field], scene[field], row[kind])
      if (JSON.stringify(old[field]) === JSON.stringify(scene[field]))
        next.lists[kind] = row.lists[kind]
    }
    return next
  })
}

export type RowChange = { after: unknown[]; origins: readonly (number | null)[] }

export type CommandChange = {
  previous: readonly string[]
  origins?: readonly (number | null)[]
  context?: SceneRows['tag']
  ids?: readonly object[]
}
export type Origins = Map<unknown[], readonly (number | null)[]>

export function retainCommands(row: SceneRows, scene: DialogueScene, origins: Origins) {
  const keep = (ids: object[], list?: string[]) =>
    !list ? [] : (origins.get(list)?.map(at => ids[at!]!) ?? ids)
  return {
    ...row,
    open: keep(row.open, scene.on_open_commands),
    close: keep(row.close, scene.on_close_commands),
    buttons: row.buttons.map((button, j) => ({
      ...button,
      commands: keep(button.commands, scene.buttons?.[j]?.commands)
    }))
  }
}

// A scene rename may finish while a command is being typed or waiting to commit.
export function mergeCommandDraft(
  before: string,
  current: string,
  draft: string,
  original?: SceneRows['tag'],
  latest?: SceneRows['tag']
) {
  if (!original || !latest || original.scope !== latest.scope) return undefined
  const old = original.name
  const target = latest.name
  if (
    !old ||
    old === target ||
    parseStructuredCommand(before)?.target !== old ||
    updateStructuredCommandTarget(before, target) !== current
  )
    return undefined
  return parseStructuredCommand(draft)?.target === old
    ? (updateStructuredCommandTarget(draft, target) ?? draft)
    : draft
}

/** Unchanged inputs keep the live command, including an earlier rename. */
export function commandRows(
  current: string[],
  ids: object[],
  after: string[],
  change: CommandChange,
  tag?: SceneRows['tag']
) {
  const keys: object[] = []
  const values: string[] = []
  const live = positions(ids, change.ids ?? ids)
  after.forEach((value, i) => {
    const from = change.origins ? change.origins[i] : i
    const at = live[i]
    if (from != null && at == null) return
    keys.push(change.ids?.[i] ?? ids[i] ?? {})
    const before = from == null ? undefined : change.previous[from]
    const now = at == null ? undefined : current[at]
    if (before === undefined || now === undefined || now === before) values.push(value)
    else if (value === before) values.push(now)
    else values.push(mergeCommandDraft(before, now, value, change.context, tag) ?? value)
  })
  return { keys, values }
}
