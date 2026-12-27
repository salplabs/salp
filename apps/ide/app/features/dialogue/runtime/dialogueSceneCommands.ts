import {
  appendJsoncArrayItem,
  appendJsoncObjectProperty,
  appendJsoncRootProperty,
  blankJsoncComments,
  hasJsoncValue,
  isJsonObject,
  jsoncArrayLength,
  jsoncNodeLocations,
  pathPointer,
  removeJsoncNode,
  replaceJsoncValue,
  setJsoncPath
} from '@salpland/json-source'
import {
  buttonRows,
  commandRows,
  retainCommands,
  type CommandChange,
  type Origins,
  sceneRows,
  editRows,
  positions,
  type SceneRows,
  type RowChange
} from './dialogueRows'
import type { StudioCell } from '../../studio/runtime/types'
import {
  isDialogueRawText,
  normalizeDialogueDocument,
  removeDialogueSceneReferences,
  renameDialogueSceneReferences,
  renderDialogueText,
  type DialogueButton,
  type DialogueDocument,
  type DialogueScene,
  type DialogueText
} from '../model'

const scenesPointer = '/minecraft:npc_dialogue/scenes'

type ListEdit = {
  pointer: string
  before: unknown[]
  after: unknown[]
  origins?: readonly (number | null)[]
}

/** Normalization hides non-string commands. Match the remaining strings to their source spans. */
function editScenes(
  source: string,
  before: DialogueScene[],
  after: DialogueScene[],
  change?: Origins
) {
  const commands: ListEdit[] = []
  source = editFields(source, before, after, ['minecraft:npc_dialogue', 'scenes'], commands, change)
  return applyListEdits(source, commands)
}

function moveOrRemoveRow(
  source: string,
  pointer: string,
  before: unknown[],
  from: number,
  to?: number
) {
  if (from < 0 || from >= before.length || (to !== undefined && (to < 0 || to >= before.length)))
    return null
  const origins = before.map((_, i) => i)
  origins.splice(from, 1)
  if (to !== undefined) origins.splice(to, 0, from)
  return applyListEdits(source, [{ pointer, before, after: origins.map(i => before[i]), origins }])
}

function applyListEdits(source: string, lists: ListEdit[]) {
  if (!lists.length) return source
  const locations = jsoncNodeLocations(source)
  const uncommented = lists.some(edit => edit.origins) ? blankJsoncComments(source) : source
  const edits: { start: number; end: number; text: string }[] = []
  for (const { pointer, before, after, origins } of lists) {
    if (origins) {
      // A structural edit moves whole rows, including their comments between separators.
      const list = locations.get(pointer)
      if (!list || locations.has(`${pointer}/${before.length}`))
        throw new Error(
          pointer.endsWith('commands')
            ? 'Fix non-string commands before changing the length of this command list.'
            : `Could not match the entries in ${pointer}.`
        )
      const start = (list.valueStart ?? list.start) + 1
      const end = list.end - 1
      let cursor = start
      const rows = before.map((_, index) => {
        const span = locations.get(`${pointer}/${index}`)
        if (!span) throw new Error(`Could not match the entries in ${pointer}.`)
        const comma = uncommented.indexOf(',', span.end)
        const stop = comma >= 0 && comma < end ? comma : end
        // A same-line comment after the comma documents the preceding command.
        const comment =
          stop < end
            ? (/^[ \t]*\/\/[^\r\n]*(?:\r\n|[\r\n])/.exec(source.slice(stop + 1, end))?.[0] ?? '')
            : ''
        const row = {
          comment,
          leading: source.slice(cursor, span.start),
          value: source.slice(span.start, span.end),
          trailing: source.slice(span.end, stop)
        }
        cursor = stop + 1 + comment.length
        return row
      })
      const trailingComma = cursor <= end
      const text = after
        .map((command, i) => {
          const index = origins[i]
          const separator = i + 1 < after.length || trailingComma ? ',' : ''
          if (index == null) return JSON.stringify(command) + separator
          const row = rows[index]
          if (!row) throw new Error(`Could not match the entries in ${pointer}.`)
          const value = before[index] === command ? row.value : JSON.stringify(command)
          return row.leading + value + row.trailing + separator + row.comment
        })
        .join('')
      edits.push({ start, end, text: text + source.slice(cursor, end) })
      continue
    }
    let index = 0
    for (let raw = 0; index < before.length; raw++) {
      const span = locations.get(`${pointer}/${raw}`)
      if (!span) throw new Error(`Could not match the entries in ${pointer}.`)
      if (source[span.start] !== '"') continue
      if (before[index] !== after[index])
        edits.push({ ...span, text: JSON.stringify(after[index]) })
      index++
    }
  }
  let offset = 0
  const parts: string[] = []
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    parts.push(source.slice(offset, edit.start), edit.text)
    offset = edit.end
  }
  return parts.join('') + source.slice(offset)
}

