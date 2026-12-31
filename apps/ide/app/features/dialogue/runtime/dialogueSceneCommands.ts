import { ARRAY, Copy, Edits, NONE, OBJECT } from '@salplabs/json-source/tape'
import {
  buttonRows,
  commandRows,
  editRows,
  positions,
  sceneRows,
  type SceneRows,
  type CommandChange,
  type RowChange
} from './dialogueRows'
import type { StudioCell } from '../../studio/runtime/types'
import {
  isDialogueRawText,
  renderDialogueText,
  parseStructuredCommand,
  updateStructuredCommandTarget,
  type DialogueButton,
  type DialogueText
} from '../model'
import { fields, requireList } from './dialogueEdits'
import type { DialogueSource, RowPatch, SceneItem } from './dialogueSource'

export type Change = (file: DialogueSource, edits: Edits, patches: RowPatch[]) => void
type Context = {
  notifyDraftLoss: () => void
  commitTag: () => void
  file: () => DialogueSource
  selectedRows: () => SceneRows | undefined
  select: (index: number, owner: object) => void
  transformSource: (change: Change) => Promise<void>
  captureView: () => () => boolean
  referenceStatus: StudioCell<string | null>
}

function buttonAt(file: DialogueSource, item: SceneItem, index: number) {
  const t = file.tape
  let entry = t.named(item.entry, 'buttons') + 1
  for (let i = 0; i < index; i++) entry = t.after(entry)
  return entry
}

