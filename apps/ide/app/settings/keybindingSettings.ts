import { createMemo } from '@solidjs/signals'
import type { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { CHORD_SEPARATOR } from '@salplabs/ui'
import {
  flattenActionGroups,
  resolveActionValue,
  type ActionKeybind,
  type KeybindStroke,
  type IdeAction
} from '~/shell/actions/actions'
import {
  displayKeybindParts,
  hasKeybindOverride,
  heldModifierParts,
  keybindsConflict,
  recordKeybind,
  resolveKeybinds,
  setKeybindOverride,
  trackKeybinds
} from '~/shell/actions/keybinds'
import { isMacPlatform } from '~/shell/actions/keyboard'
import {
  activeEditorKeybinds,
  configurableEditorCommandMetadata as configurableEditorCommands
} from '~/workbench/codeEditor/editorKeymapMetadata'

export type SettingsAction = {
  id: string
  label: string
  category?: string
  /** Every shortcut that triggers the action, each as display parts. */
  shortcuts: string[][]
  /** The user changed, added or removed shortcuts. */
  modified?: boolean
}
/** A shortcut while it is being recorded, before it is saved. */
export type KeybindDraft = {
  /** Display parts; only the held modifiers until a non-modifier key arrives. */
  keys: string[]
  /** `keys` is a full shortcut, not one with modifiers still held for its next stroke. */
  complete: boolean
  /** What saving now would store; while a chord's second stroke is pending, its first stroke. */
  bind?: ActionKeybind
  /** Other commands this shortcut collides with. */
  conflicts: string[]
  /** Why the held keys cannot become a shortcut. */
  problem?: string
}

const EDITOR_KEYBINDS = 'editor-keybinds'
const editorCommand = (id: string) => configurableEditorCommands.find(command => command.id === id)

export function createKeybindingSettings(catalog: EditorCatalog, list: () => IdeAction[]) {
  /** The pages of the editors. The kind of the first editor of a page names it. */
  const editorPages = catalog.definitions
    .filter(
      ({ keybindings }, index, editors) =>
        keybindings && editors.findIndex(editor => editor.keybindings === keybindings) === index
    )
    .map(({ kind, keybindings }) => ({ id: `${kind}-keybinds`, title: keybindings! }))
  const definitions = () => flattenActionGroups(catalog.commands())
  const localCategories = createMemo(
    () =>
      new Set([
        ...editorPages.map(page => page.title),
        ...definitions().map(action => action.category ?? '')
      ]),
    { lazy: true }
  )
  // Only while the settings show them: every change of a tab would sort all commands again.
  const registered = createMemo(
    () => {
      trackKeybinds()
      return list()
    },
    { lazy: true }
  )
  const all = createMemo(
    () => new Map([...definitions(), ...registered()].map(action => [action.id, action])),
    { lazy: true }
  )
  const label = (entry: IdeAction) => String(resolveActionValue(entry.title, entry.id))
  const action = (entry: IdeAction, mac: boolean) => ({
    id: entry.id,
    label: label(entry),
    category: entry.category,
    shortcuts: resolveKeybinds(entry).map(bind => displayKeybindParts(bind, mac)),
    modified: hasKeybindOverride(entry.keybindId ?? entry.id)
  })
  /** Labels of every other IDE action and editor command whose shortcut collides with this one. */
  const conflicts = (bind: ActionKeybind, id?: string) => {
    const owner = id && (all().get(id)?.keybindId ?? id)
    const actions = [...all().values()]
      .filter(
        entry =>
          (entry.keybindId ?? entry.id) !== owner &&
          resolveKeybinds(entry).some(other => keybindsConflict(other, bind))
      )
      .map(label)
    const commands = configurableEditorCommands
      .filter(
        command =>
          command.id !== owner &&
          activeEditorKeybinds(command).some(other => keybindsConflict(other, bind))
      )
      .map(command => command.label)
    return [...new Set([...actions, ...commands])]
  }
  /** Where an action's shortcuts are stored, and the ones in effect now. */
  const keybindsOf = (id: string) => {
    const command = editorCommand(id)
    if (command) return { storageId: id, current: activeEditorKeybinds(command) }
    const entry = all().get(id)
    return entry ? { storageId: entry.keybindId ?? id, current: resolveKeybinds(entry) } : undefined
  }
  const featureKeybinds = [
    { id: EDITOR_KEYBINDS, label: 'Text Editor' },
    ...editorPages.map(({ id, title }) => ({ id, label: title }))
  ]
  return {
    featureKeybinds,
    keybinds: {
      async load(id: string) {
        const mac = isMacPlatform()
        if (id === EDITOR_KEYBINDS) {
          return {
            title: 'Text Editor keybindings',
            actions: configurableEditorCommands.map(command => ({
              id: command.id,
              label: command.label,
              category: 'Text Editor',
              shortcuts: activeEditorKeybinds(command).map(bind => displayKeybindParts(bind, mac)),
              modified: hasKeybindOverride(command.id)
            }))
          }
        }
        const title = editorPages.find(page => page.id === id)?.title
        // An editor knows its commands once it has loaded.
        await Promise.all(
          catalog.definitions
            .filter(editor => title && editor.keybindings === title)
            .map(editor => catalog.ensure(editor.kind))
        )
        const actions = title
          ? definitions()
              .filter(entry => entry.category === title)
              .map(entry => all().get(entry.id) ?? entry)
          : registered().filter(entry => !localCategories().has(entry.category ?? ''))
        return {
          title: title ? `${title} keybindings` : 'Keybindings',
          actions: actions.map(entry => action(entry, mac))
        }
      },
      /**
       * Previews what a key event would record for `id`; keyups only update the held modifiers.
       * With `first`, a stroke completes a chord that starts with it.
       */
      draft(event: KeyboardEvent, id?: string, first?: KeybindStroke): KeybindDraft {
        const mac = isMacPlatform()
        if (mac ? event.ctrlKey : event.metaKey) {
          return {
            keys: [
              ...(first ? [...displayKeybindParts(first, mac), CHORD_SEPARATOR] : []),
              mac ? '⌃' : 'Win',
              ...heldModifierParts(event, mac)
            ],
            complete: false,
            bind: first,
            conflicts: [],
            problem: mac
              ? 'Control shortcuts are not supported; use ⌘ instead.'
              : 'Windows key shortcuts are not supported.'
          }
        }
        const draft = recordKeybind(event, first, mac)
        return {
          ...draft,
          conflicts: draft.complete && draft.bind ? conflicts(draft.bind, id) : []
        }
      },
      /** Saves a draft's shortcut, replacing shortcut `index` or adding one. */
      capture(id: string, bind: ActionKeybind, index?: number) {
        const owner = keybindsOf(id)
        if (!owner) return false
        const next = [...owner.current]
        if (index !== undefined && index < next.length) next[index] = bind
        else next.push(bind)
        setKeybindOverride(owner.storageId, next)
        return true
      },
      /** Removes one shortcut; removing the last leaves the action unbound. */
      remove(id: string, index: number) {
        const owner = keybindsOf(id)
        if (owner)
          setKeybindOverride(
            owner.storageId,
            owner.current.filter((_, position) => position !== index)
          )
      },
      /** Restores the default shortcuts. */
      reset(id: string) {
        const owner = keybindsOf(id)
        if (owner) setKeybindOverride(owner.storageId, null)
      }
    }
  }
}

export type Keybindings = ReturnType<typeof createKeybindingSettings>['keybinds']