/** Change only edited fields so comments in the enclosing scene and its siblings survive. */
function editFields(
  source: string,
  before: unknown,
  after: unknown,
  path: (string | number)[],
  commands: ListEdit[],
  change?: Origins
): string {
  if (before === after) return source
  const commandList =
    (path.length === 4 && (path[3] === 'on_open_commands' || path[3] === 'on_close_commands')) ||
    (path.length === 6 && path[3] === 'buttons' && path[5] === 'commands')
  if (Array.isArray(before) && before.length && Array.isArray(after) && change?.has(after)) {
    commands.push({ pointer: pathPointer(path), before, after, origins: change.get(after) })
    return source
  }
  if (commandList && Array.isArray(before)) {
    if (Array.isArray(after) && before.length === after.length) {
      if (before.some((value, i) => value !== after[i]))
        commands.push({ pointer: pathPointer(path), before, after })
      return source
    }
    if (!Array.isArray(after) && jsoncArrayLength(source, pathPointer(path)) !== before.length)
      throw new Error('Fix non-string commands before changing the length of this command list.')
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const shared = Math.min(before.length, after.length)
    let end = shared
    if (before.length !== after.length) {
      // Preserve the untouched suffix when inserting or removing a choice or command.
      const pointer = pathPointer(path)
      if (jsoncArrayLength(source, pointer) !== before.length)
        throw new Error(`Could not match the entries in ${pointer}.`)
      // Prefer appending if the new last item is identical to an existing one.
      const appending =
        before.length < after.length &&
        before.every((entry, i) => JSON.stringify(entry) === JSON.stringify(after[i]))
      while (
        !appending &&
        end &&
        JSON.stringify(before[before.length - shared + end - 1]) ===
          JSON.stringify(after[after.length - shared + end - 1])
      )
        end--
      for (let i = before.length - shared - 1; i >= 0; i--) {
        const removed = removeJsoncNode(source, `${pointer}/${end + i}`)
        if (removed === null) throw new Error(`Could not remove from ${pointer}.`)
        source = removed
      }
      for (let i = 0; i < after.length - shared; i++) {
        const inserted = insertItem(source, pointer, shared + i, end + i, after[end + i])
        if (!inserted) throw new Error(`Could not insert into ${pointer}.`)
        source = inserted
      }
    }
    for (let i = 0; i < end; i++)
      source = editFields(source, before[i], after[i], [...path, i], commands, change)
    return source
  }
  if (isJsonObject(before) && isJsonObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
      source = editFields(source, before[key], after[key], [...path, key], commands, change)
    return source
  }
  return setJsoncPath(source, path, after)
}

function insertItem(
  source: string,
  pointer: string,
  length: number,
  index: number,
  value: unknown
) {
  if (!length) return appendJsoncArrayItem(source, pointer, value)
  // Reuse the same source boundaries for insertion, deletion and reordering.
  const before = Array.from({ length }, (_, i) => i)
  const origins: (number | null)[] = [...before]
  origins.splice(index, 0, null)
  return applyListEdits(source, [{ pointer, before, after: origins.map(i => i ?? value), origins }])
}