export function createDialogueSceneCommands(bindings: Context) {
  const commit = bindings.transformSource
  function updateFormatVersion(value: string) {
    return commit(({ tape, format }, edits) => {
      const entry = tape.named(0, 'format_version')
      if (entry === NONE && tape.kind(0) === OBJECT) edits.append(0, 'format_version', value.trim())
      else if (entry !== NONE && format !== value.trim()) edits.replace(entry, value.trim())
    })
  }
  function shownScene() {
    const owner = bindings.selectedRows()?.id
    return owner && bindings.file().owners.get(owner)?.scene
  }
  function selected(
    change: (item: SceneItem, file: DialogueSource, edits: Edits, row: SceneRows) => void,
    owner = bindings.selectedRows()?.id
  ) {
    return commit((file, edits, patches) => {
      const item = owner && file.owners.get(owner)
      if (!item) return bindings.notifyDraftLoss()
      const row = { ...item.row, buttons: item.row.buttons.slice() }
      change(item, file, edits, row)
      patches.push({ at: item.index, remove: 1, rows: [row] })
    })
  }
  /** Whether what somebody moves or removes parts of is still what they saw. Says so if not. */
  function isStill(seen: unknown, now: unknown) {
    if (JSON.stringify(seen) === JSON.stringify(now)) return true
    bindings.referenceStatus[1]('This text changed before your edit.')
    return false
  }
  function updateScene(
    field: 'npc_name' | 'text',
    value: DialogueText | undefined,
    change?: RowChange
  ) {
    const seen = shownScene()?.[field]
    return selected(({ scene, entry }, { tape }, edits) => {
      if (change && !isStill(seen, scene[field])) return
      if (value === undefined && typeof scene[field] !== 'string') return
      fields(tape, edits, entry, { [field]: scene[field] }, { [field]: value }, change)
    })
  }

  /** Only the last owner of a tag takes its incoming links with it. */
  function references(
    file: DialogueSource,
    edits: Edits,
    patches: RowPatch[],
    item: SceneItem,
    rename?: string
  ) {
    const tag = item.scene.scene_tag
    if (!tag || file.tags.get(tag)?.size !== 1 || rename === '') return 0
    let count = 0
    for (const source of file.incoming.get(tag) ?? []) {
      if (source === item && rename === undefined) continue
      const row = { ...source.row, buttons: source.row.buttons.slice() }
      const empty: number[] = []
      function list(parent: number, key: string, commands: string[] | undefined, ids: object[]) {
        if (!commands?.length) return ids
        const after: string[] = [],
          origins: number[] = []
        commands.forEach((value, i) => {
          const matches = parseStructuredCommand(value)?.target === tag
          if (matches) count++
          if (matches && rename === undefined) return
          after.push(matches ? (updateStructuredCommandTarget(value, rename!) ?? value) : value)
          origins.push(i)
        })
        if (!after.length && parent === source.entry) {
          const entry = file.tape.named(parent, key)
          requireList(file.tape, entry, commands.length)
          empty.push(entry)
          return []
        }
        fields(
          file.tape,
          edits,
          parent,
          { [key]: commands },
          { [key]: after.length ? after : undefined },
          { after, origins },
          true
        )
        return origins.map(i => ids[i]!)
      }
      for (const kind of ['open', 'close'] as const) {
        const field = `on_${kind}_commands` as const
        row[kind] = list(source.entry, field, source.scene[field], row[kind])
      }
      if (empty.length)
        edits.removeAll(
          source.entry,
          empty.sort((a, b) => a - b)
        )
      source.scene.buttons?.forEach((button, i) => {
        const current = row.buttons[i]!
        row.buttons[i] = {
          ...current,
          commands: list(buttonAt(file, source, i), 'commands', button.commands, current.commands)
        }
      })
      patches.push({ at: source.index, remove: 1, rows: [row] })
    }
    return count
  }
  function renameSceneTag(owner: object, value: string) {
    return commit((file, edits, patches) => {
      const item = file.owners.get(owner)
      if (!item) return bindings.notifyDraftLoss()
      if (item.scene.scene_tag === value) return
      fields(
        file.tape,
        edits,
        item.entry,
        { scene_tag: item.scene.scene_tag },
        { scene_tag: value }
      )
      references(file, edits, patches, item, value)
      const row = patches.find(p => p.at === item.index)?.rows[0] ?? { ...item.row }
      row.tag = { ...row.tag, name: value }
      if (!patches.some(p => p.at === item.index))
        patches.push({ at: item.index, remove: 1, rows: [row] })
    })
  }
  function asRichText(value: DialogueText | undefined): Exclude<DialogueText, string> {
    if (isDialogueRawText(value)) return value
    return { rawtext: typeof value === 'string' ? [{ text: value }] : [] }
  }
  function asPlainText(value: DialogueText | undefined) {
    return typeof value === 'string' ? value : renderDialogueText(value)
  }

  function insert(copy: boolean) {
    const owner = bindings.selectedRows()?.id
    const current = bindings.captureView()
    return commit((file, edits, patches) => {
      const { tape, list, items } = file
      const original = copy && owner ? file.owners.get(owner) : undefined
      if (copy && !original) return
      let tag = 'scene_' + (items.length + 1)
      const index = original ? original.index + 1 : items.length
      if (original) {
        const base = (original.scene.scene_tag || tag) + '_copy'
        tag = base
        for (let i = 2; file.tags.has(tag); i++) tag = base + '_' + i
        const entry = original.entry
        if (tape.kind(entry) !== OBJECT) return
        const key = tape.named(entry, 'scene_tag')
        const raw = edits.copy(entry)
        const offset = tape.start(entry)
        const source =
          key === NONE
            ? raw.source.slice(0, 1) +
              '"scene_tag": ' +
              JSON.stringify(tag) +
              (tape.childCount(entry) ? ', ' : '') +
              raw.source.slice(1)
            : raw.source.slice(0, tape.start(key) - offset) +
              JSON.stringify(tag) +
              raw.source.slice(tape.end(key) - offset)
        const duplicate = new Copy(source, raw.indent)
        if (index === items.length) edits.append(list, null, duplicate)
        else edits.insertAfter(entry, null, duplicate)
      } else {
        const scene = { scene_tag: tag, text: '' }
        if (list !== NONE) edits.append(list, null, scene)
        else {
          const parent = tape.named(0, 'minecraft:npc_dialogue')
          if (
            parent === NONE ||
            tape.kind(parent) !== OBJECT ||
            tape.named(parent, 'scenes') !== NONE
          )
            return
          edits.append(parent, 'scenes', [scene])
        }
      }
      const row = sceneRows({ ...original?.scene, scene_tag: tag })
      patches.push({ at: index, remove: 0, rows: [row] })
      if (current()) {
        bindings.commitTag()
        bindings.select(index, row.id)
      }
    })
  }
  function deleteScene() {
    const owner = bindings.selectedRows()?.id,
      current = bindings.captureView()
    return commit((file, edits, patches) => {
      const item = owner && file.owners.get(owner)
      if (!item) return
      const removed = references(file, edits, patches, item)
      edits.remove(item.entry)
      patches.push({ at: item.index, remove: 1, rows: [] })
      if (current())
        bindings.referenceStatus[1](
          removed
            ? `Removed ${removed} command reference${removed === 1 ? '' : 's'} to “${item.scene.scene_tag}”.`
            : null
        )
    })
  }
  function reorderScenes(from: number, to: number) {
    const a = bindings.file().items[from]?.row.id,
      b = bindings.file().items[to]?.row.id
    return commit((file, edits, patches) => {
      const start = a && file.owners.get(a)?.index,
        end = b && file.owners.get(b)?.index
      if (start === undefined || end === undefined || start === end) return
      if (!edits.move(file.list, start, end, { separateLines: true }))
        throw new Error('Could not move this scene past a comment.')
      const at = Math.min(start, end),
        rows = file.items.slice(at, Math.max(start, end) + 1).map(item => item.row)
      patches.push({ at, remove: rows.length, rows: editRows(rows, start - at, end - at) })
    })
  }
  function addButton() {
    return selected(({ entry, scene }, { tape }, edits, row) => {
      if (row.buttons.length >= 6) return
      const button = { name: 'New choice', commands: [] }
      const list = tape.named(entry, 'buttons')
      if (list === NONE && tape.kind(entry) === OBJECT) edits.append(entry, 'buttons', [button])
      else if (scene.buttons && tape.kind(list) === ARRAY) edits.append(list, null, button)
      else return
      row.buttons.push(buttonRows(button))
    })
  }
  function updateButton(
    buttonIndex: number,
    mutator: (button: DialogueButton) => void,
    change?: CommandChange | RowChange
  ) {
    const owner = bindings.selectedRows()?.buttons[buttonIndex]?.id
    const seen = shownScene()?.buttons?.[buttonIndex]
    return selected((item, file, edits, row) => {
      const index = row.buttons.findIndex(button => button.id === owner)
      const button = item.scene.buttons?.[index]
      if (!button) return bindings.notifyDraftLoss()
      if (change && 'after' in change && !isStill(seen, button)) return
      const previous = button.commands ?? []
      if (change && 'previous' in change && change.previous.length !== previous.length)
        return bindings.notifyDraftLoss()
      const next = { ...button }
      mutator(next)
      const current = row.buttons[index]!
      let gesture = change && 'after' in change ? change : undefined
      if (change && 'previous' in change) {
        const { values, keys } = commandRows(
          previous,
          current.commands,
          next.commands ?? [],
          change,
          row.tag
        )
        next.commands = values
        if (change.origins) gesture = { after: values, origins: positions(current.commands, keys) }
        row.buttons[index] = { ...current, commands: keys }
      } else if (button.commands !== next.commands)
        row.buttons[index] = {
          ...current,
          commands: next.commands?.map((_, i) => current.commands[i] ?? {}) ?? []
        }
      fields(file.tape, edits, buttonAt(file, item, index), button, next, gesture, true)
    })
  }
  function changeButtonPosition(index: number, to?: number, copy = false) {
    const buttons = bindings.selectedRows()?.buttons
    const owner = buttons?.[index]?.id,
      target = to === undefined ? undefined : buttons?.[to]?.id
    return selected((item, file, edits, row) => {
      const from = row.buttons.findIndex(b => b.id === owner)
      const end = to === undefined ? undefined : row.buttons.findIndex(b => b.id === target)
      const button = item.scene.buttons?.[from]
      if (!button || (end !== undefined && end < 0) || (copy && row.buttons.length >= 6)) return
      const entry = buttonAt(file, item, from)
      if (copy) edits.insertAfter(entry, null, edits.copy(entry))
      else if (end === undefined) edits.remove(entry)
      else if (!edits.move(file.tape.parent(entry), from, end, { separateLines: true })) return
      row.buttons = copy
        ? editRows(row.buttons, null, from + 1, buttonRows(button))
        : editRows(row.buttons, from, end)
    })
  }
  function updateCommands(kind: 'open' | 'close', value: string[], change: CommandChange) {
    const owner = bindings.selectedRows()?.lists[kind]
    return selected(({ scene, entry }, { tape }, edits, row) => {
      if (row.lists[kind] !== owner)
        return void bindings.referenceStatus[1]('This command list changed before your edit.')
      const field = `on_${kind}_commands` as const
      const { values, keys } = commandRows(scene[field] ?? [], row[kind], value, change, row.tag)
      const gesture = change.origins
        ? { after: values, origins: positions(row[kind], keys) }
        : undefined
      fields(
        tape,
        edits,
        entry,
        { [field]: scene[field] },
        { [field]: values.length ? values : undefined },
        gesture,
        true
      )
      row[kind] = keys
    })
  }
  return {
    updateFormatVersion,
    updateScene,
    renameSceneTag,
    asRichText,
    asPlainText,
    addScene: () => insert(false),
    deleteScene,
    duplicateScene: () => insert(true),
    reorderScenes,
    addButton,
    updateButton,
    removeButton: (index: number) => changeButtonPosition(index),
    duplicateButton: (index: number) => changeButtonPosition(index, undefined, true),
    moveButton: (index: number, direction: -1 | 1) =>
      changeButtonPosition(index, index + direction),
    updateCommands
  }
}
