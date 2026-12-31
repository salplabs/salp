import { ARRAY, NONE, OBJECT, STRING, Edits, type Tape } from '@salplabs/json-source/tape'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import type { RowChange } from './dialogueRows'

function children(tape: Tape, list: number, strings = false) {
  const entries: number[] = []
  for (let at = list + 1; at < tape.after(list); at = tape.after(at))
    if (!strings || tape.kind(at) === STRING) entries.push(at)
  return entries
}

export function requireList(tape: Tape, entry: number, length: number) {
  if (entry !== NONE && (tape.kind(entry) !== ARRAY || tape.childCount(entry) !== length))
    throw new Error('Fix non-string commands before changing the length of this command list.')
}

/** The row gesture identifies the exact duplicate to move or remove. */
function listEdit(
  tape: Tape,
  edits: Edits,
  list: number,
  before: unknown[],
  after: unknown[],
  change?: RowChange,
  commands = false
) {
  const entries = children(tape, list, commands)
  const origins = change?.after === after ? change.origins : undefined
  if (commands && (before.length !== after.length || origins?.some((at, i) => at !== i)))
    requireList(tape, list, before.length)
  if (entries.length !== before.length) throw new Error('Could not match the entries in this list.')
  if (origins && before.length === after.length) {
    const first = origins.findIndex((at, i) => at !== i)
    if (first >= 0) {
      const last = origins.findLastIndex((at, i) => at !== i)
      const from = origins[first] === last ? last : first
      const replacements = new Map<number, string>()
      if (commands)
        origins.forEach((at, i) => {
          if (at != null && before[at] !== after[i]) replacements.set(at, after[i] as string)
        })
      if (
        !edits.move(list, from, from === last ? first : last, { replacements, separateLines: true })
      )
        throw new Error('Could not move this row past a comment.')
      return
    }
  }
  let prefix = 0
  if (!origins && before.length !== after.length)
    while (
      prefix < Math.min(before.length, after.length) &&
      jsonEquals(before[prefix], after[prefix])
    )
      prefix++
  const retained = new Set<number>()
  for (let i = 0; i < after.length; i++) {
    const at = origins
      ? origins[i]
      : i < prefix
        ? i
        : i < prefix + after.length - before.length
          ? null
          : i + before.length - after.length
    if (at == null) {
      const next = origins ? origins.slice(i + 1).find(n => n != null) : prefix
      if (next == null || next >= before.length) edits.append(list, null, after[i])
      else edits.insertBefore(entries[next]!, [after[i]])
    } else {
      retained.add(at)
      valueEdit(tape, edits, entries[at]!, before[at], after[i], change)
    }
  }
  const gone = entries.filter((_, i) => !retained.has(i))
  if (gone.length) edits.removeAll(list, gone)
}

/** Descend only into an authored rich value, retaining comments and numeric spelling. */
function valueEdit(
  tape: Tape,
  edits: Edits,
  entry: number,
  before: unknown,
  after: unknown,
  change?: RowChange
) {
  if (before === after) return
  if (Array.isArray(before) && Array.isArray(after))
    return listEdit(tape, edits, entry, before, after, change)
  if (
    before &&
    after &&
    typeof before === 'object' &&
    typeof after === 'object' &&
    !Array.isArray(before) &&
    !Array.isArray(after)
  ) {
    fields(
      tape,
      edits,
      entry,
      before as Record<string, unknown>,
      after as Record<string, unknown>,
      change
    )
  } else edits.replace(entry, after)
}

export function fields(
  tape: Tape,
  edits: Edits,
  parent: number,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  change?: RowChange,
  commandFields = false
) {
  if (tape.kind(parent) !== OBJECT) throw new Error('Fix this entry before editing it.')
  const removed: number[] = []
  const added: string[] = []
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[name],
      value = after[name]
    if (old === value) continue
    const entry = tape.named(parent, name)
    const commands =
      commandFields && ['commands', 'on_open_commands', 'on_close_commands'].includes(name)
    if (entry === NONE) {
      if (value !== undefined) added.push(name)
    } else if (value === undefined) {
      if (commands) requireList(tape, entry, Array.isArray(old) ? old.length : 0)
      removed.push(entry)
    } else if (commands && Array.isArray(value)) {
      listEdit(tape, edits, entry, Array.isArray(old) ? old : [], value, change, true)
    } else valueEdit(tape, edits, entry, old, value, change)
  }
  // Reuse a removed member for a replacement (e.g. commands -> URL), so
  // deleting the final comma and inserting after it never overlap.
  while (removed.length && added.length) {
    const entry = removed.pop()!,
      name = added.shift()!
    edits.rename(entry, name)
    edits.replace(entry, after[name])
  }
  for (const name of added) edits.append(parent, name, after[name])
  if (removed.length)
    edits.removeAll(
      parent,
      removed.sort((a, b) => a - b)
    )
}