type Context = {
  notifyDraftLoss: () => void
  commitTag: () => void
  rows: () => SceneRows[]
  selectedRows: () => SceneRows | undefined
  select: (index: number, owner: object) => void
  transformSource: (
    update: (source: string, parsed: unknown, rows: SceneRows[]) => string | null,
    structural?: boolean
  ) => Promise<void>
  captureView: () => () => boolean
  referenceStatus: StudioCell<string | null>
}
/** Shared dialogue scene commands algorithms, retaining the controller's single state owner. */
export function createDialogueSceneCommands(bindings: Context) {
  function updateFormatVersion(value: string) {
    return bindings.transformSource(source => {
      const next = value.trim()
      const edited =
        replaceJsoncValue(source, '/format_version', next) ??
        appendJsoncRootProperty(source, 'format_version', next)
      if (edited === null)
        throw new Error('Could not update format_version without reformatting the source.')
      return edited
    })
  }

  function commitDocument(
    edit: (
      source: string,
      document: DialogueDocument,
      scenes: DialogueScene[],
      rows: SceneRows[]
    ) => string | null,
    structural = false
  ) {
    return bindings.transformSource((source, value, rows) => {
      if (value === null) return null
      const document = normalizeDialogueDocument(value)
      const edited = edit(source, document, document['minecraft:npc_dialogue'].scenes ?? [], rows)
      if (edited === null)
        throw new Error('Could not update the dialogue source without reformatting it.')
      return edited
    }, structural)
  }

  function updateScene(
    mutator: (
      scene: DialogueScene,
      document: DialogueDocument,
      rows: SceneRows,
      origins: Origins
    ) => void,
    change?: RowChange,
    owner = bindings.selectedRows()?.id
  ) {
    return commitDocument((source, document, scenes, rows) => {
      const index = rows.findIndex(row => row.id === owner)
      if (!scenes[index]) {
        bindings.notifyDraftLoss()
        return source
      }
      const next = structuredClone(document)
      const nextScenes = next['minecraft:npc_dialogue'].scenes!
      const origins: Origins = new Map()
      if (change) origins.set(change.after, change.origins)
      const current = rows[index]!
      rows[index] = { ...current, buttons: current.buttons.slice() }
      mutator(nextScenes[index]!, next, rows[index], origins)
      return editScenes(source, scenes, nextScenes, origins)
    })
  }

  function renameSceneTag(owner: object, value: string) {
    return updateScene(
      (scene, document, row) => {
        const old = scene.scene_tag
        row.tag = { ...row.tag, name: value }
        scene.scene_tag = value
        if (!document['minecraft:npc_dialogue'].scenes?.some(other => other.scene_tag === old))
          renameDialogueSceneReferences(document, old, value)
      },
      undefined,
      owner
    )
  }

  function asRichText(value: DialogueText | undefined): Exclude<DialogueText, string> {
    if (isDialogueRawText(value)) return structuredClone(value) as Exclude<DialogueText, string>
    return {
      rawtext: typeof value === 'string' ? [{ text: value }] : []
    }
  }

  function asPlainText(value: DialogueText | undefined): string {
    return typeof value === 'string' ? value : renderDialogueText(value)
  }

  function addScene() {
    const isCurrent = bindings.captureView()
    return commitDocument((source, _document, scenes, rows) => {
      const scene = { scene_tag: `scene_${scenes.length + 1}`, text: '' }
      const edited = hasJsoncValue(source, scenesPointer)
        ? insertItem(source, scenesPointer, scenes.length, scenes.length, scene)
        : appendJsoncObjectProperty(source, '/minecraft:npc_dialogue', 'scenes', [scene])
      rows.push(sceneRows(scene))
      if (edited && isCurrent()) {
        bindings.commitTag()
        bindings.select(scenes.length, rows[scenes.length]!.id)
      }
      return edited
    }, true)
  }

  function deleteScene() {
    const owner = bindings.selectedRows()?.id
    const isCurrent = bindings.captureView()
    return commitDocument((source, document, scenes, rows) => {
      const index = rows.findIndex(row => row.id === owner)
      const deletedTag = scenes[index]?.scene_tag
      if (deletedTag === undefined) return source
      const removed = moveOrRemoveRow(source, scenesPointer, scenes, index)
      if (removed === null) return null
      scenes.splice(index, 1)
      rows.splice(index, 1)
      const next = structuredClone(document)
      const origins: Origins = new Map()
      const removedReferences = scenes.some(scene => scene.scene_tag === deletedTag)
        ? 0
        : removeDialogueSceneReferences(next, deletedTag, origins)
      const after = next['minecraft:npc_dialogue'].scenes!
      if (removedReferences)
        after.forEach((scene, i) => {
          rows[i] = retainCommands(rows[i]!, scene, origins)
        })
      const edited = removedReferences ? editScenes(removed, scenes, after, origins) : removed
      if (!isCurrent()) return edited
      bindings.referenceStatus[1](
        removedReferences
          ? `Removed ${removedReferences} command reference${removedReferences === 1 ? '' : 's'} to “${deletedTag}”.`
          : null
      )
      return edited
    }, true)
  }

  function duplicateScene() {
    const owner = bindings.selectedRows()?.id
    const isCurrent = bindings.captureView()
    return commitDocument((source, _document, nextScenes, rows) => {
      const sceneIndex = rows.findIndex(row => row.id === owner)
      const original = nextScenes[sceneIndex]
      if (!original) return source
      const base = original.scene_tag || `scene_${nextScenes.length + 1}`
      const used = new Set(nextScenes.map(scene => scene.scene_tag))
      let tag = `${base}_copy`
      let suffix = 2
      while (used.has(tag)) tag = `${base}_copy_${suffix++}`
      const edited = insertItem(source, scenesPointer, nextScenes.length, sceneIndex + 1, {
        ...original,
        scene_tag: tag
      })
      if (!edited) return null
      rows.splice(sceneIndex + 1, 0, sceneRows({ ...original, scene_tag: tag }))
      if (isCurrent()) {
        bindings.commitTag()
        bindings.select(sceneIndex + 1, rows[sceneIndex + 1]!.id)
      }
      return edited
    }, true)
  }

  function reorderScenes(fromIndex: number, toIndex: number) {
    const from = bindings.rows()[fromIndex]?.id
    const to = bindings.rows()[toIndex]?.id
    const isCurrent = bindings.captureView()
    return commitDocument((source, _document, scenes, rows) => {
      const start = rows.findIndex(row => row.id === from)
      const end = rows.findIndex(row => row.id === to)
      if (start < 0 || end < 0 || start === end) return source
      const edited = moveOrRemoveRow(source, scenesPointer, scenes, start, end)
      if (edited && isCurrent()) bindings.commitTag()
      rows.splice(0, rows.length, ...editRows(rows, start, end))
      return edited
    }, true)
  }

  function addButton() {
    updateScene((scene, _document, row) => {
      if ((scene.buttons?.length ?? 0) >= 6) return
      const button = { name: 'New choice', commands: [] }
      scene.buttons = [...(scene.buttons ?? []), button]
      row.buttons.push(buttonRows(button))
    })
  }

  function applyCommands(
    current: string[],
    ids: object[],
    after: string[],
    change: CommandChange,
    tag: SceneRows['tag'],
    origins: Origins
  ) {
    const next = commandRows(current, ids, after, change, tag)
    after.splice(0, after.length, ...next.values)
    if (change.origins) origins.set(after, positions(ids, next.keys))
    return next.keys
  }

  function updateButton(
    buttonIndex: number,
    mutator: (button: DialogueButton) => void,
    change?: CommandChange | RowChange
  ) {
    const owner = bindings.selectedRows()?.buttons[buttonIndex]?.id
    return updateScene(
      (scene, _document, row, origins) => {
        const index = row.buttons.findIndex(button => button.id === owner)
        const button = scene.buttons?.[index]
        if (!button) return bindings.notifyDraftLoss()
        const previous = button.commands ?? []
        if (change && 'previous' in change && change.previous.length !== previous.length)
          return bindings.notifyDraftLoss()
        mutator(button)
        const current = row.buttons[index]!
        const after = button.commands ?? []
        const commands =
          change && 'previous' in change
            ? applyCommands(previous, current.commands, after, change, row.tag, origins)
            : after.map((_, i) => current.commands[i] ?? {})
        row.buttons[index] = { ...current, commands }
      },
      change && 'after' in change ? change : undefined
    )
  }

  function changeButtonPosition(buttonIndex: number, to?: number, copy = false) {
    const scene = bindings.selectedRows()
    const owner = scene?.buttons[buttonIndex]?.id
    const target = to === undefined ? undefined : scene?.buttons[to]?.id
    return commitDocument((source, _document, scenes, rows) => {
      const index = rows.findIndex(row => row.id === scene?.id)
      const row = rows[index]
      const buttons = scenes[index]?.buttons
      if (!row || !buttons) return source
      const from = row.buttons.findIndex(button => button.id === owner)
      const end =
        to === undefined ? undefined : row.buttons.findIndex(button => button.id === target)
      const button = buttons[from]
      if (!button || (end !== undefined && end < 0) || (copy && buttons.length >= 6)) return source
      const pointer = `${scenesPointer}/${index}/buttons`
      rows[index] = {
        ...row,
        buttons: copy
          ? editRows(row.buttons, null, from + 1, buttonRows(button))
          : editRows(row.buttons, from, end)
      }
      return copy
        ? insertItem(source, pointer, buttons.length, from + 1, button)
        : moveOrRemoveRow(source, pointer, buttons, from, end)
    })
  }

  function updateCommands(kind: 'open' | 'close', value: string[], change: CommandChange) {
    const owner = bindings.selectedRows()?.lists[kind]
    return updateScene((scene, _document, row, origins) => {
      if (row.lists[kind] !== owner)
        return void bindings.referenceStatus[1]('This command list changed before your edit.')
      const field = kind === 'open' ? 'on_open_commands' : 'on_close_commands'
      const commands = [...value]
      row[kind] = applyCommands(scene[field] ?? [], row[kind], commands, change, row.tag, origins)
      if (commands.length) scene[field] = commands
      else Reflect.deleteProperty(scene, field)
    })
  }

  return {
    updateFormatVersion,
    updateScene,
    renameSceneTag,
    asRichText,
    asPlainText,
    addScene,
    deleteScene,
    duplicateScene,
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
